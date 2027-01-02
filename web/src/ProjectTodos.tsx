import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectTodo, ProjectTodoList } from "../../src/project-todo-types.js";
import { getActionToken } from "./api.js";
import { BridgeResponseError, readBridgeJson } from "./bridge-json.js";
import { createComposerImeGuard } from "./composer-ime.js";
import { startForegroundPolling } from "./foreground-polling.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_EVENT } from "./local-draft-scope.js";
import { useMobileBack } from "./use-mobile-back.js";
import { isSessionSubmitKey } from "./session-manager/composer.js";
import { Icon } from "./session-manager/SessionIcon.js";
import "./project-todos.css";

type Session = { id: string; createdAt: number; cwd: string };
type Mutation = { method: "POST" | "PATCH" | "DELETE"; body: object };
const channelName = "bridge:project-todos-changed";

async function request<T>(id: string, createdAt: number, suffix: string, change?: Mutation, signal?: AbortSignal): Promise<T> {
  const scope = getLocalDraftScope();
  const headers: Record<string, string> = { "X-Bridge-Session-Created-At": String(createdAt) };
  const timeout = AbortSignal.timeout(15_000);
  if (change) {
    headers["Content-Type"] = "application/json";
    headers["X-Bridge-Action-Token"] = await getActionToken(timeout);
    if (scope !== getLocalDraftScope()) throw new Error("连接已切换，请重新打开待办。");
  }
  const response = await fetch("/tmux-dashboard/api/sessions/" + encodeURIComponent(id) + "/project-todos" + suffix, {
    method: change?.method, body: change && JSON.stringify(change.body), headers, cache: "no-store",
    signal: signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = await readBridgeJson<T & { error?: string }>(response);
  if (scope !== getLocalDraftScope()) throw new Error("连接已切换，请重新打开待办。");
  if (!response.ok) throw new BridgeResponseError(data.error || "无法读取项目待办，请检查 Bridge 版本。", response.status);
  return data;
}

// A tab only broadcasts an invalidation. Each receiver must resolve its own
// live Session again. Only a visible, open list periodically checks other devices.
function useTodoReads(read: (signal: AbortSignal) => Promise<void>, enabled: boolean, poll: boolean) {
  const channel = useRef<BroadcastChannel | null>(null);
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload(n => n + 1), []);
  useEffect(() => {
    if (!enabled) return;
    if (typeof BroadcastChannel === "function") {
      channel.current = new BroadcastChannel(channelName);
      channel.current.onmessage = refresh;
    }
    const stop = startForegroundPolling(async signal => {
      await read(signal);
      return poll;
    }, 10_000);
    return () => { stop(); channel.current?.close(); channel.current = null; };
  }, [enabled, read, poll, reload, refresh]);
  return { refresh, notify: () => channel.current?.postMessage("refresh") };
}

export function ProjectTodoButton({ session, onOpen }: { session: Session; onOpen: () => void }) {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState<number>();
  const { id, createdAt } = session;
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const data = await request<{ pendingCount: number }>(id, createdAt, "?summary=1", undefined, signal);
      if (!signal.aborted) setCount(data.pendingCount);
    } catch { if (!signal.aborted) setCount(undefined); }
  }, [id, createdAt, session.cwd]);
  useTodoReads(load, !open, false);
  return <>
    <button type="button" className="project-todo-trigger" aria-label="项目待办" aria-haspopup="dialog"
      title={count === undefined ? "项目待办" : "项目待办 · " + count + " 项未完成"}
      onClick={() => { onOpen(); setOpen(true); }}>
      <Icon name="todo" />
      {!!count && <span>{count > 99 ? "99+" : count}</span>}
    </button>
    {open && <ProjectTodoDialog session={session} onClose={() => setOpen(false)} />}
  </>;
}

function errorMessage(error: unknown) {
  if (error instanceof BridgeResponseError) return error.message;
  return "连接失败，请刷新核对后重试。";
}

export function ProjectTodoDialog({ session, onClose }: { session: Session; onClose: () => void }) {
  const { id, createdAt } = session;
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const ime = useRef(createComposerImeGuard()).current;
  const pinnedRoot = useRef<string | undefined>(undefined);
  const mutation = useRef(0);
  const writing = useRef(false);
  const [list, setList] = useState<ProjectTodoList>();
  const [readError, setReadError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ item: ProjectTodo; text: string }>();
  const [deleting, setDeleting] = useState<ProjectTodo>();
  const [expanded, setExpanded] = useState(false);
  const [discard, setDiscard] = useState(false);
  const newId = useRef("");
  const pending = list?.items.filter(todo => todo.completedAt === null) ?? [];
  const done = list?.items.filter(todo => todo.completedAt !== null) ?? [];
  const current = editing && list?.items.find(todo => todo.id === editing.item.id);
  const conflict = editing && current?.version !== editing.item.version;
  const value = editing?.text ?? draft;
  const canSubmit = !!list && !readError && !busy && !conflict && !!value.trim() && value.trim() !== editing?.item.text;

  const dismiss = () => {
    if (busy) return;
    if (discard) { setDiscard(false); return; }
    if (deleting && list?.items.some(todo => todo.id === deleting.id && todo.version === deleting.version)) { setDeleting(undefined); return; }
    if (draft.trim() || (editing && editing.text !== editing.item.text)) setDiscard(true);
    else onClose();
  };
  useMobileBack(true, dismiss, 110);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    if (window.matchMedia("(pointer: fine) and (min-width: 761px)").matches) input.current?.focus();
    return () => node.close();
  }, []);
  useEffect(() => {
    window.addEventListener(LOCAL_DRAFT_SCOPE_EVENT, onClose);
    return () => window.removeEventListener(LOCAL_DRAFT_SCOPE_EVENT, onClose);
  }, [onClose]);

  const load = useCallback(async (signal: AbortSignal) => {
    const seq = mutation.current;
    if (writing.current) return;
    try {
      const data = await request<ProjectTodoList>(id, createdAt, "", undefined, signal);
      if (signal.aborted || mutation.current !== seq) return;
      if (pinnedRoot.current && pinnedRoot.current !== data.root) {
        setReadError("工作目录已变化，请重新打开项目待办。");
        return;
      }
      pinnedRoot.current = data.root;
      setList(data);
      setReadError("");
    } catch (error) {
      if (signal.aborted || mutation.current !== seq) return;
      if (error instanceof BridgeResponseError && (error.status === 401 || error.status === 403)) setList(undefined);
      setReadError(errorMessage(error));
    }
  }, [id, createdAt, session.cwd]);
  const { refresh, notify } = useTodoReads(load, true, true);

  async function save(method: Mutation["method"], changes: object, item?: ProjectTodo) {
    if (!list || readError || writing.current) return;
    // Ignore reads started before or during this write, even on a slow connection.
    mutation.current++;
    writing.current = true;
    setBusy(true);
    setWriteError("");
    try {
      const body = { expectedRoot: list.root, version: item?.version, ...changes };
      const result = await request<ProjectTodoList>(id, createdAt, item ? "/" + item.id : "", { method, body });
      setList(result);
      if (!item) { setDraft(""); newId.current = ""; }
      if (item && "text" in changes) setEditing(undefined);
      setDeleting(undefined);
      notify();
    } catch (error) {
      setWriteError(errorMessage(error));
      refresh();
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  function submit() {
    const text = value.trim();
    if (!canSubmit) return;
    if (editing) { void save("PATCH", { text }, editing.item); return; }
    newId.current ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
    void save("POST", { id: newId.current, text });
  }

  function row(todo: ProjectTodo) {
    const completed = todo.completedAt !== null;
    const confirm = deleting?.id === todo.id && deleting.version === todo.version;
    const locked = busy || !!readError || !!editing || discard;
    return <li key={todo.id} className={completed ? "is-done" : undefined}>
      <label>
        <input type="checkbox" checked={completed} disabled={locked || confirm}
          onChange={() => void save("PATCH", { completed: !completed }, todo)} />
        <span>{todo.text}</span>
      </label>
      {confirm ? <div className="project-todo-confirm">
        <button type="button" disabled={busy} onClick={() => setDeleting(undefined)}>取消</button>
        <button type="button" className="danger" disabled={locked} onClick={() => void save("DELETE", {}, todo)}>确认删除</button>
      </div> : <>
        <button type="button" className="project-todo-icon" disabled={locked} title="编辑" aria-label={"编辑待办 " + todo.text}
          onClick={() => {
            setEditing({ item: todo, text: todo.text }); setDeleting(undefined); setWriteError("");
            input.current?.focus();
          }}><Icon name="edit" /></button>
        <button type="button" className="project-todo-icon" disabled={locked} title="删除" aria-label={"删除待办 " + todo.text}
          onClick={() => setDeleting(todo)}><Icon name="trash" /></button>
      </>}
    </li>;
  }

  return createPortal(<dialog className="project-todos" ref={dialog} aria-labelledby="project-todo-title"
    onCancel={event => { event.preventDefault(); dismiss(); }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <div className="project-todo-content" aria-busy={busy}>
      <header>
        <h2 id="project-todo-title"><Icon name="todo" />项目待办</h2>
        {list && <span className="project-todo-total" role="status">{pending.length} 项未完成</span>}
        <button type="button" className="project-todo-icon" aria-label="刷新项目待办" title="刷新" disabled={busy}
          onClick={() => { setWriteError(""); refresh(); }}><Icon name="refresh" /></button>
        <button type="button" className="project-todo-icon" aria-label="关闭项目待办" title="关闭" disabled={busy}
          onClick={dismiss}><Icon name="close" /></button>
      </header>
      {list && <p className="project-todo-path" title={list.root}><bdi dir="ltr">{list.root}</bdi></p>}
      {discard ? <div className="project-todo-confirm" role="alert">
        <span>放弃未保存的内容？</span>
        <button type="button" onClick={() => setDiscard(false)}>继续编辑</button>
        <button type="button" className="danger" onClick={onClose}>放弃</button>
      </div> : <form className={editing ? "is-editing" : undefined} onSubmit={event => { event.preventDefault(); submit(); }}>
        <textarea ref={input} rows={1} maxLength={2000} readOnly={busy} value={value}
          placeholder="记下下一步…" aria-label={editing ? "编辑待办内容" : "新增待办"}
          onChange={event => {
            if (editing) setEditing({ ...editing, text: event.target.value });
            else { setDraft(event.target.value); newId.current = ""; }
          }}
          onCompositionStart={() => ime.start()} onCompositionEnd={event => ime.end(event.timeStamp)}
          onBlur={() => ime.reset()}
          onKeyDown={event => {
            if (ime.isImeEnter(event.nativeEvent) || !isSessionSubmitKey(event, window.matchMedia("(pointer: coarse)").matches)) return;
            event.preventDefault(); submit();
          }} />
        {editing && <button type="button" disabled={busy} onClick={() => { setEditing(undefined); setWriteError(""); }}>取消</button>}
        <button type="submit" className="primary" disabled={!canSubmit}>
          {editing ? "保存" : "添加"}
        </button>
      </form>}
      {conflict && !discard && !readError && <div className="project-todo-conflict" role="alert">
        {current ? <>
          <p>其他会话已修改，最新内容如下</p>
          <blockquote>{current.text}</blockquote>
          <button type="button" onClick={() => { setEditing({ item: current, text: value }); setWriteError(""); input.current?.focus(); }}>
            保留我的输入继续编辑
          </button>
        </> : <p>这条待办已被删除，请复制需要保留的内容。</p>}
      </div>}
      {(readError || (!conflict && writeError)) && <p role="alert">{readError || writeError}</p>}
      <div className="project-todo-list">
        {!list && !readError && <p role="status">正在读取项目待办…</p>}
        {list && (pending.length ? <ul aria-label="未完成">{pending.map(row)}</ul>
          : <p className="project-todo-empty">{done.length ? "全部完成" : "暂无待办，同一工作目录的 Session 共享此清单。"}</p>)}
        {!!done.length && <>
          <button type="button" className="project-todo-completed" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}><Icon name="expand" />已完成 ({done.length})</button>
          {expanded && <ul aria-label="已完成">{done.map(row)}</ul>}
        </>}
      </div>
    </div>
  </dialog>, document.body);
}
