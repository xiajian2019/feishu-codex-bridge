import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { commandLabel, PaneReadError, withoutAttachmentPaths } from "./tmux-conversation.js";
import { captureLivePane, pasteTextToPane, readSessionPane, sendEnterToPane, sendSessionKey } from "./tmux-dashboard.js";
import { liveCodexProcess } from "./tmux-pane-evidence.js";
import type { SessionActivity, SessionChatAction, SessionChatTurn, SessionLiveFrame, SessionLiveState } from "./session-chat-types.js";

export const localLiveSession = { readSessionPane, captureLivePane, liveCodexProcess, sendSessionKey, pasteTextToPane, sendEnterToPane };
export type LiveSessionSource = typeof localLiveSession;
type Screen = Awaited<ReturnType<typeof captureLivePane>>;
export interface LiveRequest {
  source: LiveSessionSource;
  id: string;
  createdAt: number;
  signal: AbortSignal;
  authorized: () => boolean;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}
function clean(line: string) {
  return stripVTControlCharacters(line).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trimEnd();
}
const separator = /^─{4,}$/;
const workTime = /^(?:─+ |■ )?(?:Worked for|Working for|Conversation interrupted|已工作|已中断)/i;
const spinner = /^(?:[•◦⠁-⣿]\s+)?(?:Working|Thinking|Starting|Running|Waiting|Reconnecting|Planning|Executing|Generating).*(?:esc to interrupt|\d+s\)|…$)/i;

// A long-running CLI replaces "Working" with a description of the
// current task. Its elapsed-time suffix and interrupt hint stay the same.
const timedProgress = /^[•◦⠁-⣿]\s+.*\(\d+(?:[hms]\s*)?(?:\s*\d+[hms]){0,2}\s*•\s*esc to interrupt\)$/i;

// In the TUI the verb can occupy a whole line, followed by a tree of
// indented arguments and results. Match only tool headers, not mentions
// inside user messages or ordinary paragraphs.
const transcriptHint = /^(?:…|\.\.\.)?\s*\+\d+ lines? \([^)]*to view transcript\)$/i;
function toolFragment(text: string): boolean {
  return /^(?:[└│]|#{1,6}\s+(?:Result|Ran Playwright code)\s*$|(?:Called|Ran|View(?:ed)?\s*Image)\s*└)/i.test(text)
    || transcriptHint.test(text);
}

function paneActivity(text: string, before: number): SessionActivity | undefined {
  const kind = [
    [/^(?:Searching the web|Searched the web)/i, "搜索网页"],
    [/^View(?:ed|ing)?[ _]?Image(?=$|[\s(:：])/i, "查看图片"],
    [/^(?:Ran|Running|执行了|正在执行)(?:\s|$)/i, "执行命令"],
    [/^(?:Explored|Read|Searched|Listed|已读取|已搜索)\b/i, "查看项目"],
    [/^(?:Edited|Added|Deleted|Updated|Created|修改了)\s/i, "变更文件"],
    [/^(?:Called|Calling|Used|调用了)(?:\s|$)/i, "调用工具"],
  ] as const;
  const label = kind.find(([pattern]) => pattern.test(text))?.[1];
  if (!label) return undefined;
  // The terminal tab is the place to inspect raw output. Do not mirror command
  // arguments, environment variables or tool responses into the transcript.
  const detail = label === "执行命令" ? commandLabel(text.replace(/^\S+\s+/, "")) : undefined;
  return { before, label, detail, state: /^(Running|Calling|正在执行|Searching)/i.test(text) ? "running" : "done" };
}

/** Read the rendered TUI, including in-flight answers that haven't reached
 * thread/turns/list. Only the region above the input belongs to the transcript. */
export function paneTurns(lines: string[], styled: string[] = []): SessionChatTurn[] {
  const turns: SessionChatTurn[] = [];
  let turn: SessionChatTurn | undefined;
  let role: "user" | "assistant" | undefined;
  let pending: string[] = [];
  const flush = () => {
    if (turn && role) {
      let text = pending.join("\n").trim();
      if (role === "user") {
        const plain = withoutAttachmentPaths(text);
        if (plain !== text) text = (plain.trimEnd() + "\n（含附件）").trim();
      }
      if (text) turn.messages.push({ role, text });
    }
    role = undefined;
    pending = [];
  };
  const start = (key: string) => {
    turn = { id: "pane-" + turns.length + "-" + digest(key).slice(0, 10), messages: [] };
    turns.push(turn);
    return turn;
  };
  let pinned = false;
  for (const [index, line] of lines.entries()) {
    // In the alternate screen Codex pins the prompt at row zero while
    // scrolling the answer independently. The background resets at its edge.
    if (role === "user" && styled[index]?.includes("\x1b[49m")) {
      flush();
      pinned = index === 1;
    }
    if (pinned && line) {
      if (turn && line.startsWith("  ") && !workTime.test(line.trim()) && !toolFragment(line.trimStart())) {
        role = "assistant";
        turn.partialAnswer = true;
      }
      pinned = false;
    }
    if (/^\s*>_ OpenAI Codex\b/.test(line)) {
      flush();
      turns.length = 0;
      turn = undefined;
    } else if (/^›\s+/.test(line)) {
      flush();
      start(line);
      role = "user";
      pending.push(line.slice(1).trimStart());
    } else if (/^\s*└ Tip:/.test(line) || (role !== "user" && transcriptHint.test(line.trimStart()))) {
      flush();
    } else if (workTime.test(line.trim()) || timedProgress.test(line) || spinner.test(line)) {
      flush();
      if (turn && /interrupted|已中断/i.test(line)) turn.status = "interrupted";
    } else if (/^•\s+/.test(line)) {
      flush();
      const text = line.slice(1).trimStart();
      const current = turn ?? start("partial");
      const action = paneActivity(text, current.messages.length);
      if (action) {
        if (styled[index]?.includes("\x1b[38;5;1m")) action.state = "failed";
        (current.activities ??= []).push(action);
      }
      else {
        role = "assistant";
        pending.push(text);
      }
    } else if (role && (!line || line.startsWith("  "))) {
      pending.push(role === "assistant" ? line.slice(2).replace(/^• /, "- ") : line.slice(2));
    } else if (line.trim()) flush();
  }
  flush();
  return turns.filter(row => row.messages.length || row.activities?.length);
}

interface Surface {
  state: SessionLiveState;
  prompt?: string;
  draft?: string;
  transcript: string[];
}

export function classifyLiveScreen(view: Screen, lines = view.lines.map(clean)): Surface {
  const unknown: Surface = { state: "unknown", transcript: [] };
  if (view.inMode) return unknown;
  const start = Math.max(0, lines.length - view.height);
  const cursor = start + view.cursorY;
  let end = lines.length - 1;
  while (end > start && !lines[end]) end--;
  // Only recognize an actual, currently selected Codex option and footer.
  // An old approval or the words "esc to interrupt" in a reply are not keys.
  const footer = lines.slice(Math.max(start, end - 1), end + 1).join(" ");
  if (/enter\s+to\s+(?:confirm|submit|select)/i.test(footer) && /esc\s+to\s+(?:cancel|go back|interrupt|dismiss)/i.test(footer)) {
    const visible = lines.slice(start, end + 1);
    let at = visible.length - 1;
    while (at >= 0 && !/^\s*(?:Would you like to |Do you want to |Allow |Question \d+|[1-9]\d* of \d+|是否允许)/i.test(visible[at])) at--;
    if (at >= 0 && visible.slice(at).some(row => /^\s*›\s*\d+[.)]\s/.test(row))) {
      return { state: /Question \d+|^\s*\d+ of \d+/i.test(visible[at]) ? "question" : "approval",
        prompt: visible.slice(at).join("\n").trimEnd(), transcript: lines.slice(0, start + at) };
    }
  }
  let lower = end;
  while (lower > start && !separator.test(lines[lower])) lower--;
  let upper = lower - 1;
  while (upper > start && !separator.test(lines[upper])) upper--;
  if (upper < start || !separator.test(lines[upper]) || lower - upper < 2 || !/^›(?:\s|$)/.test(lines[upper + 1])) return unknown;
  const transcript = lines.slice(0, upper);
  const running = /esc\s+to\s+interrupt/i.test(lines.slice(lower + 1, end + 1).join(" "))
    || lines.slice(Math.max(start, upper - 2), upper).some(row => timedProgress.test(row) || (spinner.test(row) && /esc to interrupt/i.test(row)));
  if (running) return { state: "running", transcript };
  if (cursor <= upper || cursor >= lower) return { ...unknown, transcript };
  const raw = view.lines[upper + 1];
  // An empty CLI prompt uses dim placeholder text. Never treat ordinary
  // text, including a draft that says "Ask Codex to do anything", as empty.
  if (view.cursorX === 2 && cursor === upper + 1 && lower === upper + 2
      && (/^›\s*$/.test(lines[cursor]) || /›(?:\x1b\[[0-9;]*m)*\s+\x1b\[2m[^\x1b]/.test(raw))) {
    return { state: "ready", transcript };
  }
  return { state: "draft", transcript,
    draft: lines.slice(upper + 1, lower).map(row => row.slice(2)).join("\n") };
}

export function pastedPromptMatches(draft: string | undefined, text: string): boolean {
  if (!draft) return false;
  const marker = /^\[Pasted Content (\d+) chars?\]$/i.exec(draft.trim());
  if (marker) return Number(marker[1]) === Array.from(text).length;
  // The TUI hard-wraps long lines at its own column width.
  const expected = text.trimEnd();
  let offset = 0;
  for (const [i, row] of draft.trimEnd().split("\n").entries()) {
    if (i > 0 && expected[offset] === "\n") offset++;
    else if (i > 0 && expected[offset] === " " && !row.startsWith(" ")) offset++;
    if (!expected.startsWith(row, offset)) return false;
    offset += row.length;
  }
  return offset === expected.length;
}

export function ensureLiveAuthorization(request: LiveRequest) {
  if (request.signal.aborted || !request.authorized()) throw new PaneReadError(401, "连接或设备授权已失效。");
}

export async function readLiveSession(request: LiveRequest, terminal = false, statusOnly = false) {
  const { id, createdAt, source, signal } = request;
  ensureLiveAuthorization(request);
  const pane = await source.readSessionPane(id).catch(() => null);
  if (!pane || pane.sessionId !== id || pane.createdAt !== createdAt) throw new PaneReadError(409, "Session 已切换，请重新打开。");
  const [process, screen] = await Promise.all([
    source.liveCodexProcess(pane, signal),
    source.captureLivePane(id, pane.paneId, signal),
  ]);
  ensureLiveAuthorization(request);
  if (screen.createdAt !== createdAt || screen.panePid !== pane.panePid || screen.command !== pane.command) {
    throw new PaneReadError(409, "窗格或前台程序已切换，请重新查看。");
  }
  const target = digest([id, createdAt, pane.paneId, pane.panePid, pane.tty, pane.cwd, pane.command, process?.pid, process?.startedAt]);
  const lines = screen.lines.map(clean);
  const surface: Surface = process ? classifyLiveScreen(screen, lines) : { state: "unavailable", transcript: [] };
  const turns = paneTurns(surface.transcript, screen.lines);
  const { state, prompt } = surface;
  // Freeze the decision to this specific question or user turn. A streaming
  // reply can grow without invalidating the stop button for the same turn.
  const controlId = digest([target, state, prompt, turns.flatMap(turn => turn.messages.filter(message => message.role === "user"))]);
  const content = terminal ? { terminal: lines.slice(-240).join("\n").trimEnd() } : { turns: statusOnly ? [] : turns };
  const frame: SessionLiveFrame = { target, controlId, state, paneId: pane.paneId, prompt,
    revision: digest([controlId, content]), capturedAt: Date.now(), ...content };
  return { frame, draft: surface.draft };
}

export async function verifyLiveAction(request: LiveRequest, target: string, controlId: string, action: SessionChatAction) {
  const { frame } = await readLiveSession(request);
  if (frame.target !== target || frame.controlId !== controlId) {
    throw new PaneReadError(409, "会话、前台进程或交互状态已变化，请核对后再操作。");
  }
  const allowed = action === "send" ? frame.state === "ready"
    : action === "interrupt" ? frame.state === "running"
    : frame.state === "approval" || frame.state === "question";
  if (!allowed) throw new PaneReadError(409, "当前窗格不接受此操作，请先检查终端。");
  return frame;
}
