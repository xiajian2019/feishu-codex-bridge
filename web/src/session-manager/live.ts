import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionChatAction, SessionChatTurn, SessionLiveFrame } from "../../../src/session-chat-types.js";
import { getActionToken } from "../api.js";
import { readBridgeJson } from "../bridge-json.js";
import { startForegroundPolling } from "../foreground-polling.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT } from "../local-draft-scope.js";
import type { Session } from "./model.js";

export const stateLabels = {
  ready: "Codex 已连接", running: "Codex 执行中", draft: "终端有草稿", unavailable: "未检测到 Codex",
  unknown: "请检查终端", approval: "等待审批", question: "等待回答",
} as const;

function url(id: string) {
  return "/tmux-dashboard/api/sessions/" + encodeURIComponent(id) + "/live";
}

export function useLiveSession(session: Session, terminal: boolean, enabled: boolean) {
  const [frame, setFrame] = useState<SessionLiveFrame>();
  const [failure, setFailure] = useState("");
  const [legacy, setLegacy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [version, setVersion] = useState(0);
  const current = useRef<SessionLiveFrame | undefined>(undefined);
  const scope = getLocalDraftScope();
  const { id, createdAt } = session;
  const refresh = useCallback(() => setVersion(n => n + 1), []);
  const reconnect = useCallback(() => {
    current.current = undefined;
    setFrame(undefined);
    setLegacy(false);
    setBlocked(false);
    setFailure("");
    refresh();
  }, [refresh]);

  const fast = terminal || frame?.state === "running" || !!frame?.prompt;
  useEffect(() => {
    if (!enabled || legacy || blocked) return;
    const clear = () => {
      current.current = undefined;
      setFrame(undefined);
    };
    let stopped = false;
    const poll = startForegroundPolling(async signal => {
      if (stopped || scope !== getLocalDraftScope()) return false;
      const valid = () => !signal.aborted && !stopped && scope === getLocalDraftScope();
      const params = new URLSearchParams({ view: terminal ? "terminal" : "status" });
      const previous = current.current;
      if (previous) params.set("since", previous.revision);
      try {
        const response = await fetch(url(id) + "?" + params, {
          cache: "no-store", signal,
          headers: { Accept: "application/json", "X-Bridge-Session-Created-At": String(createdAt) },
        });
        if (!valid()) return false;
        if (response.status === 204 && previous) {
          setFailure("");
          return;
        }
        if (!response.ok) {
          if ([401, 403, 404, 409].includes(response.status)) {
            stopped = true;
            setBlocked(true);
            clear();
            if (response.status === 404) setLegacy(true);
            else setFailure(response.status === 409 ? "会话已变化，请重新查看。" : "设备授权失效，请重新连接。");
            return false;
          }
          throw new Error();
        }
        const next = await readBridgeJson<SessionLiveFrame>(response);
        if (!valid()) return false;
        if (!next.target || !next.revision || !next.controlId || !Object.hasOwn(stateLabels, next.state)
            || (terminal ? typeof next.terminal !== "string" : !Array.isArray(next.turns))) throw new Error();
        // A previously empty pane can acquire a foreground CLI. Never silently
        // follow a replacement pane or switch an already connected writer.
        const waitingForCli = previous?.state === "unavailable" && previous.paneId === next.paneId;
        if (previous && previous.target !== next.target && !waitingForCli) {
          stopped = true;
          setBlocked(true);
          clear();
          setFailure("活动窗格或前台进程已更换，请重新查看。");
          return false;
        }
        // Older backends may still return pane fragments for an unknown view.
        // They are not structured conversation history.
        if (!terminal) next.turns = [];
        setFailure("");
        current.current = next;
        setFrame(next);
      } catch {
        if (valid()) setFailure("实时连接暂时中断，正在重连…");
      }
    }, failure ? 3600 : fast ? 450 : 1800);
    const detach = () => { stopped = true; poll(); clear(); };
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, detach);
    return () => {
      stopped = true;
      poll();
      window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, detach);
    };
  }, [id, createdAt, scope, version, legacy, blocked, terminal, enabled, fast, failure]);
  const visible = frame && (typeof frame.terminal === "string") === terminal ? frame : undefined;
  return { frame: visible, failure, legacy, blocked, refresh, reconnect };
}

interface Message {
  text: string;
  attachments?: Array<{ uploadId: string; name: string; contentType: string }>;
  idempotencyKey: string;
  historyContext?: string;
}

export class DeliveryError extends Error {
  constructor(message: string, public readonly uncertain: boolean) { super(message); }
}

export async function actOnSession(
  session: Session, frame: SessionLiveFrame, action: SessionChatAction, signal: AbortSignal, message?: Message,
) {
  const scope = getLocalDraftScope();
  const token = await getActionToken(signal);
  if (signal.aborted || scope !== getLocalDraftScope()) throw new DeliveryError("会话已切换。", false);
  try {
    const response = await fetch(url(session.id), {
      method: "POST", cache: "no-store", signal,
      headers: { "Content-Type": "application/json", "X-Bridge-Session-Created-At": String(session.createdAt), "X-Bridge-Action-Token": token },
      body: JSON.stringify({ target: frame.target, controlId: frame.controlId, action, ...message }),
    });
    const result = await readBridgeJson<{ ok: boolean; error?: string; resultUnknown?: boolean }>(response);
    if (!response.ok || result.ok !== true) {
      throw new DeliveryError(result.error || "操作未完成，请查看终端。", !!result.resultUnknown || response.status >= 500);
    }
  } catch (error) {
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError("未能确认操作是否送达，请检查终端，避免重复操作。", true);
  }
}

// The independent history reader may report an active CLI turn as interrupted
// until the CLI saves its answer. The foreground surface is authoritative now.
function question(turn?: SessionChatTurn) {
  return turn?.messages.find(m => m.role === "user")?.text.replace(/\s+/g, "");
}

function extendAnswer(before: string, tail: string): string | undefined {
  // Match complete rendered lines. Never concatenate disjoint terminal
  // fragments or guess the text between them.
  const previous = before.split("\n");
  const next = tail.split("\n");
  for (let count = Math.min(previous.length, next.length); count > 0; count--) {
    const suffix = previous.slice(-count).join("\n");
    if (suffix.trim().length >= 3 && suffix === next.slice(0, count).join("\n")) {
      return [...previous, ...next.slice(count)].join("\n");
    }
  }
  return undefined;
}

/** The CLI's alternate screen has no scrollback. Keep the part already seen
 * while the same foreground process is answering. Never cache it to disk. */
export function retainPaneTurns(previous: SessionLiveFrame | undefined, next: SessionLiveFrame): SessionChatTurn[] {
  const incoming = next.turns ?? [];
  const saved = previous?.turns;
  if (!saved?.length || previous?.target !== next.target || next.state === "unavailable") return incoming;
  if (!incoming.length) return next.state === "running" ? saved : [];
  const first = incoming[0];
  const q = question(first);
  let at = saved.length - 1;
  if (q) {
    // "继续" can legitimately occur many times. Match the longest suffix,
    // otherwise each redraw would append the same repeated prompt again.
    at = Math.max(0, saved.length - incoming.length);
    while (at < saved.length && !saved.slice(at).every((item, i) => question(item) === question(incoming[i]))) at++;
    if (at === saved.length) return incoming;
  } else if (previous.state !== "running") return incoming;
  const prior = saved[at];
  const current = { ...first, messages: [...first.messages] };
  const lastAnswer = prior.messages.at(-1);
  if (first.partialAnswer && lastAnswer?.role === "assistant") {
    const n = current.messages.findIndex(message => message.role === "assistant");
    const full = n < 0 ? undefined : extendAnswer(lastAnswer.text, current.messages[n].text);
    if (full) {
      current.messages = [...prior.messages.slice(0, -1), { role: "assistant", text: full }, ...current.messages.slice(n + 1)];
      current.partialAnswer = prior.partialAnswer;
      current.activities ??= prior.activities;
    }
  } else if (!q && first.messages[0]?.role === "assistant" && lastAnswer?.role === "assistant"
      && first.messages[0].text.startsWith(lastAnswer.text)) {
    current.messages = [...prior.messages.slice(0, -1), ...current.messages];
    current.activities ??= prior.activities;
  } else if (q && first.messages.length === 1 && !first.activities && incoming.length > 1 && prior.messages.length > 1) {
    current.messages = prior.messages;
    current.activities = prior.activities;
    current.partialAnswer = prior.partialAnswer;
  }
  current.id = prior.id;
  const rest = incoming.slice(1).map((turn, i) => {
    const existing = saved[at + i + 1];
    return { ...turn, id: existing?.id ?? turn.id + "-" + next.capturedAt };
  });
  return [...saved.slice(0, at), current, ...rest].slice(-40);
}

export function combineTurns(stored: SessionChatTurn[], live: SessionChatTurn[], running: boolean) {
  if (!stored.length) return live;
  if (!live.length) return stored;
  const last = stored.at(-1)!;
  const q = question(last);
  let overlap = live.length - 1;
  if (running && last.status === "completed" && q && question(live[overlap]) === q
      && live.slice(0, -1).some(t => question(t) === q)) overlap--;
  while (overlap >= 0 && (!q || question(live[overlap]) !== q)) overlap--;
  if (overlap < 0) return running ? [...stored, live.at(-1)!] : stored;
  const current = live[overlap];
  if ((running && overlap === live.length - 1) || (last.status === "interrupted" && current.messages.length > last.messages.length)) {
    return [...stored.slice(0, -1), { ...current, id: last.id, activities: current.activities ?? last.activities }];
  }
  return [...stored, ...live.slice(overlap + 1)];
}
