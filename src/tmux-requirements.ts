import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { StateDatabase } from "./db.js";
import type { RequirementAttachment, RequirementObservation, RequirementSendResult, RequirementTarget, RequirementTmux } from "./requirements-pool.js";
import * as tmux from "./tmux-dashboard.js";

type Operations = Pick<typeof tmux, "findSession"> & Partial<Pick<typeof tmux,
  "getActivePaneId" | "pasteTextToPane" | "sendEnterToPane">>;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/** Conservative recognition of the verified Codex CLI prompt. All other screens remain unknown. */
export function classifyCodexPane(view: tmux.TmuxPaneView): RequirementObservation {
  const rows = view.screen.split("\n");
  const visible = rows.slice(0, view.height).map((row) => row.replace(ANSI, ""));
  const tail = visible.slice(Math.max(0, view.height - 12)).join("\n");
  if (/esc\s+to\s+interrupt/i.test(tail)) return { state: "busy", reason: "Codex 正在执行或等待交互，等待空闲。" };
  if (view.width < 40 || view.height < 8 || view.cursorX !== 2 || view.cursorY < view.height - 8 || view.cursorY >= view.height) {
    return { state: "unknown", reason: "无法确认 Codex 输入框空闲，请检查 Session。" };
  }
  const raw = rows[view.cursorY] ?? "";
  const line = visible[view.cursorY] ?? "";
  // The placeholder is dimmed by the CLI. A real draft, even one identical to
  // the placeholder, is not dimmed and must not be overwritten or submitted.
  if (/^›\s+Ask Codex to do anything\s*$/.test(line)
    && /\u001b\[2mAsk Codex to do anything/.test(raw)) return { state: "idle" };
  return { state: "unknown", reason: "输入框有草稿，或当前 Codex 画面无法识别。" };
}

class TargetChanged extends Error {}
class NotReady extends Error {}

export function createRequirementTmux(options: { db: StateDatabase; operations: Operations; attachmentDirectories?: string[] }): RequirementTmux {
  const { db, operations } = options;
  const activePaneId = operations.getActivePaneId ?? tmux.getActivePaneId;
  const paste = operations.pasteTextToPane ?? tmux.pasteTextToPane;
  const enter = operations.sendEnterToPane ?? tmux.sendEnterToPane;

  async function current(target: RequirementTarget): Promise<tmux.TmuxSession> {
    const session = await operations.findSession(target.sessionId);
    if (!session || session.createdAt !== target.sessionCreatedAt || session.windows < 1) throw new TargetChanged("Session 已结束或重建，请重新选择。");
    const paneId = await activePaneId(target.sessionId, session);
    if (paneId !== target.paneId) throw new TargetChanged("目标 pane 已变化，请重新选择。");
    return session;
  }

  async function inspect(target: RequirementTarget): Promise<RequirementObservation> {
    try {
      await current(target);
      return { state: "idle" };
    } catch (error) {
      if (error instanceof TargetChanged) return { state: "invalid", reason: error.message };
      return { state: "unknown", reason: "无法读取目标 Session，请检查后重试。" };
    }
  }

  async function validateAttachments(attachments: RequirementAttachment[]): Promise<void> {
    const directories = await Promise.all((options.attachmentDirectories ?? []).map(async (directory) => ({
      original: directory, real: await realpath(directory).catch(() => ""),
    })));
    for (const item of attachments) {
      const name = basename(item.path);
      if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.[a-z0-9]{1,12}$/i.test(name)) throw new Error("需求附件路径无效。");
      const directory = directories.find((entry) => item.path === join(entry.original, name));
      const info = await lstat(item.path).catch(() => null);
      const actual = await realpath(item.path).catch(() => "");
      if (!directory?.real || !info?.isFile() || info.isSymbolicLink() || actual !== join(directory.real, name)) {
        throw new Error("需求附件不存在或已失效。");
      }
    }
  }

  return {
    validateAttachments,
    async bind(sessionId, createdAt) {
      const session = await operations.findSession(sessionId);
      if (!session || session.createdAt !== createdAt || session.windows < 1) throw new Error("Session 已结束或重建，请刷新后重新选择。");
      const paneId = await activePaneId(sessionId, session);
      return { sessionId, sessionCreatedAt: session.createdAt, sessionName: session.name, paneId,
        cwd: session.cwd };
    },
    inspect,
    async send(target, text, attemptId, isCurrent): Promise<RequirementSendResult> {
      let actionId: string | undefined;
      let pasteAttempted = false;
      try {
        const observation = await inspect(target);
        if (observation.state === "invalid") return { state: "invalid", reason: observation.reason };
        if (observation.state !== "idle" || !isCurrent()) return { state: "not_sent", reason: observation.reason ?? "调度状态已变化。" };
        const session = await current(target);
        const prompt = /(?:^|\s)\$[^\s$]+$/u.test(text) ? `${text} ` : text;
        if (Buffer.byteLength(prompt, "utf8") > 32 * 1024) return { state: "invalid", reason: "需求内容超过终端提交上限。" };
        const sessionRecord = db.observeTmuxSession(session);
        const action = db.beginTmuxComposerAction({ sessionRecordId: sessionRecord.record_id, deviceId: null,
          idempotencyKey: `requirement:${attemptId}`, content: prompt,
          submissionFingerprint: createHash("sha256").update(prompt).digest("hex") });
        if (action.kind !== "new") return { state: "unconfirmed", reason: "提交记录已存在，请先核对 Session。" };
        actionId = action.actionId;
        await paste(target.paneId, prompt, async () => {
          if (!isCurrent()) throw new NotReady("调度状态已变化。");
          const latest = await inspect(target);
          if (latest.state === "invalid") throw new TargetChanged(latest.reason);
          if (latest.state !== "idle") throw new NotReady(latest.reason ?? "无法读取目标 Session。");
          if (!isCurrent()) throw new NotReady("调度状态已变化。");
          pasteAttempted = true;
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 180));
        await enter(target.paneId, async () => {
          if (!isCurrent()) throw new NotReady("调度状态已变化。");
          await current(target);
          if (!isCurrent()) throw new NotReady("调度状态已变化。");
        });
        db.finishTmuxSessionAction(actionId, "sent");
        return { state: "sent" };
      } catch (error) {
        const reason = error instanceof Error ? error.message : "提交失败。";
        if (actionId) db.finishTmuxSessionAction(actionId, pasteAttempted ? "unconfirmed" : "failed", reason);
        if (pasteAttempted) return { state: "unconfirmed", reason: `可能已写入终端：${reason} 请先检查 Session。` };
        if (error instanceof TargetChanged) return { state: "invalid", reason };
        return { state: "not_sent", reason };
      }
    },
  };
}
