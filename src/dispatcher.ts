import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { WebTaskSubmissionConflictError } from "./types.js";
import { StateDatabase } from "./db.js";
import { computeInputHash, parseTaskInput, serializeTaskInput } from "./fingerprint.js";
import type { GitWorkspaceSnapshot } from "./run-artifacts.js";
import { defaultTaskWorktreeRoot, GitWorkspaceError, prepareTaskWorkspace, provisionTaskWorkspace } from "./git-workspaces.js";
import { fallbackTaskFeatureName, summarizeTaskFeatureName } from "./task-feature-name.js";
import {
  buildRunPrompt,
  formatBlockedComment,
  formatCanceledComment,
  formatCompletedComment,
  formatFailedComment,
  formatStartedComment,
  formatDuration,
} from "./prompts.js";
import { routeTask, isLarkTaskCompleted } from "./router.js";
import type { LarkClient } from "./lark.js";
import type {
  BridgeConfig,
  LarkTask,
  Logger,
  ModeConfig,
  RoutedTask,
  StoredTask,
  WorkerHandle,
  WorkerResult,
  WorkerRunner,
  WebTaskSubmission,
} from "./types.js";

interface ActiveRun {
  runId: string;
  taskGuid: string;
  handle: WorkerHandle;
  cancelRequested: boolean;
  timedOut: boolean;
  monitor: Promise<void>;
}

export interface DispatcherOptions {
  db: StateDatabase;
  lark: LarkClient;
  config: BridgeConfig;
  workerRunner: WorkerRunner;
  larkOutboxEnabled?: boolean;
  serviceInstanceId?: string;
  /** Persist queue ownership only for the supervised development instance. */
  persistQueuedOwner?: boolean;
  logger?: Logger;
  captureWorkspaceSnapshot?: (directory: string) => Promise<GitWorkspaceSnapshot>;
  worktreeRoot?: string;
  taskFeatureNameResolver?: (input: { summary: string; description: string }) => Promise<string | null>;
}

export interface WebTaskWorkspaceSource {
  directory: string;
  tmuxSessionId: string;
  expectedDirectory: string;
  expectedBaseSha: string;
}

export class Dispatcher {
  private readonly db: StateDatabase;
  private readonly lark: LarkClient;
  private readonly config: BridgeConfig;
  private readonly workerRunner: WorkerRunner;
  private readonly larkOutboxEnabled: boolean;
  private readonly serviceInstanceId: string;
  private readonly persistQueuedOwner: boolean;
  private readonly logger: Logger;
  private readonly captureWorkspaceSnapshot?: (directory: string) => Promise<GitWorkspaceSnapshot>;
  private readonly worktreeRoot: string;
  private readonly taskFeatureNameResolver?: DispatcherOptions["taskFeatureNameResolver"];
  private readonly queue: string[] = [];
  private readonly queuedRunIds = new Set<string>();
  private readonly active = new Map<string, ActiveRun>();
  private pumping = false;
  private stopping = false;
  private flushingOutbox = false;

  constructor(options: DispatcherOptions) {
    this.db = options.db;
    this.lark = options.lark;
    this.config = options.config;
    this.workerRunner = options.workerRunner;
    this.larkOutboxEnabled = options.larkOutboxEnabled ?? true;
    this.serviceInstanceId = options.serviceInstanceId ?? randomUUID();
    this.persistQueuedOwner = options.persistQueuedOwner ?? false;
    this.logger = options.logger ?? consoleLogger;
    this.captureWorkspaceSnapshot = options.captureWorkspaceSnapshot;
    this.worktreeRoot = resolve(options.worktreeRoot ?? defaultTaskWorktreeRoot());
    this.taskFeatureNameResolver = options.taskFeatureNameResolver;
  }

  public async observe(task: LarkTask): Promise<void> {
    const existing = this.db.getTask(task.guid);

    // Completion is an explicit user action. Handle it before field validation
    // so removing a custom field cannot leave a finished run in RUNNING forever.
    if (isLarkTaskCompleted(task)) {
      if (existing?.state === "RUNNING" || existing?.state === "QUEUED") {
        await this.cancelTask(task.guid, "用户已在飞书完成任务。");
      } else if (existing?.state === "WAITING_REVIEW") {
        this.db.acceptTask(task.guid);
      } else if (
        existing?.state === "DISCOVERED" ||
        existing?.state === "BLOCKED_CONFIG" ||
        existing?.state === "FAILED"
      ) {
        this.db.cancelTask(task.guid, "用户已在飞书完成任务。");
      }
      return;
    }

    const routed = routeTask(task, this.config);
    if (!routed.ok) {
      await this.blockTask(task, routed.problem.message, routed.problem.code);
      return;
    }

    const candidate = routed.task;
    if (
      existing?.thread_id &&
      (existing.project_key !== candidate.projectKey || existing.repo !== candidate.repo)
    ) {
      const message =
        existing.project_key !== candidate.projectKey
          ? `任务已经在项目 ${existing.project_key} 中创建过 Codex thread，不能切换到项目 ${candidate.projectKey} 恢复原 thread。请为新项目创建新任务。`
          : `任务的项目 ${candidate.projectKey} 已映射到不同的本地仓库，不能在原 thread 中继续。请检查配置或新建任务。`;
      await this.cancelTaskIfActive(task.guid, message);
      this.db.recordBlockedConfig({
        taskGuid: task.guid,
        inputHash: existing.input_hash,
        inputText: existing.input_text,
        message,
        preserveProject: true,
        comment: formatBlockedComment(message),
      });
      return;
    }

    const inputText = serializeTaskInput(candidate.input);
    const previousInput = parseTaskInput(existing?.input_text);
    const prompt = buildRunPrompt(
      candidate.input,
      previousInput,
      Boolean(existing?.thread_id),
    );
    if (existing?.state === "RUNNING") {
      // The next poll sees the changed hash again after this run completes, at
      // which point it becomes a same-thread feedback run. Never run two turns
      // for the same task concurrently.
      return;
    }

    if (existing?.state === "QUEUED" && existing.active_run_id) {
      if (existing.input_hash !== candidate.inputHash) {
        const updated = this.db.updateQueuedRun({
          task: candidate,
          inputText,
          promptText: prompt,
          startedComment: "",
        });
        if (updated) {
          this.logger.info("updated queued task input", { taskGuid: task.guid });
        }
      }
      return;
    }

    const inputChanged = !existing || existing.input_hash !== candidate.inputHash;
    const shouldQueue =
      !existing ||
      existing.state === "DISCOVERED" ||
      existing.state === "BLOCKED_CONFIG" ||
      ((existing.state === "WAITING_REVIEW" ||
        existing.state === "FAILED" ||
        existing.state === "ACCEPTED" ||
        existing.state === "CANCELED") && inputChanged);
    if (!shouldQueue) {
      return;
    }

    const claim = this.db.claimRun({
      task: candidate,
      inputText,
      promptText: prompt,
      startedComment: (runId) =>
        formatStartedComment(runId, candidate.projectKey, candidate.sandboxMode),
    });
    if (!claim) {
      return;
    }
    this.queue.push(claim.runId);
    this.queuedRunIds.add(claim.runId);
    await this.pump();
  }

  public async submitWebTask(input: WebTaskSubmission, source?: WebTaskWorkspaceSource): Promise<StoredTask> {
    const description = input.description.trim();
    const summary = input.summary?.trim() || summarizeTaskDescription(description);
    if (summary.length > 300) throw new Error("任务标题不能超过 300 个字符。");
    if (!description) throw new Error("任务描述不能为空。");
    if (description.length > 20_000) throw new Error("任务描述不能超过 20000 个字符。");
    const projectKey = input.projectKey.trim();
    const attachmentIds = [...new Set(input.attachmentIds ?? [])];
    if (attachmentIds.length > 10 || attachmentIds.length !== (input.attachmentIds?.length ?? 0)) {
      throw new Error("每个任务最多添加 10 个不同附件。");
    }
    const idempotencyKey = input.idempotencyKey?.trim() || randomUUID();
    if (input.idempotencyKey !== undefined && (!input.idempotencyKey.trim() || input.idempotencyKey.length > 200)) {
      throw new Error("幂等键必须为 1 到 200 个字符。");
    }
    // Preserve the submitted intent, including an omitted default mode. Configuration
    // changes must not prevent replaying a request the server already accepted.
    const createWorktree = input.createWorktree === true || Boolean(source);
    const normalizedRequestJson = JSON.stringify({
      summary, description, projectKey, mode: input.mode?.trim() || null, attachmentIds,
      ...(createWorktree ? { createWorktree: true } : {}),
      ...(source ? { sourceTmuxSessionId: source.tmuxSessionId } : {}),
    });
    const previous = this.db.getWebTaskSubmission(idempotencyKey);
    if (previous) {
      if (previous.normalized_request_json !== normalizedRequestJson) throw new WebTaskSubmissionConflictError();
      const task = this.db.getTask(previous.task_guid);
      if (!task) throw new Error("已确认的任务记录不存在。");
      if (task.state === "QUEUED" && this.ownsQueuedWebRun(previous.run_id)) {
        const ready = await this.ensureTaskWorkspaceReady(task.task_guid, previous.run_id);
        if (ready) this.enqueueWebRun(previous.run_id);
      }
      await this.pump();
      return this.db.getTask(previous.task_guid)!;
    }
    const attachments = this.db.getStagedWebTaskAttachments(attachmentIds);
    if (attachments.length !== attachmentIds.length) {
      throw new Error("部分附件已过期或已绑定其他任务，请重新添加。");
    }
    const project = this.db.getAvailableProject(projectKey);
    if (!project) throw new Error("所选项目不存在、未启用或路径不可用。");
    const { key: modeKey, value: mode } = resolveWebMode(this.config, input.mode);
    const taskGuid = `web-${randomUUID()}`;
    if (source && resolve(source.directory) !== resolve(source.expectedDirectory)) {
      throw new GitWorkspaceError("Session 工作目录已变化，请刷新任务表单后重试。", 409);
    }
    const featureName = createWorktree
      ? await this.resolveTaskFeatureName(summary, description)
      : undefined;
    const preparedWorkspace = createWorktree
      ? await prepareTaskWorkspace({
        workspaceRoot: this.worktreeRoot,
        workspaceId: randomUUID(),
        taskGuid,
        projectKey,
        projectRoot: project.path,
        summary,
        featureName,
        ...(source ? { sourceDirectory: source.directory, sourceTmuxSessionId: source.tmuxSessionId } : {}),
      })
      : undefined;
    if (source && preparedWorkspace?.sourceSha !== source.expectedBaseSha) {
      throw new GitWorkspaceError("Session 来源提交已变化，请刷新任务表单后重试。", 409);
    }
    const routedTask: RoutedTask = {
      taskGuid,
      summary,
      description,
      projectKey,
      mode: modeKey,
      repo: project.path,
      sandboxMode: mode.sandboxMode,
      inputHash: computeInputHash({
        projectKey,
        mode: modeKey,
        summary,
        description,
      }),
      input: { projectKey, mode: modeKey, summary, description },
      completed: false,
      origin: "web",
    };
    const basePrompt = buildRunPrompt(routedTask.input, null, false);
    const promptSections = [basePrompt];
    if (preparedWorkspace) {
      promptSections.push(
        "",
        `本任务使用独立 Git worktree：${preparedWorkspace.worktreePath}`,
        `任务分支：${preparedWorkspace.branch}`,
        `基准分支：${preparedWorkspace.baseRef}`,
        `基准提交：${preparedWorkspace.baseSha}`,
      );
    }
    if (attachments.length > 0) {
      promptSections.push(
        "",
        "本次任务附带以下本地文件，请按需查看；图片会作为图像输入一并发送：",
        ...attachments.map((attachment) => `- ${attachment.file_name} (${attachment.mime_type})：${attachment.local_path}`),
      );
    }
    const promptText = promptSections.join("\n");
    const submission = this.db.claimWebTaskSubmission({
      idempotencyKey,
      ...(this.persistQueuedOwner ? { serviceInstanceId: this.serviceInstanceId } : {}),
      normalizedRequestJson,
      task: routedTask,
      inputText: serializeTaskInput(routedTask.input),
      promptText,
      attachmentIds,
      ...(preparedWorkspace ? { workspace: preparedWorkspace } : {}),
    });
    const runId = submission.status === "created" ? submission.claim.runId : submission.submission.run_id;
    const claimedTaskGuid = submission.status === "created" ? submission.claim.taskGuid : submission.submission.task_guid;
    const ready = this.ownsQueuedWebRun(runId) && await this.ensureTaskWorkspaceReady(claimedTaskGuid, runId);
    if (ready) this.enqueueWebRun(runId);
    await this.pump();
    const task = this.db.getTask(claimedTaskGuid);
    if (!task) throw new Error("任务已提交，但没有读取到本地任务记录。");
    return task;
  }

  /** Explicitly retries one failed or canceled Web task; each new retry needs its own idempotency key. */
  public async retryWebTask(taskGuid: string, idempotencyKey: string): Promise<StoredTask> {
    const key = idempotencyKey.trim();
    if (!key || idempotencyKey.length > 200) throw new Error("幂等键必须为 1 到 200 个字符。");
    const normalizedRequestJson = JSON.stringify({ kind: "web-task-retry", taskGuid });

    // Resolve an accepted retry first so replay remains idempotent even after the
    // retry itself has finished and the task is terminal again.
    const previousSubmission = this.db.getWebTaskSubmission(key);
    if (previousSubmission) {
      if (
        previousSubmission.task_guid !== taskGuid ||
        previousSubmission.normalized_request_json !== normalizedRequestJson
      ) {
        throw new WebTaskSubmissionConflictError();
      }
      const task = this.db.getTask(taskGuid);
      if (task?.state === "QUEUED" && this.ownsQueuedWebRun(previousSubmission.run_id)) {
        const ready = await this.ensureTaskWorkspaceReady(taskGuid, previousSubmission.run_id);
        if (ready) this.enqueueWebRun(previousSubmission.run_id);
      }
      await this.pump();
      const replayedTask = this.db.getTask(taskGuid);
      if (!replayedTask) throw new Error("已确认的重试记录不存在对应任务。");
      return replayedTask;
    }

    const existing = this.db.getTask(taskGuid);
    if (!existing || existing.origin !== "web") throw new Error("Bridge 网页任务不存在。");
    if (existing.state !== "FAILED" && existing.state !== "CANCELED") {
      throw new Error("任务只有在失败或已取消时才能显式重试。");
    }
    const input = parseTaskInput(existing.input_text);
    if (!input) throw new Error("原任务描述无法读取，不能重试。");
    const project = this.db.getAvailableProject(existing.project_key);
    if (!project || project.path !== existing.repo) {
      throw new Error("原项目不可用或目录已变更，请检查配置后再重试。");
    }
    await this.ensureExistingTaskWorkspace(existing.task_guid);
    const { value: mode } = resolveWebMode(this.config, existing.mode);
    const previousRun = this.db.getLatestRun(taskGuid);
    if (!previousRun) throw new Error("原任务没有可重试的运行记录。");

    const attachments = this.db.listWebTaskAttachments(taskGuid);
    const basePrompt = buildRunPrompt(input, null, false);
    const originalPrompt = attachments.length === 0
      ? basePrompt
      : [
          basePrompt,
          "",
          "本次任务附带以下本地文件，请按需查看；图片会作为图像输入一并发送：",
          ...attachments.map((attachment) => `- ${attachment.file_name} (${attachment.mime_type})：${attachment.local_path}`),
        ].join("\n");
    const promptText = [
      "用户通过 Bridge 任务面板明确请求重试上一次未完成的任务。",
      existing.thread_id
        ? "请复用当前 Codex thread 继续完成原任务，并保留已经完成的工作。"
        : "请按原始任务重新执行。",
      "",
      originalPrompt,
    ].join("\n");
    const routedTask: RoutedTask = {
      taskGuid,
      summary: input.summary,
      description: input.description,
      projectKey: existing.project_key,
      mode: existing.mode,
      repo: existing.repo,
      sandboxMode: mode.sandboxMode,
      inputHash: existing.input_hash,
      input,
      completed: false,
      origin: "web",
    };
    const submission = this.db.claimWebTaskSubmission({
      idempotencyKey: key,
      ...(this.persistQueuedOwner ? { serviceInstanceId: this.serviceInstanceId } : {}),
      normalizedRequestJson,
      task: routedTask,
      inputText: existing.input_text,
      promptText,
    });
    const runId = submission.status === "created" ? submission.claim.runId : submission.submission.run_id;
    this.enqueueWebRun(runId);
    await this.pump();
    const task = this.db.getTask(taskGuid);
    if (!task) throw new Error("任务已重试，但没有读取到本地任务记录。");
    return task;
  }

  public async appendWebTaskFollowup(taskGuid: string, details: string, idempotencyKey: string): Promise<StoredTask> {
    const normalizedDetails = details.trim();
    const key = idempotencyKey.trim();
    if (!normalizedDetails || normalizedDetails.length > 2000) throw new Error("补充内容须为 1 到 2000 个字符。");
    if (!key || key.length > 200) throw new Error("无效的幂等键。");
    const normalizedRequestJson = JSON.stringify({ kind: "web-task-followup", taskGuid, details: normalizedDetails });
    const previousSubmission = this.db.getWebTaskSubmission(key);
    if (previousSubmission) {
      if (previousSubmission.task_guid !== taskGuid || previousSubmission.normalized_request_json !== normalizedRequestJson) {
        throw new WebTaskSubmissionConflictError();
      }
      const task = this.db.getTask(taskGuid);
      if (task?.state === "QUEUED" && this.ownsQueuedWebRun(previousSubmission.run_id)) {
        const ready = await this.ensureTaskWorkspaceReady(taskGuid, previousSubmission.run_id);
        if (ready) this.enqueueWebRun(previousSubmission.run_id);
      }
      await this.pump();
      const replayedTask = this.db.getTask(taskGuid);
      if (!replayedTask) throw new Error("已确认的续问记录不存在对应任务。");
      return replayedTask;
    }
    const existing = this.db.getTask(taskGuid);
    if (!existing || existing.origin !== "web") throw new Error("Bridge 网页任务不存在。");
    if (existing.state === "RUNNING" || existing.state === "QUEUED") throw new Error("任务正在执行，请完成后再追加。");
    const previousInput = parseTaskInput(existing.input_text);
    if (!previousInput) throw new Error("原任务描述无法读取。");
    const description = `${previousInput.description}\n\n补充信息：\n${normalizedDetails}`;
    if (description.length > 20_000) throw new Error("追加后任务描述超过 20000 个字符。");
    const project = this.db.getAvailableProject(existing.project_key);
    if (!project || project.path !== existing.repo) throw new Error("原项目不可用或目录已变更，请新建任务。");
    await this.ensureExistingTaskWorkspace(existing.task_guid);
    const { value: mode } = resolveWebMode(this.config, existing.mode);
    const input = { ...previousInput, description };
    const routedTask: RoutedTask = {
      taskGuid, summary: input.summary, description,
      projectKey: existing.project_key, mode: existing.mode, repo: existing.repo,
      sandboxMode: mode.sandboxMode, inputHash: computeInputHash(input),
      input, completed: false, origin: "web",
    };
    const submission = this.db.claimWebTaskSubmission({
      idempotencyKey: key, ...(this.persistQueuedOwner ? { serviceInstanceId: this.serviceInstanceId } : {}), normalizedRequestJson, task: routedTask,
      inputText: serializeTaskInput(input),
      promptText: existing.thread_id
        ? `用户通过 Bridge 任务面板追加了信息：\n${normalizedDetails}\n\n请基于当前 thread 继续处理，完成后重新总结结果。`
        : buildRunPrompt(input, previousInput, false),
    });
    const runId = submission.status === "created" ? submission.claim.runId : submission.submission.run_id;
    const ready = this.ownsQueuedWebRun(runId) && await this.ensureTaskWorkspaceReady(taskGuid, runId);
    if (ready) this.enqueueWebRun(runId);
    await this.pump();
    return this.db.getTask(taskGuid)!;
  }

  public async flushOutbox(): Promise<void> {
    if (!this.larkOutboxEnabled || this.flushingOutbox) return;
    this.flushingOutbox = true;
    try {
      for (const entry of this.db.getDueOutbox()) {
        try {
          const payload = JSON.parse(entry.payload_json) as { content?: unknown };
          if (entry.operation !== "comment" || typeof payload.content !== "string") {
            this.db.markOutboxDelivered(entry.id);
            continue;
          }
          await this.lark.addComment(entry.task_guid, payload.content);
          this.db.markOutboxDelivered(entry.id);
        } catch (error) {
          const attempts = this.db.markOutboxFailed(entry.id);
          this.logger.warn("outbox delivery failed; will retry", {
            taskGuid: entry.task_guid,
            attempts,
            error: safeErrorMessage(error),
          });
        }
      }
    } finally {
      this.flushingOutbox = false;
    }
  }

  /** Interrupt a queued or running task from an explicitly authorized UI action. */
  public async interruptTask(
    taskGuid: string,
    reason = "用户通过 Bridge 看板请求中断本轮执行。",
  ): Promise<boolean> {
    const task = this.db.getTask(taskGuid);
    if (!task || (task.state !== "RUNNING" && task.state !== "QUEUED")) {
      return false;
    }
    await this.cancelTask(taskGuid, reason);
    return true;
  }

  /** Append a feedback block to Feishu and immediately reconcile the task. */
  public async appendFeedback(taskGuid: string, details: string): Promise<StoredTask> {
    const normalized = details.trim();
    if (!normalized) {
      throw new Error("补充内容不能为空。");
    }
    if (normalized.length > 2000) {
      throw new Error("补充内容不能超过 2000 个字符。");
    }
    const existing = this.db.getTask(taskGuid);
    if (!existing) {
      throw new Error(`本地没有任务记录 ${taskGuid}。`);
    }
    if (existing.origin === "web") {
      throw new Error("该任务由 Bridge 看板创建；请新建任务提交补充内容。");
    }

    const current = await this.lark.getTask(taskGuid);
    if (isLarkTaskCompleted(current)) {
      await this.lark.reopenTask(taskGuid);
    }
    const currentDescription = typeof current.description === "string"
      ? current.description
      : "";
    const feedback = `补充反馈（Bridge 看板）：\n${normalized}`;
    const nextDescription = currentDescription.trim()
      ? `${currentDescription}\n\n${feedback}`
      : feedback;
    if (nextDescription.length > 3000) {
      throw new Error("追加后飞书任务描述超过 3000 个字符，请先精简原描述。");
    }
    await this.lark.updateDescription(taskGuid, nextDescription);
    const refreshed = await this.lark.getTask(taskGuid);
    await this.observe(refreshed);
    const result = this.db.getTask(taskGuid);
    if (!result) {
      throw new Error(`更新后找不到本地任务记录 ${taskGuid}。`);
    }
    return result;
  }

  public recoverInterruptedRuns(): void {
    const recovered = this.db.recoverInterruptedRuns();
    if (recovered.length > 0) {
      this.logger.warn("recovered interrupted Codex runs", { count: recovered.length });
    }
    for (const runId of this.db.listQueuedWebRunIds()) this.enqueueWebRun(runId);
    void this.pump();
  }

  private ownsQueuedWebRun(runId: string): boolean {
    const run = this.db.getRun(runId);
    return Boolean(run && run.state === "QUEUED" && (!this.persistQueuedOwner || run.service_instance_id === this.serviceInstanceId));
  }

  private enqueueWebRun(runId: string): void {
    if (this.queuedRunIds.has(runId) || this.active.has(runId) || !this.ownsQueuedWebRun(runId)) return;
    this.queue.push(runId);
    this.queuedRunIds.add(runId);
  }

  public async shutdown(): Promise<void> {
    this.stopping = true;
    this.queue.length = 0;
    this.queuedRunIds.clear();
    const activeRuns = [...this.active.values()];
    for (const active of activeRuns) {
      active.cancelRequested = true;
      await active.handle.terminate();
    }
    await Promise.all(activeRuns.map((active) => active.monitor));
  }

  public async waitForIdle(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.active.size === 0 && this.queue.length === 0) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.active.size === 0 && this.queue.length === 0;
  }

  public get activeRunCount(): number {
    return this.active.size;
  }

  /** Includes a queued run currently being provisioned before its worker starts. */
  public get isIdleForDevelopmentRotation(): boolean {
    return !this.pumping && this.active.size === 0 && this.queue.length === 0;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopping) return;
    this.pumping = true;
    try {
      while (!this.stopping && this.active.size < this.config.maxConcurrency) {
        const runId = this.queue.shift();
        if (!runId) break;
        this.queuedRunIds.delete(runId);
        const run = this.db.getRun(runId);
        if (!run || run.state !== "QUEUED" || (this.persistQueuedOwner && run.service_instance_id !== this.serviceInstanceId)) continue;
        const task = this.db.getTask(run.task_guid);
        const workspace = task?.origin === "web" ? this.db.getTaskWorkspace(task.task_guid) : null;
        if (task?.origin === "web" && workspace && !(await this.ensureTaskWorkspaceReady(task.task_guid, runId))) {
          continue;
        }
        if (task?.origin === "web" && this.captureWorkspaceSnapshot) {
          const workingDirectory = workspace?.working_directory ?? task.repo;
          await this.recordWorkspaceSnapshot(runId, "before", workingDirectory);
        }

        let handle: WorkerHandle;
        try {
          handle = this.workerRunner.start(runId);
        } catch (error) {
          const message = safeErrorMessage(error);
          this.db.finishRun(runId, {
            status: "failed",
            error: message,
            comment: this.db.getTask(run.task_guid)?.origin === "web"
              ? undefined
              : formatFailedComment(message),
          });
          this.logger.error("failed to start Codex worker", {
            runId,
            error: message,
          });
          continue;
        }

        if (!this.db.markRunRunning(runId, handle.pid, this.serviceInstanceId)) {
          await handle.terminate();
          continue;
        }

        const active: ActiveRun = {
          runId,
          taskGuid: run.task_guid,
          handle,
          cancelRequested: false,
          timedOut: false,
          monitor: Promise.resolve(),
        };
        this.active.set(runId, active);
        active.monitor = Promise.resolve().then(() => this.monitor(active));
        // An asynchronous worker may finish before this tick returns; the
        // monitor still owns the lifecycle and removes the active entry.
      }
    } finally {
      this.pumping = false;
    }
  }

  private async monitor(active: ActiveRun): Promise<void> {
    let timeoutTimer: NodeJS.Timeout | undefined;
    timeoutTimer = setTimeout(() => {
      active.timedOut = true;
      void active.handle.terminate();
    }, this.config.runTimeoutSeconds * 1000);

    let result: WorkerResult;
    try {
      result = await active.handle.result;
    } catch (error) {
      result = {
        status: "failed",
        error: safeErrorMessage(error),
        errorKind: "crash",
      };
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }

    if (active.timedOut) {
      result = {
        status: "failed",
        error: `Codex worker 超过 ${this.config.runTimeoutSeconds} 秒运行上限。`,
        errorKind: "timeout",
      };
    } else if (active.cancelRequested || result.status === "canceled") {
      result = {
        ...result,
        status: "canceled",
        error: result.error ?? "用户取消了本轮执行。",
        errorKind: "canceled",
      };
    }

    if (result.threadId) {
      this.db.saveThreadId(active.runId, result.threadId);
    }
    const run = this.db.getRun(active.runId);
    const task = this.db.getTask(active.taskGuid);
    if (run && task) {
      const workspace = task.origin === "web" ? this.db.getTaskWorkspace(task.task_guid) : null;
      if (task.origin === "web" && this.captureWorkspaceSnapshot) {
        await this.recordWorkspaceSnapshot(active.runId, "after", workspace?.working_directory ?? task.repo);
      }
      if (result.status === "succeeded") {
        const threadId = result.threadId ?? run.thread_id ?? task.thread_id;
        const comment = formatCompletedComment({
          runId: active.runId,
          projectKey: task.project_key,
          finalResponse: result.finalResponse ?? "",
          threadId,
          duration: formatDuration(run.started_at),
        });
        this.db.finishRun(active.runId, {
          status: "succeeded",
          finalResponse: result.finalResponse,
          usage: result.usage,
          comment: task.origin === "web" ? undefined : comment,
        });
      } else if (result.status === "canceled") {
        this.db.finishRun(active.runId, {
          status: "canceled",
          error: result.error,
          comment: task.origin === "web" ? undefined : active.cancelRequested
            ? formatCanceledComment(result.error ?? "用户取消了本轮执行。", active.runId)
            : undefined,
        });
      } else {
        const error = result.error ?? "Codex worker 未提供错误信息。";
        this.db.finishRun(active.runId, {
          status: "failed",
          error,
          comment: task.origin === "web"
            ? undefined
            : formatFailedComment(error, result.errorKind === "proxy"),
        });
      }
    }

    this.active.delete(active.runId);
    await this.pump();
  }

  private async recordWorkspaceSnapshot(runId: string, stage: "before" | "after", repo: string): Promise<void> {
    if (!this.captureWorkspaceSnapshot) return;
    try {
      this.db.saveRunWorkspaceSnapshot(runId, stage, await this.captureWorkspaceSnapshot(repo));
    } catch (error) {
      this.logger.warn("could not capture Web run workspace metadata", { runId, stage, error: safeErrorMessage(error) });
    }
  }

  private async resolveTaskFeatureName(summary: string, description: string): Promise<string> {
    const resolved = this.taskFeatureNameResolver
      ? await this.taskFeatureNameResolver({ summary, description })
      : await summarizeTaskFeatureName({
        codexPath: this.config.codex.cliPath,
        summary,
        description,
        env: this.config.codex.env,
      });
    const fallback = fallbackTaskFeatureName(summary) || "task";
    if (resolved) return resolved;
    this.logger.warn("could not summarize task feature name with gpt-5.6-luna; using a deterministic short name", {
      fallback,
    });
    return fallback;
  }

  private async ensureExistingTaskWorkspace(taskGuid: string): Promise<void> {
    const workspace = this.db.getTaskWorkspace(taskGuid);
    if (!workspace) return;
    if (workspace.status === "removed" || workspace.followups_closed_at) {
      throw new Error("任务工作区已归档或移除，不能继续该任务。");
    }
    try {
      await provisionTaskWorkspace(workspace);
      this.db.markTaskWorkspaceReady(workspace.workspace_id);
    } catch (error) {
      const message = safeErrorMessage(error);
      this.db.markTaskWorkspaceFailed(workspace.workspace_id, message);
      throw error;
    }
  }

  private async ensureTaskWorkspaceReady(taskGuid: string, runId: string): Promise<boolean> {
    const workspace = this.db.getTaskWorkspace(taskGuid);
    if (!workspace) return true;
    const queuedTask = this.db.getTask(taskGuid);
    if (queuedTask?.state !== "QUEUED" || queuedTask.active_run_id !== runId) return true;
    if (workspace.status === "removed" || workspace.followups_closed_at) {
      const message = "任务工作区已归档或移除，不能启动本轮执行。";
      this.db.markTaskWorkspaceFailed(workspace.workspace_id, message);
      const task = this.db.getTask(taskGuid);
      if (task?.state === "QUEUED" && task.active_run_id === runId) {
        this.db.finishRun(runId, { status: "failed", error: message });
      }
      return false;
    }
    try {
      await provisionTaskWorkspace(workspace);
      const currentTask = this.db.getTask(taskGuid);
      if (currentTask?.state === "QUEUED" && currentTask.active_run_id === runId) {
        this.db.markTaskWorkspaceReady(workspace.workspace_id);
      }
      return true;
    } catch (error) {
      const message = safeErrorMessage(error);
      const task = this.db.getTask(taskGuid);
      if (task?.state === "QUEUED" && task.active_run_id === runId) {
        this.db.markTaskWorkspaceFailed(workspace.workspace_id, message);
        this.db.finishRun(runId, { status: "failed", error: message });
      }
      this.logger.error("could not provision task worktree", { taskGuid, runId, error: message });
      return false;
    }
  }

  private async blockTask(
    task: LarkTask,
    message: string,
    problemCode: string,
  ): Promise<void> {
    const existing = this.db.getTask(task.guid);
    if (existing?.state === "RUNNING" || existing?.state === "QUEUED") {
      await this.cancelTask(task.guid, message);
    }
    const preserveProject = Boolean(existing?.thread_id);
    const input = {
      projectKey: preserveProject ? existing?.project_key ?? problemCode : problemCode,
      mode: preserveProject ? existing?.mode ?? "" : "",
      summary: typeof task.summary === "string" ? task.summary : "",
      description: typeof task.description === "string" ? task.description : "",
    };
    this.db.recordBlockedConfig({
      taskGuid: task.guid,
      projectKey: input.projectKey,
      mode: input.mode,
      repo: existing?.repo,
      inputHash: preserveProject && existing ? existing.input_hash : computeInputHash(input),
      inputText: preserveProject && existing ? existing.input_text : serializeTaskInput(input),
      message,
      preserveProject,
      comment: formatBlockedComment(message),
    });
  }

  private async cancelTaskIfActive(taskGuid: string, reason: string): Promise<void> {
    const existing = this.db.getTask(taskGuid);
    if (existing?.state === "RUNNING" || existing?.state === "QUEUED") {
      await this.cancelTask(taskGuid, reason);
    }
  }

  private async cancelTask(taskGuid: string, reason: string): Promise<void> {
    const task = this.db.getTask(taskGuid);
    const active = task?.active_run_id ? this.active.get(task.active_run_id) : undefined;
    // Mark the database first. A worker can finish between any two awaits; the
    // monitor must then observe CANCELED and never turn the task back into
    // WAITING_REVIEW.
    const runId = this.db.cancelTask(taskGuid, reason);
    if (runId) {
      this.removeQueuedRun(runId);
    }
    if (active) {
      active.cancelRequested = true;
      await active.handle.terminate();
    } else if (runId && task?.origin !== "web") {
      // A queued run has no monitor to emit the cancellation comment.
      this.db.enqueueComment(taskGuid, formatCanceledComment(reason, runId));
    }
  }

  private removeQueuedRun(runId: string): void {
    if (!this.queuedRunIds.has(runId)) return;
    this.queuedRunIds.delete(runId);
    const index = this.queue.indexOf(runId);
    if (index >= 0) this.queue.splice(index, 1);
  }
}

const consoleLogger: Logger = {
  info(message, details) {
    console.info(message, details ?? "");
  },
  warn(message, details) {
    console.warn(message, details ?? "");
  },
  error(message, details) {
    console.error(message, details ?? "");
  },
};

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(access[_-]?token|app[_-]?secret|api[_-]?key|authorization)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

function summarizeTaskDescription(description: string): string {
  const firstLine = description.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  return (firstLine || "Codex 任务").replace(/\s+/g, " ").slice(0, 300);
}

function resolveWebMode(
  config: BridgeConfig,
  requestedMode?: string,
): { key: string; value: ModeConfig } {
  const requested = requestedMode?.trim();
  if (requested) {
    const configured = config.modes[requested];
    if (!configured) throw new Error("所选执行模式不在本地配置中。");
    return { key: requested, value: configured };
  }
  const defaultKey = config.direct.mode && config.modes[config.direct.mode]
    ? config.direct.mode
    : config.modes.implement
      ? "implement"
      : Object.keys(config.modes).sort()[0];
  if (defaultKey) return { key: defaultKey, value: config.modes[defaultKey] };
  return {
    key: "implement",
    value: { optionGuid: "web-default-implement", sandboxMode: "workspace-write" },
  };
}
