import { execFile } from "node:child_process";
import { createReadStream, mkdirSync, existsSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AampTaskAgentRuntime } from "./aamp-task-agent.js";
import { AampRelayClient, reconcileRunningAampTasks } from "./aamp-relay.js";
import { isDirectExecutionMode, loadConfig, parseExecutionMode } from "./config.js";
import { buildCodexAppServerEnvironment, CodexAppServerClient } from "./codex-app-server.js";
import { CodexHistoryService } from "./codex-history.js";
import { isExecutableCodexPath, resolveCodexCliPath } from "./codex-path.js";
import { StateDatabase } from "./db.js";
import { defaultBridgeAttachmentRoots } from "./bridge-backup.js";
import { BridgeBackupScheduler } from "./backup-scheduler.js";
import { initializeProjectRegistry, writeProjectRegistrySnapshot } from "./project-registry.js";
import { TmuxDashboardApi } from "./tmux-dashboard-api.js";
import { Dispatcher } from "./dispatcher.js";
import { captureGitWorkspaceSnapshot } from "./run-artifacts.js";
import { LarkCliClient } from "./lark.js";
import { LocalCodexNotificationWatcher } from "./local-codex-notifications.js";
import { Poller } from "./poller.js";
import type { ExecutionMode, Logger } from "./types.js";
import { DashboardServer } from "./web.js";
import { WebPairingAuth } from "./web-auth.js";
import { ChildWorkerRunner } from "./worker-runner.js";
import { isSingleBinaryRuntime, resolveBridgeDataRoot, resolveBridgeProjectRoot } from "./portable-runtime.js";

// The legacy Feishu task-list poller is retained for future rollback work, but
// it must not be started while the AAMP + Relay path is the active workflow.
const LEGACY_POLLING_ENABLED = false;

export interface MainArguments {
  configPath: string;
  dbPath: string;
  once: boolean;
  executionMode?: ExecutionMode;
  webOnly?: boolean;
  webPort?: number;
  help?: boolean;
}

function createDashboardTaskDispatcher(
  config: ReturnType<typeof loadConfig>,
  args: MainArguments,
  db: StateDatabase,
  logger: Logger,
  supervisedInstance?: string,
): Dispatcher {
  const workerScript = isSingleBinaryRuntime()
    ? "--bridge-worker"
    : join(
      dirname(fileURLToPath(import.meta.url)),
      existsSync(join(dirname(fileURLToPath(import.meta.url)), "codex-worker.js"))
        ? "codex-worker.js"
        : "codex-worker.ts",
    );
  const codexWorker = new ChildWorkerRunner({
    workerScript,
    dbPath: resolve(args.dbPath),
    configPath: resolve(args.configPath),
    executable: process.execPath,
    onEvent: (runId, event) => {
      if (event.type === "thread.started") db.saveThreadId(runId, event.threadId);
      else if (event.type === "worker.progress") db.recordRunProgress(runId, event.progress);
    },
    logger,
  });
  const dispatcher = new Dispatcher({
    db,
    lark: new LarkCliClient(config, { logger }),
    config,
    workerRunner: codexWorker,
    captureWorkspaceSnapshot: captureGitWorkspaceSnapshot,
    larkOutboxEnabled: false,
    ...(supervisedInstance ? { serviceInstanceId: supervisedInstance, persistQueuedOwner: true } : {}),
    logger,
  });
  dispatcher.recoverInterruptedRuns();
  return dispatcher;
}

function dashboardBackupOptions(databasePathInput: string, taskAttachmentsDirectoryInput: string): {
  backupRoot: string;
  backupAttachmentRoots: ReturnType<typeof defaultBridgeAttachmentRoots>;
} {
  const databasePath = resolve(databasePathInput);
  let canonicalDatabasePath = databasePath;
  try { canonicalDatabasePath = realpathSync.native(databasePath); } catch { /* Dashboard startup validates the database separately. */ }
  const dataRoot = resolveBridgeDataRoot(import.meta.url);
  const attachmentRoots = defaultBridgeAttachmentRoots(canonicalDatabasePath, dataRoot);
  attachmentRoots.web = [...new Set([
    ...attachmentRoots.web,
    resolve(taskAttachmentsDirectoryInput),
    join(dirname(databasePath), "task-attachments"),
  ])];
  return {
    backupRoot: join(dirname(canonicalDatabasePath), "backups"),
    backupAttachmentRoots: attachmentRoots,
  };
}

function dashboardTaskActions(dispatcher: Dispatcher) {
  return {
    createTask: (input: Parameters<Dispatcher["submitWebTask"]>[0]) => dispatcher.submitWebTask(input),
    retryWebTask: (taskGuid: string, idempotencyKey: string) => dispatcher.retryWebTask(taskGuid, idempotencyKey),
    interruptTask: async (taskGuid: string, reason?: string) => ({
      ok: await dispatcher.interruptTask(taskGuid, reason),
    }),
    appendFeedback: async (taskGuid: string, details: string) => ({
      ok: true,
      state: (await dispatcher.appendFeedback(taskGuid, details)).state,
    }),
    appendWebFollowup: (taskGuid: string, details: string, idempotencyKey: string) =>
      dispatcher.appendWebTaskFollowup(taskGuid, details, idempotencyKey),
  };
}

function resolveDashboardListenHost(configuredHost: string): string {
  return process.env.FEISHU_CODEX_BRIDGE_LAN_BIND === "1" ? "0.0.0.0" : configuredHost;
}

function createCodexHistoryService(
  config: ReturnType<typeof loadConfig>,
  projectRoot: string,
  logger: Logger,
  db: StateDatabase,
): CodexHistoryService {
  let executable = config.codex.cliPath;
  if (!isExecutableCodexPath(executable)) {
    // Do not let `bun run`'s node_modules/.bin/codex shadow the system Codex
    // that owns the user's local homes and state database. Keep PATH-based
    // discovery for the configured path above; fallback discovery prefers the
    // known user/system/App locations instead.
    const discovered = resolveCodexCliPath({
      environment: { ...process.env, CODEX_PATH: undefined, PATH: "" },
    });
    if (discovered) {
      logger.warn("configured Codex path is unavailable; local history will use the discovered executable", {
        configuredPath: executable,
        executable: discovered.path,
      });
      executable = discovered.path;
    }
  }
  return new CodexHistoryService({
    executable,
    cwd: projectRoot,
    environment: buildCodexAppServerEnvironment(config),
    listCacheStore: db,
    detailCacheStore: db,
    threadHomePreferenceStore: db,
    runStore: db,
    usageSnapshotStore: db,
    usageSummaryStore: db,
    logger,
  });
}

const DEV_WATCH_ROLE = "FEISHU_CODEX_BRIDGE_DEV_WATCH_CHILD";
const DEV_WATCH_MANAGER = "FEISHU_CODEX_BRIDGE_DEV_WATCH_MANAGER_PID";
const DEV_WATCH_GENERATION = "FEISHU_CODEX_BRIDGE_DEV_WATCH_GENERATION";
const DEV_WATCH_INSTANCE = "FEISHU_CODEX_BRIDGE_DEV_WATCH_INSTANCE";

function managedDevelopmentWatch(): boolean {
  if (process.env[DEV_WATCH_ROLE] !== "1") return false;
  const manager = Number(process.env[DEV_WATCH_MANAGER]);
  if (!Number.isSafeInteger(manager) || manager <= 1 || process.ppid !== manager || !process.env[DEV_WATCH_GENERATION]
    || !/^dev-watch-[0-9a-f-]{36}$/i.test(process.env[DEV_WATCH_INSTANCE] ?? "")) {
    throw new Error("开发 watcher 的管理进程或控制通道不可用。");
  }
  return true;
}

function sendDevelopmentWatchEvent(type: string, reason?: string): boolean {
  const generation = process.env[DEV_WATCH_GENERATION];
  if (!generation) return false;
  try {
    writeSync(3, `${JSON.stringify({ type, generation, pid: process.pid, ...(reason ? { reason } : {}) })}\n`);
    return true;
  } catch { return false; }
}

/** Unknown live children are a reason to defer; tmux servers and attach clients survive a bridge reconnect. */
export function hasUnsafeDevelopmentChildren(output: string, parentPid: number, psPid: number | undefined): boolean {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || Number(match[2]) !== parentPid || Number(match[1]) === psPid || match[3]!.startsWith("Z")) continue;
    const executable = basename(match[4]!.trim().split(/\s+/, 1)[0] ?? "");
    if (!/^tmux:?$/.test(executable)) return true;
  }
  return false;
}

function noUnsafeDevelopmentChildren(): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const child = execFile("/bin/ps", ["-axo", "pid=,ppid=,stat=,comm="], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      resolvePromise(!error && !hasUnsafeDevelopmentChildren(stdout, process.pid, child.pid));
    });
  });
}

async function runWebOnlyMode(
  config: ReturnType<typeof loadConfig>,
  args: MainArguments,
  logger: Logger,
  backups: BridgeBackupScheduler | null,
): Promise<void> {
  const managed = managedDevelopmentWatch();
  const lostHook = Symbol.for("feishu-codex-bridge.dev-watch-manager-lost");
  let supervisorLost = false;
  let onSupervisorLost: () => void = () => {};
  const markSupervisorLost = (): void => { supervisorLost = true; onSupervisorLost(); };
  if (managed) (globalThis as unknown as Record<symbol, unknown>)[lostHook] = markSupervisorLost;
  const control = managed ? createReadStream("", { fd: 4, autoClose: false }) : null;
  let controlBuffer = "";
  let prepareRotation: () => Promise<void> = async () => {};
  let cancelRotation: () => void = () => {};
  let resolveStartup: (guarded: boolean) => void = () => {};
  let rejectStartup: (error: Error) => void = () => {};
  const startupMode = new Promise<boolean>((resolvePromise, rejectPromise) => {
    resolveStartup = resolvePromise;
    rejectStartup = rejectPromise;
  });
  control?.setEncoding("utf8");
  control?.on("data", (value: string | Buffer) => {
    controlBuffer += value.toString();
    if (controlBuffer.length > 65_536) controlBuffer = "";
    let newline: number;
    while ((newline = controlBuffer.indexOf("\n")) >= 0) {
      const line = controlBuffer.slice(0, newline);
      controlBuffer = controlBuffer.slice(newline + 1);
      try {
        const message = JSON.parse(line) as { type?: string; generation?: string; guarded?: boolean };
        if (message.generation !== process.env[DEV_WATCH_GENERATION]) continue;
        if (message.type === "startup" && typeof message.guarded === "boolean") resolveStartup(message.guarded);
        if (message.type === "prepare") void prepareRotation();
        if (message.type === "cancel") cancelRotation();
      } catch { /* Ignore malformed control messages. */ }
    }
  });
  control?.on("error", (error) => { rejectStartup(error); logger.warn("development watcher control unavailable", { error: error.message }); });
  control?.on("end", () => { markSupervisorLost(); rejectStartup(new Error("开发 watcher 管理器已退出。")); });
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let guardedStartup = false;
  if (managed) {
    try {
      guardedStartup = await Promise.race([startupMode, new Promise<never>((_resolve, rejectPromise) => {
        startupTimer = setTimeout(() => rejectPromise(new Error("开发 watcher 未收到管理器启动确认。")), 5_000);
      })]);
    } catch (error) {
      control?.destroy();
      if (supervisorLost) process.exit(0);
      throw error;
    } finally { if (startupTimer) clearTimeout(startupTimer); }
  }
  const db = new StateDatabase(args.dbPath);
  const busy = Symbol("shared development recovery busy");
  const createServices = () => {
    initializeProjectRegistry(db, config.projects);
    return {
      dispatcher: createDashboardTaskDispatcher(config, args, db, logger, managed ? process.env[DEV_WATCH_INSTANCE] : undefined),
      codexHistory: createCodexHistoryService(config, resolveBridgeProjectRoot(import.meta.url), logger, db),
    };
  };
  let services: ReturnType<typeof createServices>;
  try {
    if (guardedStartup) {
      let announced = false;
      for (;;) {
        try {
          // Hold a write lock from the shared-state check through both recovery constructors.
          services = db.transaction(() => {
            if (db.hasActiveDevelopmentRecovery(process.env[DEV_WATCH_INSTANCE])) throw busy;
            return createServices();
          }, { immediate: true });
          break;
        } catch (error) {
          const sqliteBusy = error instanceof Error && /(?:database is locked|database is busy|SQLITE_BUSY)/i.test(error.message);
          if (error !== busy && !sqliteBusy) throw error;
          if (!announced) {
            announced = true;
            logger.warn("development API startup deferred while shared task or history work is active");
            sendDevelopmentWatchEvent("blocked", "shared work or database lock");
          }
          await new Promise((done) => setTimeout(done, 2_000));
          if (supervisorLost) { db.close(); process.exit(0); }
        }
      }
    } else services = createServices();
  } catch (error) {
    db.close();
    throw error;
  }
  const { dispatcher, codexHistory } = services;
  const port = args.webPort ?? 17310;
  const auth = new WebPairingAuth({ db, allowLocalRequests: true });
  const tmuxDashboardApi = new TmuxDashboardApi({
    db,
    logger,
    createTaskFromSession: (input, source) => dispatcher.submitWebTask(input, source),
  });
  const dashboard = new DashboardServer({
    db,
    databasePath: resolve(args.dbPath),
    ...dashboardBackupOptions(resolve(args.dbPath), join(dirname(resolve(args.dbPath)), "task-attachments")),
    executionMode: "web-only",
    codexCliPath: config.codex.cliPath,
    auth,
    tmuxDashboard: tmuxDashboardApi,
    codexHistory,
    developmentRotationEnabled: managed,
    host: resolveDashboardListenHost(config.web.host),
    port,
    modes: Object.keys(config.modes),
    linkToolProxy: config.codex.env,
    taskAttachmentsDirectory: join(dirname(resolve(args.dbPath)), "task-attachments"),
    actions: dashboardTaskActions(dispatcher),
    logger,
  });
  let resolveStopped: () => void = () => {};
  const stopped = new Promise<void>((resolvePromise) => {
    resolveStopped = resolvePromise;
  });
  let stopPromise: Promise<void> | undefined;
  let stoppingForShutdown = false;
  let preparingRotation = false;
  let rotationCancelRequested = false;
  let rotationPrepared = false;
  let rotationTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        try {
          await dispatcher.shutdown();
        } finally {
          try {
            await dashboard.stop();
          } finally {
            db.close();
          }
        }
      })();
    }
    return stopPromise;
  };
  const onSignal = (): void => {
    stoppingForShutdown = true;
    if (rotationTimer) clearTimeout(rotationTimer);
    void stop().then(() => {
      if (rotationPrepared) sendDevelopmentWatchEvent("rotation-stopped");
      resolveStopped();
    }, (error: unknown) => {
      logger.error("web-only development API shutdown failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      resolveStopped();
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const resumeAfterFailedRotation = (): void => {
    if (stoppingForShutdown) return;
    rotationPrepared = false;
    dashboard.cancelDevelopmentRotation();
    backups?.start();
  };
  cancelRotation = (): void => {
    rotationCancelRequested = true;
    if (!preparingRotation && rotationPrepared) resumeAfterFailedRotation();
  };
  const finishWithoutSupervisor = async (): Promise<void> => {
    if (stoppingForShutdown) return;
    stoppingForShutdown = true;
    if (rotationTimer) clearTimeout(rotationTimer);
    try {
      await stop();
      await backups?.stop();
      process.exit(0);
    } catch (error) {
      logger.error("development watcher could not stop after its supervisor exited", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  onSupervisorLost = () => {
    if (rotationPrepared) void finishWithoutSupervisor();
    else void prepareRotation();
  };
  prepareRotation = async (): Promise<void> => {
    if (preparingRotation || stoppingForShutdown) return;
    preparingRotation = true;
    rotationCancelRequested = false;
    try {
      if (backups && !backups.isIdleForDevelopmentRotation) {
        sendDevelopmentWatchEvent("busy", "scheduled backup is active");
        return;
      }
      await backups?.stop();
      const prepared = await dashboard.prepareDevelopmentRotation(
        () => dispatcher.isIdleForDevelopmentRotation,
        noUnsafeDevelopmentChildren,
      );
      if (!prepared) {
        resumeAfterFailedRotation();
        sendDevelopmentWatchEvent("busy", "active request, task, transfer, Demo, or child process");
        return;
      }
      if (rotationCancelRequested) {
        resumeAfterFailedRotation();
        return;
      }
      rotationPrepared = true;
      if (supervisorLost) { await finishWithoutSupervisor(); return; }
      if (!sendDevelopmentWatchEvent("rotation-ready")) {
        resumeAfterFailedRotation();
        return;
      }
      // Do not leave requests blocked if the manager disappears after the acknowledgement.
      rotationTimer = setTimeout(resumeAfterFailedRotation, 15_000);
      rotationTimer.unref?.();
    } catch (error) {
      resumeAfterFailedRotation();
      logger.warn("development watcher rotation deferred", { error: error instanceof Error ? error.message : String(error) });
      sendDevelopmentWatchEvent("busy", "safety check failed");
    } finally { preparingRotation = false; }
  };
  try {
    const url = await dashboard.start();
    if (supervisorLost) onSupervisorLost();
    logger.info("web-only development API started", {
      url,
      database: resolve(args.dbPath),
      messagingRuntime: "disabled",
    });
    if (managed) sendDevelopmentWatchEvent("ready");
    await stopped;
  } finally {
    if (rotationTimer) clearTimeout(rotationTimer);
    if (managed) delete (globalThis as unknown as Record<symbol, unknown>)[lostHook];
    control?.destroy();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await stop();
  }
}

export function parseMainArguments(argv: string[], cwd = process.cwd()): MainArguments {
  const root = resolve(cwd);
  let configPath = join(root, "config.json");
  let dbPath = join(root, "runtime", "bridge.db");
  let explicitDbPath = false;
  let once = false;
  let executionMode: ExecutionMode | undefined;
  let webOnly = false;
  let webPort: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // Bun can forward the conventional separator as a literal argument.
    // Accept it so both `bun run start --config ...` and
    // `bun run start -- --config ...` remain usable.
    if (arg === "--") {
      continue;
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--web-only") {
      webOnly = true;
    } else if (arg === "--web-port" || arg.startsWith("--web-port=")) {
      const inlinePrefix = arg.startsWith("--web-port=") ? "--web-port=" : undefined;
      const value = inlinePrefix ? arg.slice(inlinePrefix.length) : argv[index + 1];
      const port = Number(value);
      if (!value || value.startsWith("--") || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`${inlinePrefix ? "--web-port" : arg} requires a port from 1 to 65535`);
      }
      webPort = port;
      if (!inlinePrefix) index += 1;
    } else if (
      arg === "--mode"
      || arg === "--execution-mode"
      || arg.startsWith("--mode=")
      || arg.startsWith("--execution-mode=")
    ) {
      const inlinePrefix = arg.startsWith("--execution-mode=")
        ? "--execution-mode="
        : arg.startsWith("--mode=")
          ? "--mode="
          : undefined;
      const value = inlinePrefix
        ? arg.slice(inlinePrefix.length)
        : argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`${inlinePrefix ? inlinePrefix.slice(0, -1) : arg} requires an execution mode`);
      }
      executionMode = parseExecutionMode(value);
      if (!inlinePrefix) index += 1;
    } else if (
      arg === "--config"
      || arg === "--db"
      || arg.startsWith("--config=")
      || arg.startsWith("--db=")
    ) {
      const inlinePrefix = arg.startsWith("--config=")
        ? "--config="
        : arg.startsWith("--db=")
          ? "--db="
          : undefined;
      const value = inlinePrefix ? arg.slice(inlinePrefix.length) : argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`${inlinePrefix ? inlinePrefix.slice(0, -1) : arg} requires a path`);
      }
      if (arg === "--config" || inlinePrefix === "--config=") configPath = resolve(cwd, value);
      if (arg === "--db" || inlinePrefix === "--db=") {
        dbPath = resolve(cwd, value);
        explicitDbPath = true;
      }
      if (!inlinePrefix) index += 1;
    } else if (arg === "--help" || arg === "-h") {
      return { configPath, dbPath, once: false, executionMode, help: true };
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (webOnly && !explicitDbPath) dbPath = join(root, "runtime", "dev", "bridge.db");
  return {
    configPath,
    dbPath,
    once,
    executionMode,
    ...(webOnly ? { webOnly } : {}),
    ...(webPort !== undefined ? { webPort } : {}),
  };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const args = parseMainArguments(argv, process.cwd());
  if (args.help) {
    printUsage();
    return;
  }
  const logger = createLogger();
  const config = loadConfig(args.configPath, { executionMode: args.executionMode });
  const backups = args.once ? null : new BridgeBackupScheduler({
    databasePath: resolve(args.dbPath),
    backupRoot: dashboardBackupOptions(resolve(args.dbPath), join(dirname(resolve(args.dbPath)), "task-attachments")).backupRoot,
    logger,
  });
  backups?.start();
  try {
    await runConfiguredMode(config, args, logger, backups);
  } finally {
    await backups?.stop();
  }
}

async function runConfiguredMode(
  config: ReturnType<typeof loadConfig>,
  args: MainArguments,
  logger: Logger,
  backups: BridgeBackupScheduler | null,
): Promise<void> {
  if (args.webOnly) {
    await runWebOnlyMode(config, args, logger, backups);
    return;
  }
  const projectRoot = resolveBridgeProjectRoot(import.meta.url);
  mkdirSync(join(resolveBridgeDataRoot(import.meta.url), "runtime", "logs"), { recursive: true });

  if (config.execution.mode === "aamp-relay") {
    await runAampMode(config, projectRoot, args, logger);
    return;
  }
  if (isDirectExecutionMode(config.execution.mode)) {
    await runDirectMode(config, projectRoot, args, logger);
    return;
  }
  if (!LEGACY_POLLING_ENABLED) {
    throw new Error(
      "legacy polling mode is disabled; set execution.mode to aamp-relay or feishu-sqlite-codex",
    );
  }

  logger.info("bridge state database", { path: resolve(args.dbPath) });
  const db = new StateDatabase(args.dbPath);
  initializeProjectRegistry(db, config.projects);
  const lark = new LarkCliClient(config, { logger });
  const workerScript = isSingleBinaryRuntime()
    ? "--bridge-worker"
    : join(
      dirname(fileURLToPath(import.meta.url)),
      existsSync(join(dirname(fileURLToPath(import.meta.url)), "codex-worker.js"))
        ? "codex-worker.js"
        : "codex-worker.ts",
    );
  const runner = new ChildWorkerRunner({
    workerScript,
    dbPath: resolve(args.dbPath),
    configPath: resolve(args.configPath),
    executable: process.execPath,
    onEvent: (runId, event) => {
      if (event.type === "thread.started") {
        db.saveThreadId(runId, event.threadId);
      } else if (event.type === "worker.progress") {
        db.recordRunProgress(runId, event.progress);
      }
    },
    logger,
  });
  const dispatcher = new Dispatcher({
    db,
    lark,
    config,
    workerRunner: runner,
    logger,
  });
  const poller = new Poller({
    lark,
    db,
    dispatcher,
    intervalSeconds: config.pollIntervalSeconds,
    logger,
  });
  const auth = config.web.enabled
    ? new WebPairingAuth({ db })
    : null;
  const tmuxDashboardApi = config.web.enabled ? new TmuxDashboardApi({ db, logger }) : null;
  const dashboard = config.web.enabled
      ? new DashboardServer({
        db,
        databasePath: resolve(args.dbPath),
        ...dashboardBackupOptions(resolve(args.dbPath), join(dirname(resolve(args.dbPath)), "task-attachments")),
        executionMode: config.execution.mode,
        codexCliPath: config.codex.cliPath,
        auth: auth!,
        tmuxDashboard: tmuxDashboardApi!,
        codexHistory: createCodexHistoryService(config, projectRoot, logger, db),
        host: resolveDashboardListenHost(config.web.host),
        port: config.web.port,
        linkToolProxy: config.codex.env,
        modes: Object.keys(config.modes),
        taskAttachmentsDirectory: join(dirname(resolve(args.dbPath)), "task-attachments"),
        actions: {
          interruptTask: async (taskGuid, reason) => ({
            ok: await dispatcher.interruptTask(taskGuid, reason),
          }),
          appendFeedback: async (taskGuid, details) => ({
            ok: true,
            state: (await dispatcher.appendFeedback(taskGuid, details)).state,
          }),
          appendWebFollowup: (taskGuid, details, idempotencyKey) =>
            dispatcher.appendWebTaskFollowup(taskGuid, details, idempotencyKey),
        },
        logger,
      })
    : null;

  dispatcher.recoverInterruptedRuns();
  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    poller.stop();
    await dispatcher.shutdown();
    await dashboard?.stop();
    db.close();
  };
  const onSignal = (): void => {
    void stop();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let fatalExitPromise: Promise<void> | undefined;
  const handleFatalProcessError = (kind: string, reason: unknown): void => {
    if (fatalExitPromise) return;
    const message = reason instanceof Error
      ? reason.stack ?? reason.message
      : String(reason);
    logger.error(`direct runtime ${kind}`, { error: message });
    fatalExitPromise = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          stop(),
          new Promise<void>((resolvePromise) => {
            timer = setTimeout(resolvePromise, 5_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        process.exit(1);
      }
    })();
  };
  const onUncaughtException = (error: Error): void => {
    handleFatalProcessError("uncaught exception", error);
  };
  const onUnhandledRejection = (reason: unknown): void => {
    handleFatalProcessError("unhandled rejection", reason);
  };
  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);

  try {
    if (dashboard) {
      const dashboardUrl = await dashboard.start();
      logger.info("dashboard listening", { url: dashboardUrl });
    }
    if (args.once) {
      await poller.pollOnce();
      await dispatcher.waitForIdle(config.runTimeoutSeconds * 1000 + 5000);
      await dispatcher.flushOutbox();
    } else {
      await poller.run();
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("uncaughtException", onUncaughtException);
    process.off("unhandledRejection", onUnhandledRejection);
    await stop();
  }
}

async function runDirectMode(
  config: ReturnType<typeof loadConfig>,
  projectRoot: string,
  args: MainArguments,
  logger: Logger,
): Promise<void> {
  const dbPath = resolve(args.dbPath);
  const db = new StateDatabase(dbPath);
  initializeProjectRegistry(db, config.projects);
  logger.info("bridge state database", {
    path: dbPath,
    mode: config.execution.mode,
  });
  const { FeishuSqliteCodexRuntime } = await import("./feishu-sqlite-codex.js");
  const runtime = new FeishuSqliteCodexRuntime(config, {
    db,
    logger,
    attachmentsDir: join(resolveBridgeDataRoot(import.meta.url), "runtime", "direct", "attachments"),
  });
  const auth = config.web.enabled ? new WebPairingAuth({ db }) : null;
  const dashboardDispatcher = auth
    ? createDashboardTaskDispatcher(config, args, db, logger)
    : null;
  const tmuxDashboardApi = auth ? new TmuxDashboardApi({
    db,
    logger,
    ...(dashboardDispatcher
      ? { createTaskFromSession: (input, source) => dashboardDispatcher.submitWebTask(input, source) }
      : {}),
  }) : null;
  const dashboard = auth && tmuxDashboardApi && dashboardDispatcher
    ? new DashboardServer({
      db,
      databasePath: dbPath,
      ...dashboardBackupOptions(dbPath, join(dirname(dbPath), "task-attachments")),
      executionMode: config.execution.mode,
      codexCliPath: config.codex.cliPath,
      auth,
      tmuxDashboard: tmuxDashboardApi,
      codexHistory: createCodexHistoryService(config, projectRoot, logger, db),
      host: resolveDashboardListenHost(config.web.host),
      linkToolProxy: config.codex.env,
      port: config.web.port,
      modes: Object.keys(config.modes),
      taskAttachmentsDirectory: join(dirname(dbPath), "task-attachments"),
      actions: {
        ...dashboardTaskActions(dashboardDispatcher),
        appendDirectFollowup: async (taskId, details, idempotencyKey) =>
          db.appendWebDirectFollowup(taskId, details, idempotencyKey),
      },
      logger,
    })
    : null;
  const localNotifications = config.localNotifications.enabled
    && config.localNotifications.mode === "poll"
    ? new LocalCodexNotificationWatcher({
      createClient: () => new CodexAppServerClient({
        executable: config.codex.cliPath,
        cwd: projectRoot,
        env: buildCodexAppServerEnvironment(config),
        clientName: "feishu_codex_bridge_notifications",
        clientTitle: "Feishu Codex Bridge Notifications",
      }),
      logger,
      statePath: join(dirname(dbPath), "codex-local-notifications.json"),
    })
    : null;
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        await localNotifications?.stop();
      } catch (error) {
        logger.warn("failed to stop local Codex notifications", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await dashboardDispatcher?.shutdown();
      } finally {
        try {
          await dashboard?.stop();
        } finally {
          try {
            await runtime.stop();
          } finally {
            db.close();
          }
        }
      }
    })();
    return stopPromise;
  };
  const onSignal = (): void => {
    void stop().catch((error) => logger.error("direct runtime graceful shutdown failed", {
      error: error instanceof Error ? error.message : String(error),
    }));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (dashboard) logger.info("dashboard listening", { url: await dashboard.start() });
    await runtime.start();
    await startLocalNotifications(localNotifications, config.localNotifications.intervalSeconds, logger);
    if (args.once) {
      await runtime.runOnce();
      await localNotifications?.pollOnce();
      return;
    }
    await runtime.waitUntilStopped();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await stop();
  }
}

async function runAampMode(
  config: ReturnType<typeof loadConfig>,
  projectRoot: string,
  args: MainArguments,
  logger: Logger,
): Promise<void> {
  const dbPath = resolve(args.dbPath);
  const db = new StateDatabase(dbPath);
  initializeProjectRegistry(db, config.projects);
  const projectRegistryPath = join(resolveBridgeDataRoot(import.meta.url), "runtime", "aamp", "project-registry.json");
  writeProjectRegistrySnapshot(db, projectRegistryPath);
  logger.info("bridge state database", { path: dbPath, mode: "aamp" });
  const relay = new AampRelayClient(config.relay);
  if (config.relay.enabled && config.relay.statusUrl) {
    const report = await reconcileRunningAampTasks(db, relay, logger);
    logger.info("AAMP startup compensation scan completed", { ...report });
  } else if (config.relay.enabled) {
    logger.warn("AAMP Relay statusUrl is not configured; startup compensation scan skipped", {
      aampHost: config.relay.aampHost,
    });
  }

  const runtime = new AampTaskAgentRuntime(config, {
    projectRoot,
    configPath: args.configPath,
    sqlitePath: dbPath,
    projectRegistryPath,
    attachmentsDir: join(resolveBridgeDataRoot(import.meta.url), "runtime", "aamp", "attachments"),
    logger,
  });
  const localNotifications = config.localNotifications.enabled
    && config.localNotifications.mode === "poll"
    ? new LocalCodexNotificationWatcher({
      createClient: () => new CodexAppServerClient({
        executable: config.codex.cliPath,
        cwd: projectRoot,
        env: buildCodexAppServerEnvironment(config),
        clientName: "feishu_codex_bridge_notifications",
        clientTitle: "Feishu Codex Bridge Notifications",
      }),
      logger,
      statePath: join(dirname(dbPath), "codex-local-notifications.json"),
    })
    : null;
  const auth = config.web.enabled
    ? new WebPairingAuth({ db })
    : null;
  const dashboardDispatcher = auth
    ? createDashboardTaskDispatcher(config, args, db, logger)
    : null;
  const tmuxDashboardApi = config.web.enabled ? new TmuxDashboardApi({
    db,
    logger,
    ...(dashboardDispatcher
      ? { createTaskFromSession: (input, source) => dashboardDispatcher.submitWebTask(input, source) }
      : {}),
  }) : null;
  const dashboard = config.web.enabled
    ? new DashboardServer({
        db,
        databasePath: dbPath,
        ...dashboardBackupOptions(dbPath, join(dirname(dbPath), "task-attachments")),
        executionMode: config.execution.mode,
        codexCliPath: config.codex.cliPath,
        auth: auth!,
        tmuxDashboard: tmuxDashboardApi!,
        codexHistory: createCodexHistoryService(config, projectRoot, logger, db),
        linkToolProxy: config.codex.env,
        host: resolveDashboardListenHost(config.web.host),
        port: config.web.port,
        modes: Object.keys(config.modes),
        projectRegistrySnapshotPath: projectRegistryPath,
        taskAttachmentsDirectory: join(dirname(dbPath), "task-attachments"),
        ...(dashboardDispatcher ? { actions: dashboardTaskActions(dashboardDispatcher) } : {}),
        logger,
      })
    : null;
  let runtimeStarted = false;
  let stopping = false;
  let resolveStopped: (() => void) | undefined;
  const stopped = new Promise<void>((resolvePromise) => {
    resolveStopped = resolvePromise;
  });
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    try {
      await localNotifications?.stop();
      if (runtimeStarted && config.aamp.stopOnShutdown) {
        await runtime.stop();
      } else {
        if (runtimeStarted) {
          logger.info("leaving the official AAMP background service running", {
            reason: "aamp.stopOnShutdown=false",
          });
        }
      }
    } catch (error) {
      logger.warn("failed to stop the official AAMP background service", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await dashboardDispatcher?.shutdown().catch((error) => {
        logger.warn("failed to stop dashboard task dispatcher", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      await dashboard?.stop().catch((error) => {
        logger.warn("failed to stop AAMP dashboard", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      db.close();
      resolveStopped?.();
    }
  };
  const onSignal = (): void => {
    void stop();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (dashboard) {
      const dashboardUrl = await dashboard.start();
      logger.info("dashboard listening", { url: dashboardUrl, mode: "aamp" });
    }
    await runtime.start();
    runtimeStarted = true;
    await startLocalNotifications(localNotifications, config.localNotifications.intervalSeconds, logger);
    logger.info("official AAMP runtime started", {
      profile: config.lark.profile,
      relay: config.relay.aampHost ?? "official-default",
      note: "AAMP owns Feishu WSS/IM/card events; SQLite persistence and the local dashboard are owned by this bridge.",
    });
    if (args.once) {
      await localNotifications?.pollOnce();
      return;
    }
    await stopped;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await stop();
  }
}

async function startLocalNotifications(
  watcher: LocalCodexNotificationWatcher | null,
  intervalSeconds: number,
  logger: Logger,
): Promise<void> {
  if (!watcher) return;
  try {
    await watcher.start(intervalSeconds);
    logger.info("local Codex system notifications enabled", { intervalSeconds });
  } catch (error) {
    logger.warn("local Codex system notifications disabled after startup failure", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function createLogger(): Logger {
  const write = (level: string, message: string, details?: Record<string, unknown>): void => {
    const record = {
      time: new Date().toISOString(),
      level,
      message,
      ...(details ? { details } : {}),
    };
    console.log(JSON.stringify(record));
  };
  return {
    info: (message, details) => write("info", message, details),
    warn: (message, details) => write("warn", message, details),
    error: (message, details) => write("error", message, details),
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: bun dist/main.js [--config path] [--db path] [--once] [--mode execution-mode]",
      "  --config  bridge config JSON (default: ./config.json)",
      "  --db      SQLite path (default: ./runtime/bridge.db)",
      "  --web-only start only local Web APIs and dashboards (no Feishu/AAMP runtime)",
      "  --web-port override the Web API port for this process",
      "  --once    start the selected runtime once and exit",
      "  --mode    override execution.mode for this process (alias: --execution-mode)",
      "  execution.mode: aamp-relay | feishu-sqlite-codex | feishu-sqlite-acp (alias) | legacy-polling",
    ].join("\n"),
  );
}

if (!isSingleBinaryRuntime() && pathToFileURL(resolve(process.argv[1] ?? "")).href === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  });
}
