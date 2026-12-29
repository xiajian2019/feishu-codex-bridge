import { createHash } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import { CODEX_THREAD_SOURCE_KINDS, type CodexThread } from "./codex-app-server.js";
import type { CodexHistoryService } from "./codex-history.js";
import type { SessionActivity, SessionChatMessage, SessionChatResponse, SessionChatThread, SessionChatTurn, SessionTerminalPreview } from "./session-chat-types.js";
import { captureSessionPane, readSessionPane } from "./tmux-dashboard.js";
import { foregroundWriter, type ForegroundWriter, type SessionPane } from "./tmux-pane-evidence.js";

export type SessionHistoryReader = Pick<CodexHistoryService, "listHomes" | "openSessionReader">;
export const localPaneReader = { readSessionPane, captureSessionPane, foregroundWriter };
export type PaneReader = typeof localPaneReader;

export class PaneReadError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function changed(): never {
  throw new PaneReadError(409, "会话、活动窗格或对话已切换，请重新查看。");
}

function contextKey(pane: SessionPane, writer?: ForegroundWriter | null, selectedHome?: string | null): string {
  return createHash("sha256").update(JSON.stringify([
    pane.sessionId, pane.createdAt, pane.paneId, pane.panePid, pane.tty, pane.command, pane.cwd,
    writer?.pid, writer?.startedAt, writer?.homeId, writer?.paths, selectedHome,
  ])).digest("base64url");
}

function rootCli(thread: CodexThread, pane: SessionPane): boolean {
  return thread.source === "cli" && !thread.parentThreadId && !thread.ephemeral
    && typeof thread.id === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(thread.id)
    && typeof thread.cwd === "string" && isAbsolute(thread.cwd) && resolve(thread.cwd) === resolve(pane.cwd);
}

/** Every writer must be accounted for. Multiple roots or unknown writers
 * require human selection even if one thread is newer than all others. */
export function matchForegroundThread(pane: SessionPane, paths: string[], threads: CodexThread[]): CodexThread | null {
  const matched: CodexThread[] = [];
  for (const path of paths) {
    const candidates = threads.filter(thread => thread.path === path);
    if (candidates.length !== 1) return null;
    matched.push(candidates[0]!);
  }
  const roots = matched.filter(row => rootCli(row, pane));
  if (roots.length !== 1) return null;
  const [root] = roots;
  const byId = new Map(matched.map(row => [row.id, row]));
  if (byId.size !== matched.length) return null;
  for (let child of matched) {
    const visited = new Set<string>();
    while (child !== root) {
      if (!child.parentThreadId || visited.has(child.id)
          || typeof child.source !== "object" || !child.source || !("subAgent" in child.source)) return null;
      visited.add(child.id);
      const parent = byId.get(child.parentThreadId);
      if (!parent) return null;
      child = parent;
    }
  }
  return root!;
}

export function withoutAttachmentPaths(text: string): string {
  return text.split(/(?:请打开并查看我附上的图片|请读取我附上的文件)，再结合上面的文字处理：|<(?:image|file) name=/, 1)[0]!;
}

function describe(thread: CodexThread): SessionChatThread {
  const title = [thread.name, thread.preview].find(value => typeof value === "string" && value.trim());
  return { id: thread.id, title: withoutAttachmentPaths(title ?? "").trim().replace(/\s+/g, " ").slice(0, 96) || "未命名对话",
    ...(typeof thread.updatedAt === "number" ? { updatedAt: thread.updatedAt } : {}) };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function assistantMessage(type: string): boolean {
  return ["agentMessage", "agent_message", "assistantMessage", "assistant_message"].includes(type);
}

function messageText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text;
  const parts = Array.isArray(item.content) ? item.content.map(record) : [];
  return parts.flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
}

/** Keep familiar command names without leaking command arguments or values. */
export function commandLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const [program, subcommand] = value.trim().split(/\s+/, 2);
  const name = basename(program);
  if (!/^(?:git|bun|npm|pnpm|yarn|go|cargo|rg|grep|ls|cat|find|sed|head|tail|python3?|node|ruby|make|swift|xcodebuild|tsc|pwd)$/.test(name)) return;
  if (subcommand && /^(?:git|bun|npm|pnpm|yarn|go|cargo)$/.test(name)
      && /^(?:test|build|check|lint|status|diff|log|show|branch|ls-files|run|install|fetch|add|commit)$/.test(subcommand)) {
    return name + " " + subcommand;
  }
  return name;
}

// Only public activity summaries. Never send tool arguments, command lines,
// outputs, the patch body, reasoning or absolute host paths to the chat view.
function activity(item: Record<string, unknown>, before: number): SessionActivity | undefined {
  const state = ["failed", "declined", "errored"].includes(String(item.status)) ? "failed"
    : item.status === "inProgress" ? "running" : "done";
  const label = (value: unknown) => typeof value === "string"
    ? basename(value).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 96) : "";
  if (item.type === "commandExecution") {
    const actions = Array.isArray(item.commandActions) ? item.commandActions.map(record) : [];
    const files = actions.filter(a => a.type === "read").map(a => label(a.name ?? a.path)).filter(Boolean);
    if (files.length) return { before, label: "读取文件", detail: files.slice(0, 6).join("、"), state };
    const detail = [commandLabel(item.command), Number.isSafeInteger(item.exitCode) ? "退出码 " + item.exitCode : "",
      Number.isSafeInteger(item.durationMs) ? item.durationMs + " ms" : ""].filter(Boolean).join(" · ");
    return { before, label: actions.some(a => a.type === "search") ? "搜索项目" : "执行命令", detail, state };
  }
  if (item.type === "fileChange") {
    const files = Array.isArray(item.changes) ? item.changes.map(c => label(record(c).path)).filter(Boolean) : [];
    return { before, label: "变更文件", detail: files.slice(0, 6).join("、"), state };
  }
  if (item.type === "webSearch") return { before, label: "搜索网页", state };
  if (["mcpToolCall", "dynamicToolCall", "collabAgentToolCall"].includes(String(item.type))) {
    return { before, label: "调用工具", detail: label(item.tool), state };
  }
  return undefined;
}

export function displayTurns(turns: unknown[], includeActivity = false): SessionChatTurn[] {
  return turns.flatMap(value => {
    const turn = record(value);
    if (typeof turn.id !== "string" || !Array.isArray(turn.items)) return [];
    const messages: SessionChatMessage[] = [];
    const activities: SessionActivity[] = [];
    // Older Codex versions may omit phase, and an unfinished or interrupted
    // turn may have only commentary. Do not silently drop its only answer.
    const hasAnswer = turn.items.some(raw => {
      const item = record(raw);
      return assistantMessage(String(item.type)) && item.phase !== "commentary" && !!messageText(item).trim();
    });
    for (const raw of turn.items) {
      const item = record(raw);
      const type = String(item.type);
      if (includeActivity) {
        const action = activity(item, messages.length);
        if (action) activities.push(action);
      }
      const user = type === "userMessage" || type === "user_message";
      if (!user && !assistantMessage(type)) continue;
      if (!user && !includeActivity && item.phase === "commentary" && hasAnswer) continue;
      const parts = Array.isArray(item.content) ? item.content.map(record) : [];
      let text = messageText(item);
      if (user) {
        const withoutFiles = withoutAttachmentPaths(text);
        const attached = withoutFiles !== text || parts.some(part => ["image", "localImage", "file"].includes(String(part.type)));
        text = [withoutFiles.trimEnd(), attached ? "（含附件）" : ""].filter(Boolean).join("\n");
      }
      if (text.trim()) messages.push({ role: user ? "user" : "assistant", text });
    }
    if (!messages.length && !activities.length && !["failed", "interrupted"].includes(String(turn.status))) return [];
    return [{ id: turn.id, messages, ...(activities.length ? { activities } : {}), status: typeof turn.status === "string" ? turn.status : undefined }];
  });
}

interface PaneRequest {
  id: string;
  createdAt: number;
  source: PaneReader;
  signal: AbortSignal;
  authorized: () => boolean;
}

function check(request: PaneRequest): void {
  if (request.signal.aborted || !request.authorized()) throw new PaneReadError(401, "设备授权已失效，请重新连接。");
}

async function currentPane(request: PaneRequest): Promise<SessionPane> {
  check(request);
  const pane = await request.source.readSessionPane(request.id).catch(() => null);
  check(request);
  if (!pane || pane.sessionId !== request.id || pane.createdAt !== request.createdAt) changed();
  return pane;
}

/** Recheck the evidence behind a previously matched foreground conversation. */
export async function verifySessionBinding(request: PaneRequest, history: SessionHistoryReader, expected: string): Promise<void> {
  if (!/^[\w-]{43}$/.test(expected)) throw new PaneReadError(400, "对话绑定参数无效。");
  const pane = await currentPane(request);
  const homes = history.listHomes().filter(home => home.available);
  const writer = await request.source.foregroundWriter(pane, homes, request.signal);
  check(request);
  if (!writer || contextKey(pane, writer, null) !== expected) changed();
  if (contextKey(await currentPane(request), writer, null) !== expected) changed();
}

export async function readTerminalPreview(request: PaneRequest): Promise<SessionTerminalPreview> {
  const pane = await currentPane(request);
  const text = await request.source.captureSessionPane(pane.paneId);
  if (contextKey(await currentPane(request)) !== contextKey(pane)) changed();
  const lines = text.replace(/\r?\n+$/, "").split("\n");
  return { paneId: pane.paneId, text: lines.slice(-240).join("\n"), truncated: lines.length > 240, capturedAt: Date.now() };
}

export async function readSessionChat(
  request: PaneRequest, history: SessionHistoryReader, query: URLSearchParams,
): Promise<SessionChatResponse> {
  const pane = await currentPane(request);
  const homes = history.listHomes().filter(home => home.available);
  const selectedHome = query.get("home");
  const manual = selectedHome !== null;
  const threadId = query.get("thread");
  const cursor = query.get("cursor");
  const listCursor = query.get("listCursor");
  const expected = query.get("context");
  if ((threadId && (!manual || !/^[a-zA-Z0-9_-]{1,160}$/.test(threadId)))
      || ((threadId || cursor || listCursor) && !expected)
      || (listCursor && (!manual || !!threadId || !!cursor)) || (manual && cursor && !threadId)
      || (cursor && cursor.length > 4096) || (listCursor && listCursor.length > 4096)) {
    throw new PaneReadError(400, "对话参数无效，请重新选择。");
  }
  const writer = manual ? null : await request.source.foregroundWriter(pane, homes, request.signal);
  check(request);
  const contextId = contextKey(pane, writer, selectedHome);
  if (expected && expected !== contextId) changed();
  const base = { paneId: pane.paneId, contextId, checkedAt: Date.now(), homes: homes.map(({ id, label }) => ({ id, label })) };
  const home = homes.find(item => item.id === (selectedHome ?? writer?.homeId));
  if (!home) {
    if (manual) throw new PaneReadError(400, "请选择可用的历史账号。");
    return { ...base, kind: "unmatched", reason: !homes.length ? "当前主机没有可用的 Codex 账号。"
      : "未能自动匹配已保存的对话。" };
  }
  const client = history.openSessionReader(home.id);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= client.close().catch(() => undefined);
  request.signal.addEventListener("abort", close, { once: true });
  try {
    if (!client.readThread || !client.listThreadTurns) {
      throw new PaneReadError(503, "当前 Codex 版本不支持只读分页，请使用原终端。");
    }
    let chosen: CodexThread | undefined;
    if (!manual || !threadId) {
      const list = await client.listThreads({
        modelProviders: [], sortKey: "updated_at", sortDirection: "desc", archived: false, useStateDbOnly: true,
        sourceKinds: manual ? ["cli"] : [...CODEX_THREAD_SOURCE_KINDS],
        ...(manual || writer?.paths.length === 1 ? { cwd: pane.cwd } : {}), limit: manual ? 30 : 100,
        ...(listCursor ? { cursor: listCursor } : {}),
      });
      check(request);
      if (manual) {
        if (listCursor && list.nextCursor === listCursor) throw new PaneReadError(503, "历史列表分页异常，请重新查找。");
        await close();
        if (contextKey(await currentPane(request), null, selectedHome) !== contextId) changed();
        return { ...base, kind: "choices", homeId: home.id, choices: list.data.filter(item => rootCli(item, pane)).map(describe),
          hasMore: !!list.nextCursor, nextCursor: list.nextCursor };
      }
      chosen = writer ? matchForegroundThread(pane, writer.paths, list.data) ?? undefined : undefined;
      if (!chosen) {
        if (cursor) changed();
        return { ...base, kind: "unmatched", homeId: home.id, reason: writer && writer.paths.length > 1
          ? "当前进程打开了多条记录，无法确认正在使用哪一条。"
          : "没有找到与当前窗格匹配的已保存对话。" };
      }
    }
    const selectedId = manual ? threadId! : chosen!.id;
    if (cursor && query.get("forThread") !== selectedId) changed();
    // Manual choices may come from any list page. Validate the chosen thread
    // directly within this Home and directory instead of searching page one.
    const { thread } = await client.readThread(selectedId, false);
    check(request);
    if (!thread || thread.id !== selectedId || !rootCli(thread, pane) || (chosen && thread.path !== chosen.path)) changed();
    const details = query.get("activity") === "1";
    const page = await client.listThreadTurns(thread.id, {
      cursor, limit: 20, sortDirection: "desc", itemsView: details ? "full" : "summary",
    });
    check(request);
    await close();
    check(request);
    const afterWriter = writer ? await request.source.foregroundWriter(pane, homes, request.signal) : null;
    if (contextKey(await currentPane(request), afterWriter, selectedHome) !== contextId) changed();
    return {
      ...base, kind: "conversation", homeId: home.id, thread: describe(thread), source: manual ? "selected" : "foreground",
      turns: displayTurns([...page.data].reverse(), details), nextCursor: page.nextCursor,
    };
  } finally {
    request.signal.removeEventListener("abort", close);
    await close();
  }
}
