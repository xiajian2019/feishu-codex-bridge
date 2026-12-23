import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type FormEvent, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { readBridgeJson } from "./bridge-json.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_EVENT, scopedStorageKey } from "./local-draft-scope.js";
import { copyMobileText, downloadBridgeFile, isMobileApp, MOBILE_RESUME_EVENT } from "./mobile-runtime.js";
import { acknowledgeSharedMessages, editSharedMessage, readOlderSharedMessages, readSharedAttachment, readSharedMessage, readSharedSpace, sendSharedOutboxItem, setSharedMessageHidden, verifySharedDirectMessage, type SharedSpaceDevice, type SharedSpaceMessage, type SharedSpaceState } from "./shared-space-api.js";
import { listSharedSpaceOutbox, removeSharedSpaceOutbox, saveSharedSpaceOutboxBatch, type SharedSpaceOutboxItem } from "./shared-space-outbox.js";
import { SharedSpaceRealtime, type SharedSpacePeer } from "./shared-space-realtime.js";
import "./shared-space.css";

type SessionTarget = { id: string; name: string; createdAt: number; windows: number; endedAt?: string | null; suspendedAt?: string | null };

function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function mergeMessages(current: SharedSpaceMessage[], incoming: SharedSpaceMessage[]): SharedSpaceMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) {
    const previous = byId.get(message.id);
    if (!previous) { byId.set(message.id, message); continue; }
    const merged = { ...message };
    if ((previous.revision ?? 0) > (message.revision ?? 0)) {
      merged.text = previous.text; merged.revision = previous.revision; merged.editedAt = previous.editedAt;
    }
    if ((previous.visibilityRevision ?? 0) > (message.visibilityRevision ?? 0)) {
      merged.hidden = previous.hidden; merged.visibilityRevision = previous.visibilityRevision;
    }
    byId.set(message.id, merged);
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

async function readSessions(scope: string): Promise<SessionTarget[]> {
  if (scope !== getLocalDraftScope()) throw new Error("Bridge 或设备已变化，请重新选择目标。");
  const response = await fetch("/tmux-dashboard/api/sessions?includeHomes=0", { cache: "no-store" });
  const body = await readBridgeJson<{ sessions?: SessionTarget[]; error?: string }>(response);
  if (scope !== getLocalDraftScope()) throw new Error("Bridge 或设备已变化，请重新选择目标。");
  if (!response.ok || !Array.isArray(body.sessions)) throw new Error(body.error || "无法读取 Session 列表。");
  return body.sessions.filter((session) => typeof session.id === "string" && typeof session.name === "string"
    && Number.isSafeInteger(session.createdAt) && session.windows > 0 && !session.endedAt && !session.suspendedAt);
}

export function SharedSpace(): ReactElement {
  const navigate = useNavigate();
  const [scope, setScope] = useState(getLocalDraftScope);
  const [me, setMe] = useState<{ id: string; name: string } | null>(null);
  const [devices, setDevices] = useState<SharedSpaceDevice[]>([]);
  const [messages, setMessages] = useState<SharedSpaceMessage[]>([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [peers, setPeers] = useState<SharedSpacePeer[]>([]);
  const [connection, setConnection] = useState<"connecting" | "connected" | "disconnected">("connecting");
  const [turnConfigured, setTurnConfigured] = useState(false);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [recipient, setRecipient] = useState("");
  const [outbox, setOutbox] = useState<SharedSpaceOutboxItem[]>([]);
  const [sending, setSending] = useState("");
  const [queueing, setQueueing] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlder, setHasOlder] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [targetMessages, setTargetMessages] = useState<SharedSpaceMessage[] | null>(null);
  const [editingMessage, setEditingMessage] = useState<SharedSpaceMessage | null>(null);
  const [targets, setTargets] = useState<SessionTarget[]>([]);
  const [targetId, setTargetId] = useState("");
  const [targetBusy, setTargetBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const messageList = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const restoreScroll = useRef<{ height: number; top: number } | null>(null);
  const realtime = useRef<SharedSpaceRealtime | null>(null);
  const flushRef = useRef<() => void>(() => {});
  const refreshRef = useRef<() => void>(() => {});
  const flushing = useRef(false);
  const flushRequested = useRef(false);
  const queueingRef = useRef(false);
  const meRef = useRef(me);
  meRef.current = me;

  useEffect(() => {
    const update = (): void => setScope(getLocalDraftScope());
    window.addEventListener(LOCAL_DRAFT_SCOPE_EVENT, update);
    return () => window.removeEventListener(LOCAL_DRAFT_SCOPE_EVENT, update);
  }, []);

  useEffect(() => {
    setText(""); setFiles([]); setRecipient(""); setMessages([]); setDevices([]); setMe(null); setOutbox([]); setError(""); setNotice(""); setHasOlder(true);
    setSelecting(false); setShowHidden(false); setSelectedIds(new Set()); setTargetMessages(null); setEditingMessage(null);
    if (!scope) return;
    const key = scopedStorageKey("shared-space-draft", "", scope);
    try { if (key) setText(window.localStorage.getItem(key) ?? ""); } catch { /* Keep the input usable without storage. */ }
    let disposed = false;
    let refreshTimer = 0;
    let activeRefresh: Promise<void> | null = null;
    let refreshPending = false;
    let rosterKey = "";
    const acknowledging = new Set<string>();

    const acknowledge = (messages: SharedSpaceMessage[], deviceId: string): void => {
      const ids = messages.filter((message) => message.senderId !== deviceId && message.deliveredAt === null && !acknowledging.has(message.id)).map((message) => message.id);
      if (!ids.length) return;
      for (const id of ids) acknowledging.add(id);
      void acknowledgeSharedMessages(scope, ids).then(() => {
        if (!disposed) setMessages((current) => current.map((message) => ids.includes(message.id) ? { ...message, deliveredAt: Date.now() } : message));
      }).catch(() => { for (const id of ids) acknowledging.delete(id); });
    };
    const applyState = (state: SharedSpaceState): void => {
      if (disposed || getLocalDraftScope() !== scope) return;
      setMe(state.me); meRef.current = state.me;
      setDevices(state.devices);
      setTurnConfigured(state.turnConfigured);
      setMessages((current) => mergeMessages(current, state.messages));
      acknowledge(state.messages, state.me.id);
    };

    const refresh = (): void => {
      if (disposed) return;
      if (activeRefresh) { refreshPending = true; return; }
      activeRefresh = readSharedSpace(scope).then(applyState).catch((cause: unknown) => {
        if (!disposed && !(cause instanceof DOMException && cause.name === "AbortError")) setError(cause instanceof Error ? cause.message : "共享空间同步失败。");
      }).finally(() => {
        activeRefresh = null;
        if (refreshPending && !disposed) { refreshPending = false; refresh(); }
      });
    };
    refreshRef.current = refresh;
    const refreshLoadedHistory = async (): Promise<void> => {
      const loaded = messagesRef.current;
      if (loaded.length <= 100) return;
      const earliest = loaded[0]!.seq;
      let before = loaded[loaded.length - 100]!.seq;
      try {
        while (!disposed && before > earliest) {
          const result = await readOlderSharedMessages(scope, before);
          if (disposed || scope !== getLocalDraftScope() || !result.messages.length) return;
          setMessages((current) => mergeMessages(current, result.messages));
          before = result.messages[0]!.seq;
        }
      } catch { /* A later reconnect or manual history load can retry. */ }
    };
    const loadOutbox = async (): Promise<SharedSpaceOutboxItem[]> => {
      const items = await listSharedSpaceOutbox(scope);
      if (!disposed && scope === getLocalDraftScope()) setOutbox(items);
      return items;
    };
    const flush = async (): Promise<void> => {
      if (disposed || scope !== getLocalDraftScope()) return;
      if (flushing.current) { flushRequested.current = true; return; }
      flushing.current = true;
      flushRequested.current = false;
      try {
        const items = await loadOutbox();
        for (const item of items) {
          if (disposed || scope !== getLocalDraftScope()) break;
          setSending(item.id); setProgress("");
          try {
            const message = await sendSharedOutboxItem(item, (sent, total) => {
              if (!disposed) setProgress(total ? `附件 ${Math.floor(sent * 100 / total)}%` : "正在完成附件…");
            });
            if (disposed || scope !== getLocalDraftScope()) break;
            realtime.current?.send(message);
            await removeSharedSpaceOutbox(scope, item.id);
            if (disposed || scope !== getLocalDraftScope()) break;
            setMessages((current) => mergeMessages(current, [message]));
            setError(""); setNotice("已保存到 Bridge，接收设备上线后会同步。");
            await loadOutbox();
          } catch (cause) {
            if (!disposed && !(cause instanceof DOMException && cause.name === "AbortError")) setError(`${cause instanceof Error ? cause.message : "发送失败。"} 待发送内容已保留，可稍后重试。`);
            break;
          }
        }
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : "无法读取待发送内容。");
      } finally {
        flushing.current = false;
        if (!disposed) { setSending(""); setProgress(""); }
        if (flushRequested.current) {
          flushRequested.current = false;
          queueMicrotask(() => flushRef.current());
        }
      }
    };
    flushRef.current = () => { void flush(); };
    void loadOutbox().catch((cause: unknown) => { if (!disposed) setError(cause instanceof Error ? cause.message : "本机存储不可用。"); });
    const runtime = new SharedSpaceRealtime(scope, {
      onState: (state) => { applyState(state); },
      onStatus: (status) => {
        if (disposed) return;
        setConnection(status);
        if (status === "connected") {
          void refreshLoadedHistory();
          window.setTimeout(() => { if (!disposed) void flush(); }, 600);
        }
      },
      onPeers: (next) => {
        if (disposed) return;
        setPeers(next);
        const key = JSON.stringify(next.map((peer) => [peer.id, peer.deviceId, peer.name]).sort((a, b) => a[0]!.localeCompare(b[0]!)));
        if (key !== rosterKey) { rosterKey = key; refresh(); }
      },
      onUpdate: (id) => {
        if (disposed) return;
        // Refresh the specific message as well: it may be older than the latest page.
        void readSharedMessage(scope, id).then((message) => {
          if (!disposed && scope === getLocalDraftScope()) setMessages((current) =>
            current.some((item) => item.id === message.id) ? mergeMessages(current, [message]) : current);
        }).catch(() => { /* The page refresh below remains the fallback. */ });
        window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(refresh, 650);
      },
      onDirect: (direct) => {
        if (disposed) return;
        window.clearTimeout(refreshTimer);
        void verifySharedDirectMessage(scope, direct).then((message) => {
          if (disposed || scope !== getLocalDraftScope()) return;
          setMessages((current) => mergeMessages(current, [message]));
          if (meRef.current) acknowledge([message], meRef.current.id);
        }).catch(() => { if (!disposed) refresh(); });
      },
      onReceipt: () => { if (!disposed) refresh(); },
    });
    realtime.current = runtime;
    runtime.start();
    const resume = (): void => { if (document.visibilityState === "visible") { runtime.retry(); void flush(); } };
    window.addEventListener("online", resume);
    window.addEventListener(MOBILE_RESUME_EVENT, resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      disposed = true;
      window.clearTimeout(refreshTimer);
      runtime.stop();
      if (realtime.current === runtime) realtime.current = null;
      window.removeEventListener("online", resume);
      window.removeEventListener(MOBILE_RESUME_EVENT, resume);
      document.removeEventListener("visibilitychange", resume);
      flushRef.current = () => {}; refreshRef.current = () => {};
    };
  }, [scope]);

  useLayoutEffect(() => {
    const list = messageList.current;
    if (!list) return;
    if (restoreScroll.current) {
      list.scrollTop = restoreScroll.current.top + list.scrollHeight - restoreScroll.current.height;
      restoreScroll.current = null;
    } else if (followLatest.current) list.scrollTop = list.scrollHeight;
  }, [messages]);

  const updateText = (value: string): void => {
    setText(value);
    const key = scopedStorageKey("shared-space-draft", "", scope);
    try { if (key) window.localStorage.setItem(key, value); } catch { /* The explicit send still reports storage errors. */ }
  };

  const pasteImages = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const clipboard = event.clipboardData;
    let images = Array.from(clipboard.files).filter((file) => file.type.startsWith("image/"));
    if (!images.length) {
      images = Array.from(clipboard.items)
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
    }
    if (!images.length) return;
    setFiles((current) => [...current, ...images.map((file) => {
      if (file.name.trim()) return file;
      const extension = file.type.slice("image/".length).replace(/[^a-z0-9]/gi, "") || "png";
      return new File([file], `clipboard-image.${extension}`, { type: file.type, lastModified: file.lastModified });
    })]);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!scope || queueingRef.current || (!text.trim() && files.length === 0)) return;
    if (new TextEncoder().encode(text).byteLength > 64 * 1024) { setError("文字不能超过 64 KiB，请拆分后发送。"); return; }
    queueingRef.current = true; setQueueing(true);
    try {
      const timestamp = Date.now();
      const items: SharedSpaceOutboxItem[] = files.length ? files.map((file, index) => ({
        id: newId(), scope, recipientId: recipient || null, text: index === 0 ? text : "", createdAt: timestamp + index,
        file, fileName: file.name, fileMime: file.type || "application/octet-stream",
      })) : [{ id: newId(), scope, recipientId: recipient || null, text, createdAt: timestamp, file: null, fileName: null, fileMime: null }];
      await saveSharedSpaceOutboxBatch(items);
      if (scope !== getLocalDraftScope()) return;
      setText(""); setFiles([]); setError(""); setNotice("已保存到本机发送队列。");
      const key = scopedStorageKey("shared-space-draft", "", scope);
      try { if (key) window.localStorage.removeItem(key); } catch { /* Queue remains durable. */ }
      if (fileInput.current) fileInput.current.value = "";
      setOutbox(await listSharedSpaceOutbox(scope));
      flushRef.current();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法保存待发送内容，请检查本机空间。"); }
    finally { queueingRef.current = false; setQueueing(false); }
  };

  const loadOlder = async (): Promise<void> => {
    if (!scope || !messages.length || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const result = await readOlderSharedMessages(scope, messages[0]!.seq);
      if (scope !== getLocalDraftScope()) return;
      if (messageList.current && result.messages.length) restoreScroll.current = { height: messageList.current.scrollHeight, top: messageList.current.scrollTop };
      setMessages((current) => mergeMessages(current, result.messages));
      if (result.messages.length < 100) setHasOlder(false);
      const ids = result.messages.filter((message) => message.senderId !== meRef.current?.id && message.deliveredAt === null).map((message) => message.id);
      if (ids.length) await acknowledgeSharedMessages(scope, ids);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "加载历史失败。"); }
    finally { setLoadingOlder(false); }
  };

  const selectTarget = async (items: SharedSpaceMessage[]): Promise<void> => {
    if (!scope || !items.length) return;
    setTargetMessages(items); setTargetBusy(true); setTargetId(""); setTargets([]); setError("");
    try { setTargets(await readSessions(scope)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "无法读取 Session 列表。"); }
    finally { setTargetBusy(false); }
  };
  const importToSession = async (): Promise<void> => {
    if (!scope || !targetMessages?.length || !targetId) return;
    const target = targets.find((item) => item.id === targetId);
    if (!target) return;
    setTargetBusy(true); setError("");
    try {
      const current = await readSessions(scope);
      if (!current.some((item) => item.id === target.id && item.createdAt === target.createdAt)) throw new Error("目标 Session 已结束或重建，请重新选择。");
      navigate(`/tmux-dashboard?session=${encodeURIComponent(target.id)}`, { state: { sessionFileForward: {
        id: `shared-${newId()}`, sessionId: target.id, sessionCreatedAt: target.createdAt, text: "", sharedSpaceMessageIds: targetMessages.map((item) => item.id), scope,
      } } });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法加入目标草稿。"); }
    finally { setTargetBusy(false); }
  };

  const editMessage = async (message: SharedSpaceMessage, nextText: string, revision: number): Promise<void> => {
    if (!scope) throw new Error("设备授权已失效，请重新进入共享空间。");
    try {
      const updated = await editSharedMessage(scope, message.id, nextText, revision);
      if (scope !== getLocalDraftScope()) return;
      setMessages((current) => mergeMessages(current, [updated]));
      setError("");
    } catch (cause) {
      // Keep the user's draft while refreshing the current revision after a conflict.
      try {
        const latest = await readSharedMessage(scope, message.id);
        if (scope === getLocalDraftScope()) setMessages((current) => mergeMessages(current, [latest]));
      } catch { /* Preserve the original error. */ }
      throw cause;
    }
  };
  const setHidden = async (message: SharedSpaceMessage, hidden: boolean): Promise<void> => {
    if (!scope) throw new Error("设备授权已失效，请重新进入共享空间。");
    const updated = await setSharedMessageHidden(scope, message.id, hidden);
    if (scope !== getLocalDraftScope()) return;
    setMessages((current) => mergeMessages(current, [updated]));
    if (hidden) setShowHidden(false);
    setSelectedIds((current) => { const next = new Set(current); next.delete(message.id); return next; });
    setError("");
  };

  const onlineIds = new Set(peers.map((peer) => peer.deviceId));
  if (me && connection === "connected") onlineIds.add(me.id);
  const visibleMessages = showHidden ? messages : messages.filter((message) => !message.hidden);
  const selectedMessages = visibleMessages.filter((message) => selectedIds.has(message.id));
  const connectionLabel = connection === "connected" ? "空间已连接" : connection === "connecting" ? "正在连接…" : "连接已中断";
  return <main className="page-main shared-space-page" aria-label="共享空间">
    <header className="shared-space-heading">
      <span className="shared-space-hint">消息和附件通过 Bridge 中转，在线设备优先尝试直连，TURN {turnConfigured ? "已配置" : "未配置（跨网直连可能失败）"}。</span>
      <div className="shared-space-heading-actions">
        <span className={`shared-space-connection is-${connection}`} role="status" title={connectionLabel}>
          <span className="shared-space-connection-dot" aria-hidden="true" />
          <span className="shared-space-sr-only">{connectionLabel}</span>
        </span>
        <button className="shared-space-reconnect" type="button" aria-label="重连共享空间" title="重连共享空间" onClick={() => { realtime.current?.retry(); refreshRef.current(); flushRef.current(); }}>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="M20 7v5h-5" />
            <path d="M4 17v-5h5" />
            <path d="M5.6 9A7 7 0 0 1 18 6.3L20 8M4 16l2 1.7A7 7 0 0 0 18.4 15" />
          </svg>
        </button>
      </div>
    </header>
    {error ? <p className="shared-space-error" role="alert">{error}</p> : null}
    {notice ? <p className="shared-space-notice" role="status">{notice}</p> : null}
    <div className="shared-space-layout">
      <aside className="shared-space-devices"><h2>设备</h2>
        {devices.length ? <ul>{devices.map((device) => {
          const devicePeers = peers.filter((peer) => peer.deviceId === device.id);
          const path = devicePeers.some((peer) => peer.path === "direct") ? "直连" : devicePeers.some((peer) => peer.path === "relay") ? "中继" : devicePeers.some((peer) => peer.path === "unknown") ? "已建立连接" : "";
          const online = onlineIds.has(device.id);
          const description = `${device.name}${device.id === me?.id ? "（当前）" : ""}，${online ? `在线${path ? `，${path}` : ""}` : "离线或未打开空间"}`;
          return <li key={device.id} className={online ? "is-online" : "is-offline"} aria-label={description} title={description}>
            <span className={`shared-space-dot${online ? " is-online" : ""}`} aria-hidden="true" />
            {path === "直连" ? <span className="shared-space-direct" aria-hidden="true">⚡</span> : null}
            <span className="shared-space-device-name">{device.name}{device.id === me?.id ? "（当前）" : ""}</span>
          </li>;
        })}</ul> : <p className="muted">尚无可用设备。</p>}
        {devices.length > 0 && !devices.some((device) => onlineIds.has(device.id)) ? <p className="shared-space-no-online muted">暂无在线设备</p> : null}
      </aside>
      <section className="shared-space-conversation" aria-label="共享消息">
        <div className="shared-space-toolbar">
          {selecting ? <><span role="status">已选 {selectedMessages.length} 条</span>
            <button type="button" className="shared-space-icon-button" aria-label="全选已加载消息" title="全选已加载消息" onClick={() => setSelectedIds(new Set(visibleMessages.map((message) => message.id)))}><SpaceIcon name="selectAll" /></button>
            <button type="button" className="shared-space-icon-button" aria-label="取消多选" title="取消多选" onClick={() => { setSelecting(false); setSelectedIds(new Set()); }}><SpaceIcon name="cancel" /></button>
            <button type="button" className="primary shared-space-icon-button" aria-label="将所选消息加入 Session 草稿" title="将所选消息加入 Session 草稿" disabled={!selectedMessages.length} onClick={() => void selectTarget(selectedMessages)}><SpaceIcon name="draft" /></button></>
            : <><span>消息</span><button type="button" className="shared-space-icon-button" aria-label={showHidden ? "不显示已隐藏消息" : "显示已隐藏消息"} title={showHidden ? "不显示已隐藏消息" : "显示已隐藏消息"} aria-pressed={showHidden} onClick={() => setShowHidden((value) => !value)}><SpaceIcon name={showHidden ? "hide" : "show"} /></button>
              <button type="button" className="shared-space-icon-button" aria-label="多选消息" title="多选消息" disabled={!visibleMessages.length} onClick={() => setSelecting(true)}><SpaceIcon name="select" /></button></>}
        </div>
        <div ref={messageList} className="shared-space-message-list" onScroll={(event) => {
          const list = event.currentTarget;
          followLatest.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
        }}>
          {hasOlder && messages.length >= 100 ? <button type="button" className="shared-space-more" disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? "正在加载…" : "加载更早消息"}</button> : null}
          {visibleMessages.length ? visibleMessages.map((message) => <SharedSpaceMessageCard key={message.id} message={message} mine={message.senderId === me?.id} scope={scope} devices={devices}
            selecting={selecting} selected={selectedIds.has(message.id)} onSelect={(checked) => setSelectedIds((current) => { const next = new Set(current); if (checked) next.add(message.id); else next.delete(message.id); return next; })}
            onImport={() => void selectTarget([message])} onStartEdit={() => setEditingMessage(message)}
            onSetHidden={(hidden) => setHidden(message, hidden)} onError={setError} />) : <div className="shared-space-empty"><strong>{messages.length ? "暂无可见消息" : "从一条消息开始"}</strong><span>{messages.length ? "可通过上方图标显示已隐藏消息。" : "发送文字、链接或附件，其他设备上线后会在这里看到。"}</span></div>}
        </div>
        {outbox.length ? <section className="shared-space-outbox" aria-label="待发送队列"><div><strong>待发送 {outbox.length} 项</strong><button type="button" onClick={() => flushRef.current()} disabled={!!sending}>重试</button></div>
          <ul>{outbox.map((item) => <li key={item.id}><span>{item.fileName || item.text.slice(0, 48) || "消息"}{sending === item.id ? ` · 正在发送 ${progress}` : " · 等待重试"}</span>
            <button type="button" disabled={!!sending} onClick={() => { if (!flushing.current && scope) void removeSharedSpaceOutbox(scope, item.id).then(() => listSharedSpaceOutbox(scope)).then(setOutbox).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "无法移除待发送内容。")); }}>移除</button></li>)}</ul>
        </section> : null}
        <form className="shared-space-compose" onSubmit={(event) => void submit(event)}>
          <div className="shared-space-compose-top"><label>发送给 <select value={recipient} disabled={queueing} onChange={(event) => setRecipient(event.target.value)} aria-label="发送目标"><option value="">所有设备</option>{devices.filter((device) => device.id !== me?.id).map((device) => <option key={device.id} value={device.id}>{device.name}</option>)}</select></label>
            <label className="shared-space-file-picker shared-space-icon-button" title="添加附件"><SpaceIcon name="attachment" /><input ref={fileInput} aria-label="添加附件" type="file" multiple disabled={queueing} onChange={(event) => { const selected = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; setFiles((current) => [...current, ...selected]); }} /></label></div>
          <textarea aria-label="共享内容" placeholder="输入文字、粘贴链接或图片…" disabled={queueing} value={text} onChange={(event) => updateText(event.target.value)} onPaste={pasteImages} />
          {files.length ? <ul className="shared-space-selected">{files.map((file, index) => <SelectedAttachment key={`${file.name}:${file.lastModified}:${index}`} file={file} disabled={queueing} onRemove={() => setFiles((current) => current.filter((_, itemIndex) => itemIndex !== index))} />)}</ul> : null}
          <div className="shared-space-compose-bottom"><small>接收方离线时保留，重新上线后同步。</small><button type="submit" className="primary" disabled={!scope || queueing || (!text.trim() && files.length === 0)}>{queueing ? "正在保存…" : "发送"}</button></div>
        </form>
      </section>
    </div>
    {targetMessages ? <div className="shared-space-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !targetBusy) setTargetMessages(null); }}>
      <section className="shared-space-modal" role="dialog" aria-modal="true" aria-label="加入 Session 草稿"><h2>加入 Session 草稿</h2><p>将 {targetMessages.length} 条消息加入目标草稿，不会自动发送。</p>
        {error ? <p className="shared-space-error" role="alert">{error}</p> : null}
        <label>目标 Session<select aria-label="目标 Session" value={targetId} onChange={(event) => setTargetId(event.target.value)} disabled={targetBusy}><option value="">请选择</option>{targets.map((target) => <option key={`${target.id}:${target.createdAt}`} value={target.id}>{target.name}</option>)}</select></label>
        {!targetBusy && !targets.length ? <p className="muted">没有可用的 Session。</p> : null}
        <div className="shared-space-modal-actions"><button type="button" disabled={targetBusy} onClick={() => setTargetMessages(null)}>取消</button><button className="primary shared-space-icon-button" type="button" disabled={targetBusy || !targetId} aria-label={targetBusy ? "正在确认" : "加入草稿"} title={targetBusy ? "正在确认" : "加入草稿"} onClick={() => void importToSession()}><SpaceIcon name="draft" /></button></div>
      </section></div> : null}
    {editingMessage ? <MessageEditDialog message={editingMessage} onEdit={(nextText, revision) => editMessage(editingMessage, nextText, revision)} onClose={() => setEditingMessage(null)} /> : null}
  </main>;
}

type SpaceIconName = "copy" | "draft" | "attachment" | "download" | "edit" | "hide" | "show" | "save" | "cancel" | "select" | "selectAll" | "check";
function SpaceIcon({ name }: { name: SpaceIconName }): ReactElement {
  const paths: Record<SpaceIconName, ReactElement> = {
    copy: <><rect x="8" y="8" width="11" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2" /></>,
    draft: <><path d="M5 4h10l4 4v12H5zM15 4v4h4M8 12h8M8 16h5" /><path d="M18 13v6M15 16h6" /></>,
    attachment: <path d="m8 12 6.5-6.5a3 3 0 0 1 4.2 4.2l-8.5 8.5a4.5 4.5 0 0 1-6.4-6.4l8-8M7 14l7-7" />,
    download: <><path d="M12 3v12m-4-4 4 4 4-4M5 17v3h14v-3" /></>,
    edit: <><path d="m4 20 4-.8L19 8.2 15.8 5 4.8 16zM14.5 6.3l3.2 3.2" /></>,
    hide: <><path d="M3 3l18 18M10.7 10.7a2 2 0 0 0 2.6 2.6M9.3 5.3A10.4 10.4 0 0 1 12 5c4.7 0 8 4 9 7a11.8 11.8 0 0 1-3 4M6.2 6.3A12.3 12.3 0 0 0 3 12c1 3 4.3 7 9 7a10 10 0 0 0 3-.5" /></>,
    show: <><path d="M3 12c1-3 4.3-7 9-7s8 4 9 7c-1 3-4.3 7-9 7s-8-4-9-7z" /><circle cx="12" cy="12" r="2.5" /></>,
    save: <><path d="M5 4h12l2 2v14H5zM8 4v6h8V4M8 20v-6h8v6" /></>,
    cancel: <path d="M5 5l14 14M19 5 5 19" />,
    select: <><rect x="4" y="4" width="16" height="16" rx="2" /><path d="m8 12 2.5 2.5L16 9" /></>,
    selectAll: <><path d="M4 11V4h7M13 4h7v7M20 13v7h-7M11 20H4v-7" /><path d="m8 12 2.5 2.5L16 9" /></>,
    check: <path d="m5 12 4 4L19 6" />,
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}

function MessageEditDialog({ message, onEdit, onClose }: {
  message: SharedSpaceMessage; onEdit: (text: string, revision: number) => Promise<void>; onClose: () => void;
}): ReactElement {
  const [text, setText] = useState(message.text);
  const [revision] = useState(message.revision ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stateRef = useRef({ busy, onClose });
  stateRef.current = { busy, onClose };

  useEffect(() => {
    const previous = document.activeElement;
    inputRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation();
        if (!stateRef.current.busy) stateRef.current.onClose();
      } else if (event.key === "Tab") {
        const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("textarea:not(:disabled), button:not(:disabled)") ?? []);
        if (!controls.length) { event.preventDefault(); return; }
        const first = controls[0]!, last = controls[controls.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault(); first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const save = async (): Promise<void> => {
    if (!text.trim()) { setError("文字消息不能为空。"); return; }
    if (new TextEncoder().encode(text).byteLength > 64 * 1024) { setError("文字不能超过 64 KiB，请拆分后发送。"); return; }
    setBusy(true); setError("");
    try { await onEdit(text, revision); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "编辑消息失败。"); }
    finally { setBusy(false); }
  };

  return createPortal(<div className="shared-space-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section ref={dialogRef} className="shared-space-modal shared-space-edit-modal" role="dialog" aria-modal="true" aria-label="编辑消息">
      <h2>编辑消息</h2>
      <textarea ref={inputRef} aria-label="编辑消息内容" value={text} disabled={busy} onChange={(event) => setText(event.target.value)} />
      {error ? <p className="shared-space-error" role="alert">{error}</p> : null}
      <div className="shared-space-modal-actions">
        <button className="shared-space-icon-button" type="button" aria-label="取消编辑" title="取消编辑" disabled={busy} onClick={onClose}><SpaceIcon name="cancel" /></button>
        <button className="primary shared-space-icon-button" type="button" aria-label="保存编辑" title="保存编辑" disabled={busy} onClick={() => void save()}><SpaceIcon name="save" /></button>
      </div>
    </section>
  </div>, document.body);
}

function isPreviewableImage(type: string): boolean {
  return /^(image\/png|image\/jpeg|image\/gif|image\/webp|image\/avif)$/i.test(type);
}

function ImageDialog({ url, name, onClose }: { url: string; name: string; onClose: () => void }): ReactElement {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCloseRef.current(); }
      else if (event.key === "Tab") { event.preventDefault(); closeRef.current?.focus(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <div className="shared-space-image-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="shared-space-image-dialog" role="dialog" aria-modal="true" aria-label={`预览 ${name}`}>
      <header><span>图片预览</span><button ref={closeRef} type="button" onClick={onClose} aria-label="关闭图片预览">×</button></header>
      <img src={url} alt={name} />
    </section>
  </div>;
}

function SelectedAttachment({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }): ReactElement {
  const [url, setUrl] = useState("");
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!isPreviewableImage(file.type)) return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => { URL.revokeObjectURL(objectUrl); };
  }, [file]);
  return <li>
    {url ? <button className="shared-space-selected-thumbnail" type="button" onClick={() => setOpen(true)} aria-label={`预览 ${file.name}`}><img src={url} alt="" /></button> : <span className="shared-space-file-icon" aria-hidden="true">▤</span>}
    <span className="shared-space-selected-name" title={file.type.startsWith("image/") ? undefined : file.name}>{file.type.startsWith("image/") ? null : file.name}<small>{formatSize(file.size)}</small></span>
    <button type="button" disabled={disabled} onClick={onRemove} aria-label={`移除 ${file.name}`}>×</button>
    {open && url ? <ImageDialog url={url} name={file.name} onClose={() => setOpen(false)} /> : null}
  </li>;
}

function SharedImage({ scope, message }: { scope: string | null; message: SharedSpaceMessage }): ReactElement {
  const [preview, setPreview] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const placeholder = useRef<HTMLButtonElement>(null);
  const attachment = message.attachment!;
  useEffect(() => {
    if (!scope || !placeholder.current) return;
    const controller = new AbortController();
    let url = "";
    let started = false;
    setPreview(""); setFailed(false);
    const load = (): void => {
      if (started) return;
      started = true;
      void readSharedAttachment(scope, message.id, controller.signal).then((blob) => {
        if (controller.signal.aborted || scope !== getLocalDraftScope()) return;
        url = URL.createObjectURL(new Blob([blob], { type: attachment.mime }));
        setPreview(url);
      }).catch((cause: unknown) => { if (!controller.signal.aborted) { setFailed(true); if (cause instanceof DOMException && cause.name === "AbortError") return; } });
    };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer?.disconnect(); load(); }
    }, { rootMargin: "180px" });
    if (observer) observer.observe(placeholder.current); else load();
    return () => { observer?.disconnect(); controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [scope, message.id, attachment.mime, attempt]);
  return <>
    <button ref={placeholder} className="shared-space-thumbnail" type="button" aria-label={`预览 ${attachment.name}`}
      onClick={() => { if (preview && !failed) setOpen(true); else if (failed) setAttempt((value) => value + 1); }}>
      {preview && !failed ? <img src={preview} alt={attachment.name} onError={() => setFailed(true)} /> : <span>{failed ? "加载失败，点击重试" : "正在加载图片…"}</span>}
    </button>
    {open && preview && !failed ? <ImageDialog url={preview} name={attachment.name} onClose={() => setOpen(false)} /> : null}
  </>;
}

function SharedSpaceMessageCard({ message, mine, scope, devices, selecting, selected, onSelect, onImport, onStartEdit, onSetHidden, onError }: {
  message: SharedSpaceMessage; mine: boolean; scope: string | null; devices: SharedSpaceDevice[]; selecting: boolean; selected: boolean;
  onSelect: (selected: boolean) => void; onImport: () => void; onStartEdit: () => void;
  onSetHidden: (hidden: boolean) => Promise<void>; onError: (message: string) => void;
}): ReactElement {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const toggleHidden = async (): Promise<void> => {
    setBusy(true);
    try { await onSetHidden(!message.hidden); }
    catch (cause) { onError(cause instanceof Error ? cause.message : "修改消息显示状态失败。"); }
    finally { setBusy(false); }
  };
  const attachment = message.attachment;
  const download = async (): Promise<void> => {
    if (!attachment) return;
    const path = `/api/shared-space/messages/${encodeURIComponent(message.id)}/content`;
    try {
      if (isMobileApp()) await downloadBridgeFile(path, attachment.name);
      else { const anchor = document.createElement("a"); anchor.href = path; anchor.download = attachment.name; document.body.append(anchor); anchor.click(); anchor.remove(); }
    } catch (cause) { onError(cause instanceof Error ? cause.message : "下载附件失败。"); }
  };
  const copy = async (): Promise<void> => {
    try {
      let done = false;
      if (isMobileApp()) { await copyMobileText(message.text); done = true; }
      else if (navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(message.text); done = true; } catch { /* Try the selection fallback. */ }
      }
      if (!done) {
        const field = document.createElement("textarea");
        field.value = message.text; field.readOnly = true;
        field.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;font-size:16px";
        document.body.append(field); field.select();
        try { if (!document.execCommand("copy")) throw new Error("当前浏览器无法复制，请手动选择文字。"); }
        finally { field.remove(); }
      }
      setCopied(true); window.setTimeout(() => setCopied(false), 2_000);
    } catch (cause) { onError(cause instanceof Error ? cause.message : "复制失败，请手动选择文字。"); }
  };
  const targetName = message.recipientId ? devices.find((device) => device.id === message.recipientId)?.name || "指定设备" : "所有设备";
  const delivery = mine ? (message.delivery.total ? `已送达 ${message.delivery.delivered}/${message.delivery.total}` : "已保存到 Bridge") : "已收到";
  return <article className={`shared-space-message${mine ? " is-mine" : ""}${selected ? " is-selected" : ""}${message.hidden ? " is-hidden" : ""}`}>
    {selecting ? <label className="shared-space-message-check"><input type="checkbox" checked={selected} onChange={(event) => onSelect(event.target.checked)} aria-label={`选择 ${message.senderName} 的消息`} /></label> : null}
    <div className="shared-space-message-main">
      <header><strong>{message.senderName}</strong><span>→ {targetName}</span><time title={new Date(message.createdAt).toLocaleString("zh-CN", { hour12: false })}>{formatMessageTime(message.createdAt)}</time><small className="shared-space-delivery">{delivery}</small>{message.editedAt ? <small>已编辑</small> : null}{message.hidden ? <small>已隐藏</small> : null}
        {!selecting ? <span className="shared-space-message-actions">{message.text ? <><button className="shared-space-icon-button" type="button" aria-label={copied ? "已复制" : "复制消息"} title={copied ? "已复制" : "复制消息"} onClick={() => void copy()}><SpaceIcon name={copied ? "check" : "copy"} /></button>
          <button className="shared-space-icon-button" type="button" aria-label="编辑消息" title="编辑消息" onClick={onStartEdit}><SpaceIcon name="edit" /></button></> : null}
          <button className="shared-space-icon-button" type="button" onClick={onImport} aria-label="加入 Session 草稿" title="加入 Session 草稿"><SpaceIcon name="draft" /></button>
          <button className="shared-space-icon-button" type="button" disabled={busy} onClick={() => void toggleHidden()} aria-label={message.hidden ? "恢复显示消息" : "隐藏消息"} title={message.hidden ? "恢复显示消息" : "隐藏消息"}><SpaceIcon name={message.hidden ? "show" : "hide"} /></button></span> : null}
      </header>
      {message.text ? <p className="shared-space-text">{message.text.split(/(https?:\/\/[^\s<>]+)/g).map((part, index) => /^https?:\/\//.test(part) ? <a key={index} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part)}</p> : null}
      {attachment ? <div className="shared-space-attachment">
        {isPreviewableImage(attachment.mime) ? <SharedImage scope={scope} message={message} /> : <span className="shared-space-file-icon" aria-hidden="true">▤</span>}
        <span className="shared-space-attachment-name" title={attachment.mime.startsWith("image/") ? undefined : attachment.name}>{attachment.mime.startsWith("image/") ? null : attachment.name}<small>{formatSize(attachment.size)}</small></span>
        <button className="shared-space-icon-button" type="button" aria-label="下载附件" title="下载附件" onClick={() => void download()}><SpaceIcon name="download" /></button>
      </div> : null}
    </div>
  </article>;
}
function formatMessageTime(timestamp: number): string {
  const date = new Date(timestamp), now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return date.toLocaleString("zh-CN", sameDay ? { hour: "2-digit", minute: "2-digit", hour12: false } : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}
function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}
