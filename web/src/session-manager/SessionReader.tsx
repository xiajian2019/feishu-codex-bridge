import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import type { SessionActivity, SessionChatResponse, SessionChatTurn, SessionTerminalPreview } from "../../../src/session-chat-types.js";
import { readBridgeJson } from "../bridge-json.js";
import { startForegroundPolling } from "../foreground-polling.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT } from "../local-draft-scope.js";
import type { Session } from "./model.js";
import { stateLabels, useLiveSession } from "./live.js";
import { SessionComposer } from "./SessionComposer.js";
import { SessionToolbar, type ReaderControls, type SessionToolbarProps } from "./SessionToolbar.js";
import { Icon } from "./SessionIcon.js";
import "./session-reader.css";

type Conversation = Extract<SessionChatResponse, { kind: "conversation" }>;
type Choices = Extract<SessionChatResponse, { kind: "choices" }>;
type ViewData = SessionChatResponse | SessionTerminalPreview;
type Choice = { home: string; thread?: string; context?: string };
type ReaderMode = "chat" | "terminal";

const markdown: Components = {
  // Content is historical. Never fetch embedded URLs or interpret local paths.
  img: ({ alt }) => <span>〔{alt || "图片"}〕</span>,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
  table: ({ children }) => <div className="sr-table"><table>{children}</table></div>,
};

const TerminalText = memo(function TerminalText({ text }: { text: string }) {
  // Fit the CLI's pure box-drawing rules on one line. Preserve every
  // character for selection and copying, including the original newlines.
  return <pre>{text.split(/(^─{8,}$)/m).map((part, index) => index % 2
    ? <span key={index} style={{ letterSpacing: "min(0px, calc(99cqi / " + part.length + " - 1ch))" }}>{part}</span>
    : part)}</pre>;
});

function time(at: number) {
  return new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
}

function Activity({ items }: { items: SessionActivity[] }) {
  if (!items.length) return null;
  const labels = [...new Set(items.map(item => item.label))];
  return <details className="sc-activity">
    <summary>{labels.join(" · ")} <span>{items.length} 项</span></summary>
    <ol>{items.map((item, i) => <li key={i}>
      <b>{item.label}</b>{item.detail && <span>{item.detail}</span>}
      <small>{item.state === "running" ? "进行中" : item.state === "failed" ? "未完成" : "已完成"}</small>
    </li>)}</ol>
  </details>;
}

const Turn = memo(function Turn({ turn, detailed }: { turn: SessionChatTurn; detailed: boolean }) {
  const actions = (before: number) => turn.activities?.filter(item => item.before === before) ?? [];
  return <article className="sr-turn">
    {turn.messages.map((message, index) => <Fragment key={index}>
      {detailed && <Activity items={actions(index)} />}
      {message.role === "user" ? <div className="sr-user" aria-label="我的提问">{message.text}</div>
        : <div className={detailed ? "sr-answer" : "sr-answer sr-plain"} aria-label="Codex 回复">
          {turn.partialAnswer && index === 1 && <small>当前终端只显示了回复的后半段</small>}
          <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={markdown}>{message.text}</ReactMarkdown>
        </div>}
    </Fragment>)}
    {detailed && <Activity items={actions(turn.messages.length)} />}
    {turn.status === "interrupted" && <small>本轮已中断</small>}
    {turn.status === "failed" && <small>本轮未完成</small>}
  </article>;
});

function ConversationPicker({ data, session, select, more, busy }: {
  data: Exclude<SessionChatResponse, Conversation>; session: Session; select: (choice: Choice) => void;
  more: (choices: Choices) => void; busy: boolean;
}) {
  const [home, setHome] = useState(() => data.homeId
    ?? data.homes.find(item => item.id === session.codexHomeId)?.id ?? data.homes[0]?.id ?? "");
  return <div className="sr-picker">
    {data.kind === "unmatched" && <p role="status">{data.reason}</p>}
    {data.homes.length > 0 && <>
      <p>可按当前窗格目录查阅历史。手选记录仅供对照，不绑定终端。</p>
      <div className="sr-search">
        <select value={home} aria-label="历史账号" onChange={event => setHome(event.currentTarget.value)}>
          {data.homes.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <button type="button" onClick={() => select({ home })}>查找同目录对话</button>
      </div>
    </>}
    {data.kind === "choices" && data.homeId === home && <>
      {!data.choices.length && <p role="status">该账号下没有匹配当前目录的 CLI 对话。</p>}
      {data.choices.map(item =>
        <button type="button" className="sr-choice" key={item.id} onClick={() => select({ home: data.homeId, thread: item.id, context: data.contextId })}>
          <strong>{item.title}</strong>
          <small>{item.updatedAt && new Date(item.updatedAt * 1000).toLocaleString("zh-CN")} · {item.id}</small>
        </button>)}
      {data.nextCursor ? <button type="button" className="sr-older" disabled={busy} onClick={() => more(data)}>
        {busy ? "正在读取…" : "加载更多对话"}
      </button> : data.hasMore ? <small>更多记录见 Codex 历史。</small> : null}
    </>}
    <Link to="/codex-history" className="sr-history">查看 Codex 历史 ›</Link>
  </div>;
}

function mergeChoices(next: ViewData, previous: Choices, cursor: string): Choices {
  if (!("kind" in next) || next.kind !== "choices" || next.contextId !== previous.contextId
      || next.homeId !== previous.homeId || next.nextCursor === cursor) {
    throw new Error("对话列表或分页信息已变化，请重新查找。");
  }
  const known = new Set(previous.choices.map(item => item.id));
  return { ...next, choices: [...previous.choices, ...next.choices.filter(item => !known.has(item.id))] };
}

function mergeOlder(next: ViewData, previous: Conversation, cursor: string): Conversation {
  if (!("kind" in next) || next.kind !== "conversation" || next.contextId !== previous.contextId
      || next.homeId !== previous.homeId || next.thread.id !== previous.thread.id
      || next.source !== previous.source || next.nextCursor === cursor) {
    throw new Error("对话或分页信息已变化，请重新读取。");
  }
  const known = new Set(previous.turns.map(turn => turn.id));
  return { ...next, turns: [...next.turns.filter(turn => !known.has(turn.id)), ...previous.turns] };
}

export default function SessionReader({ mode, toolbar }: { mode: ReaderMode; toolbar: SessionToolbarProps }) {
  const { session, onOpen } = toolbar;
  const [data, setData] = useState<ViewData>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const active = useRef<AbortController | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const restore = useRef<number | null>(null);
  const choice = useRef<Choice | undefined>(undefined);
  const detailMode = useRef(false);
  const loadedPages = useRef(1);
  const scope = getLocalDraftScope();
  const [archive, setArchive] = useState(false);
  const [detailed, setDetailed] = useState(false);
  const [paused, setPaused] = useState(false);
  const [submitted, setSubmitted] = useState<{ text: string; controlId: string; target: string;
    threadId?: string; previousTurnId?: string }>();
  const [away, setAway] = useState(false);
  const [noEcho, setNoEcho] = useState(false);
  const follow = useRef(true);
  const live = useLiveSession(session, mode === "terminal", mode === "terminal" ? !paused : !archive);
  useLayoutEffect(() => {
    choice.current = undefined;
    loadedPages.current = 1;
    restore.current = null;
    follow.current = true;
    setAway(false);
    setArchive(false);
    setPaused(false);
    setError("");
    setSubmitted(undefined);
  }, [mode]);
  const frame = archive ? undefined : live.frame;
  const readOnly = archive || live.legacy;

  const load = useCallback(async (selection?: Choice, older?: Conversation | Choices, quiet = false, rebuild = false) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const current = () => !controller.signal.aborted && getLocalDraftScope() === scope;
    choice.current = selection;
    if (!older && !quiet) { setData(undefined); loadedPages.current = 1; }
    setBusy(true);
    setError("");
    let invalidContext = false;
    const params = new URLSearchParams(selection);
    if (mode === "chat" && detailMode.current) params.set("activity", "1");
    if (older?.nextCursor) {
      params.set(older.kind === "choices" ? "listCursor" : "cursor", older.nextCursor);
      params.set("context", older.contextId);
      if (older.kind === "conversation") params.set("forThread", older.thread.id);
    }
    const read = async (query: URLSearchParams): Promise<ViewData> => {
      const suffix = mode === "chat" ? "conversation" + (query.size ? "?" + query : "") : "terminal-preview";
      // Pane changes are a local conflict, not a failure of the whole Bridge.
      // Do not fall back to the shared GET cache for either read-only view.
      const response = await fetch("/tmux-dashboard/api/sessions/" + encodeURIComponent(session.id) + "/" + suffix, {
        signal: controller.signal, cache: "no-store",
        headers: { Accept: "application/json", "X-Bridge-Session-Created-At": String(session.createdAt) },
      });
      if (response.status === 404) throw new Error("当前 Bridge 不支持此视图，请升级后端或进入原终端。");
      const result = await readBridgeJson<ViewData & { error?: string }>(response);
      if (!response.ok) {
        invalidContext = [401, 403, 409].includes(response.status);
        throw new Error(result.error || "无法读取当前窗格，请刷新重试。");
      }
      if (mode === "chat" ? !("kind" in result && Array.isArray(result.homes))
        : !("capturedAt" in result && typeof result.text === "string")) {
        throw new Error("当前 Bridge 的会话数据格式不兼容。");
      }
      return result;
    };
    try {
      let result = await read(params);
      if (!current()) return;
      const node = scroll.current;
      const offset = node && (older || (rebuild && !follow.current)) ? node.scrollHeight - node.scrollTop : null;
      if (older?.nextCursor) {
        result = older.kind === "choices" ? mergeChoices(result, older, older.nextCursor) : mergeOlder(result, older, older.nextCursor);
        if (older.kind === "conversation") loadedPages.current++;
      } else if (rebuild && "kind" in result && result.kind === "conversation") {
        let count = 1;
        while (count < loadedPages.current && result.nextCursor) {
          const cursor = result.nextCursor;
          const next = new URLSearchParams(selection);
          if (detailMode.current) next.set("activity", "1");
          next.set("cursor", cursor);
          next.set("context", result.contextId);
          next.set("forThread", result.thread.id);
          const page = await read(next);
          if (!current()) return;
          result = mergeOlder(page, result, cursor);
          count++;
        }
        loadedPages.current = count;
      }
      if (!current()) return;
      restore.current = offset;
      if (older || rebuild) setData(result);
      else setData(previous => {
        if (quiet && previous && "kind" in previous && previous.kind === "conversation"
            && "kind" in result && result.kind === "conversation" && result.contextId === previous.contextId
            && result.thread.id === previous.thread.id && result.turns.length) {
          const at = previous.turns.findIndex(t => t.id === result.turns[0].id);
          if (at > 0) return { ...result, turns: [...previous.turns.slice(0, at), ...result.turns], nextCursor: previous.nextCursor };
        }
        if (!quiet || !("kind" in result) || result.kind !== "conversation"
            || !(previous && "kind" in previous && previous.kind === "conversation"
              && previous.contextId === result.contextId && previous.thread.id === result.thread.id)) loadedPages.current = 1;
        return result;
      });
    } catch (failure) {
      if (!current()) return;
      if (!older || invalidContext || (failure instanceof Error && /分页信息已变化/.test(failure.message))) setData(undefined);
      setError(failure instanceof TypeError ? "连接已断开，请恢复网络后重试。" : failure instanceof Error ? failure.message : "读取失败，请重试。");
    } finally {
      if (current()) setBusy(false);
    }
  }, [scope, mode, session.id, session.createdAt]);

  useEffect(() => {
    if ((mode === "terminal" && !live.legacy) || (live.blocked && !live.legacy)) {
      setData(undefined);
      return;
    }
    const clear = () => {
      active.current?.abort();
      setData(undefined);
      setError("");
    };
    const resume = () => {
      if (!document.hidden && scope === getLocalDraftScope()) void load(choice.current);
      else clear();
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("bridge:mobile-resume", resume);
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, clear);
    return () => {
      active.current?.abort();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("bridge:mobile-resume", resume);
      window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, clear);
    };
  }, [load, scope, mode, live.legacy, live.blocked]);

  const running = frame?.state === "running" || !!frame?.prompt;
  const previousState = useRef(frame?.state);
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = frame?.state;
    if (mode !== "chat" || readOnly || !frame) return;
    if (previous === "unavailable" && frame.state !== "unavailable") {
      void load();
      return;
    }
    if (frame.state !== "ready" || (previous !== "running" && previous !== "approval" && previous !== "question")) return;
    const timer = window.setTimeout(() => void load(undefined, undefined, true), 750);
    return () => clearTimeout(timer);
  }, [mode, readOnly, frame?.state, load]);

  const chat = data && "kind" in data ? data : null;
  const stored = chat?.kind === "conversation" && (readOnly || (chat.source === "foreground" && frame?.paneId === chat.paneId)) ? chat : null;
  useEffect(() => {
    if (readOnly || stored?.source !== "foreground") return;
    const expected = stored.contextId;
    return startForegroundPolling(async signal => {
      try {
        const query = new URLSearchParams({ context: expected });
        const response = await fetch("/tmux-dashboard/api/sessions/" + encodeURIComponent(session.id) + "/conversation-binding?" + query, {
          signal, cache: "no-store", headers: { Accept: "application/json", "X-Bridge-Session-Created-At": String(session.createdAt) },
        });
        if (signal.aborted || scope !== getLocalDraftScope()) return false;
        if (response.status === 409) { setData(undefined); void load(); return false; }
        if (response.status === 404) {
          setData(undefined); setError("当前后端无法核对对话绑定，请刷新或切到终端。"); return false;
        }
        if (response.status === 401 || response.status === 403) {
          setData(undefined); setError("设备授权失效，请重新连接。"); return false;
        }
      } catch { /* The next foreground check can retry; sends revalidate on the server. */ }
    }, 5000);
  }, [readOnly, stored?.source, stored?.contextId, session.id, session.createdAt, scope, load]);
  const terminal = data && "capturedAt" in data ? data : null;
  const terminalVisible = mode === "terminal" && !!(terminal || frame);
  // A terminal screen is a transient rendering, not a complete conversation.
  // Only show structured history that has been matched or explicitly selected.
  const turns = stored?.turns ?? [];
  const canChat = mode === "chat" && frame && frame.state !== "unavailable" && !readOnly;
  const transcriptVisible = mode === "chat" && frame?.state !== "unavailable" && !!(stored || canChat);
  const waiting = submitted && submitted.controlId === frame?.controlId && frame.state === "ready";
  const previousTurnIndex = submitted?.threadId && stored?.thread.id === submitted.threadId && submitted.previousTurnId
    ? stored.turns.findIndex(turn => turn.id === submitted.previousTurnId) : -1;
  const alreadySaved = previousTurnIndex >= 0 && !!stored && !!submitted
    && stored.turns.slice(previousTurnIndex + 1)
      .some(turn => turn.messages.some(message => message.role === "user" && message.text === submitted.text));
  const showSubmitted = !!submitted && submitted.target === frame?.target && (waiting || running) && !alreadySaved;

  useEffect(() => {
    setNoEcho(false);
    if (!submitted) return;
    if (!frame || frame.target !== submitted.target || (!waiting && !running)) { setSubmitted(undefined); return; }
    if (!waiting) return;
    const timer = window.setTimeout(() => setNoEcho(true), 8000);
    return () => clearTimeout(timer);
  }, [submitted, frame, waiting, running]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    if (restore.current !== null) {
      node.scrollTop = node.scrollHeight - restore.current;
      restore.current = null;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
  }, [data, frame, submitted, detailed]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    // Wrapping changes the height of an otherwise identical frame. Keep a
    // reader at the bottom only if they were already following the output.
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [terminalVisible, transcriptVisible]);

  function onScroll() {
    const node = scroll.current;
    if (!node) return;
    follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
    setAway(!follow.current);
  }
  function goToTop() {
    const node = scroll.current;
    if (!node) return;
    node.scrollTop = 0;
    onScroll();
  }
  function goToBottom() {
    follow.current = true;
    setAway(false);
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }
  function toggleArchive() {
    goToBottom();
    setArchive(!archive);
    if (archive) {
      live.reconnect();
      void load();
    } else if (chat?.kind === "conversation") {
      void load({ home: chat.homeId });
    } else if (!chat) void load();
  }
  const disconnected = mode === "chat" && !readOnly && frame?.state === "unavailable";
  const showPicker = chat && chat.kind !== "conversation" && readOnly;
  const status = readOnly ? terminal ? "只读快照" : "只读历史"
    : paused ? "暂停跟随" : live.failure ? "未连接" : frame ? mode === "terminal" ? "实时输出" : stateLabels[frame.state]
    : "正在连接…";
  const pane = frame?.paneId ?? data?.paneId;
  const source = stored && (stored.source === "selected" ? "手选历史" : "前台匹配");
  const home = stored?.homes.find(item => item.id === stored.homeId)?.label;
  const controls: ReaderControls = {
    status, pane,
    tone: readOnly || paused || live.failure ? "static" : frame?.state ?? "static",
    context: [pane && "窗格 " + pane, !readOnly && chat?.kind === "unmatched" && "历史未匹配", source, home, terminal && time(terminal.capturedAt)].filter(Boolean).join(" · "),
    thread: stored ? { title: stored.thread.title, manual: stored.source === "selected",
      to: "/codex-history/" + encodeURIComponent(stored.homeId) + "/" + encodeURIComponent(stored.thread.id) } : undefined,
    refresh: {
      icon: "refresh", label: live.blocked && !live.legacy ? "重新查看" : disconnected ? "重新检测" : "刷新当前视图",
      disabled: busy && readOnly,
      run() {
        if (live.blocked) live.reconnect();
        else { setPaused(false); live.refresh(); }
        if (mode === "chat" || live.legacy) void load(choice.current, undefined, !readOnly);
      },
    },
    more: [],
  };
  if (mode === "terminal" && frame) {
    controls.primary = { label: paused ? "继续跟随" : "暂停", icon: paused ? "play" : "pause",
      title: paused ? "继续跟随" : "暂停跟随终端输出", run: () => setPaused(value => !value) };
  }
  if (mode === "chat") {
    if (!live.legacy && !live.blocked) {
      if (archive) controls.primary = { label: "返回实时对话", icon: "message", run: toggleArchive };
      else controls.more.push({ label: "查阅历史", icon: "archive", run: toggleArchive });
    }
    if (!disconnected && (canChat || stored)) {
      controls.details = {
        label: detailed ? "精简" : "详情", icon: detailed ? "compact" : "details",
        title: detailed ? "仅显示精简问答" : "显示格式化回复和执行摘要", disabled: busy, run() {
          detailMode.current = !detailed;
          setDetailed(detailMode.current);
          if (stored) void load(choice.current, undefined, true, true);
        },
      };
    }
    if (stored?.source === "selected") {
      controls.more.push({ label: "重选历史对话", icon: "archive", disabled: busy, run: () => void load({ home: stored.homeId }) });
    }
    if (live.legacy && choice.current) {
      controls.more.push({ label: "重新匹配", icon: "refresh", disabled: busy, run: () => void load() });
    }
  }
  return <>
    <SessionToolbar {...toolbar} reader={controls} />
    <section className="sm-reader" aria-label={mode === "chat" ? "会话对话" : "会话终端"}>
      {live.failure && !readOnly && <p className="sr-error" role="alert">{live.failure}</p>}
      {error && <p className="sr-error" role="alert">{error}</p>}
      {waiting && noEcho && <div className="sc-warning" role="status">
        尚未看到 Codex 接收这条消息，请先在终端核对。
        <button type="button" onClick={() => setSubmitted(undefined)}>已核对</button>
      </div>}
      <div className="sr-body">
        {terminalVisible && <div className="sr-scroll sr-terminal" ref={scroll} onScroll={onScroll} tabIndex={0}>
          <TerminalText text={frame?.terminal || terminal?.text || "当前窗格没有可见输出。"} />
        </div>}
        {disconnected && <div className="sr-picker sr-connect">
          <p role="status">此页会自动连接前台的 Codex。</p>
          <p>打开 Tmux，确认窗格 {frame.paneId} 是空闲的本机终端。选择「开启终端输入」，运行 <code>codex</code>，再回到「对话」即可看到输入框。</p>
          <p>已经启动过？切到运行 Codex 的窗格，点「重新检测」。选择历史账号只用于查阅记录。</p>
          <button type="button" onClick={onOpen}>前往 Tmux 查看窗格</button>
        </div>}
        {mode === "chat" && showPicker && <ConversationPicker data={chat} session={session} busy={busy}
          more={choices => void load({ home: choices.homeId }, choices)} select={selection => {
            if (!live.legacy) setArchive(true);
            void load(selection);
          }} />}
        {transcriptVisible && <>
          <div className="sr-scroll sr-transcript" ref={scroll} tabIndex={0} onScroll={onScroll}>
            {!readOnly && chat?.kind === "unmatched" && <div className="sr-unmatched" role="status">
              <p>{chat.reason} 当前对话无法确认，发送仍会进入当前终端。</p>
              <div><button type="button" onClick={toggleArchive}>查阅历史</button>
                <button type="button" onClick={() => toolbar.changeMode("terminal")}>查看终端</button></div>
            </div>}
            {stored?.nextCursor && <button className="sr-older" type="button" disabled={busy}
              onClick={() => void load(choice.current, stored)}>{busy ? "正在读取…" : "加载更早的对话"}</button>}
            {turns.length === 0 && !waiting && !running && chat?.kind !== "unmatched" && <p className="sm-empty">
              {busy ? "正在读取对话…" : canChat ? "暂无已确认的对话记录，消息将发到当前终端。" : "这页没有可显示的问答。"}</p>}
            {turns.map(turn => <Turn key={turn.id} turn={turn} detailed={detailed} />)}
            {showSubmitted && <div className="sr-user">{submitted!.text}<small>已发送到终端</small></div>}
            {running && !frame?.prompt && <small className="sc-progress">Codex 正在处理，完成后会更新已保存的对话。实时输出可在终端查看。</small>}
          </div>
        </>}
        {away && !showPicker && !frame?.prompt && <button className="sc-bottom" type="button"
          aria-label="回到底部" title="回到底部" onClick={goToBottom}><Icon name="bottom" /></button>}
      </div>
      {canChat && <SessionComposer key={frame.target} session={session} frame={frame} disabled={!!live.failure || !!waiting}
        historyContext={stored?.source === "foreground" ? stored.contextId : undefined}
        onFiles={() => toolbar.inspect("files")} filesOpen={toolbar.tab === "files"}
        onTop={goToTop} onBottom={goToBottom}
        refresh={live.refresh} sent={text => { goToBottom(); setSubmitted({ text, controlId: frame.controlId, target: frame.target,
          threadId: stored?.thread.id, previousTurnId: stored?.turns.at(-1)?.id }); }} />}
    </section>
  </>;
}
