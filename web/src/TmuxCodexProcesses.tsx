import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { getActionToken } from "./api.js";
import "./tmux-codex-processes.css";

type ProcessPane = {
  sessionId: string;
  sessionCreatedAt: number;
  sessionName: string;
  windowIndex: number;
  paneId: string;
  cwd: string;
};

type ProcessChild = { pid: number; parentPid: number; name: string; memoryBytes: number | null; memoryMetric: "footprint" | "rss" };
type CodexProcess = {
  pid: number;
  parentPid: number;
  name: string;
  kind: "tmux" | "app-server" | "app" | "other";
  startedAt: string;
  startedAtMs: number | null;
  cpuPercent: number;
  memoryBytes: number | null;
  memoryMetric: "footprint" | "rss";
  session: ProcessPane | null;
  children: ProcessChild[];
  childrenTruncated: boolean;
  canTerminate: boolean;
  identity: string;
};
type ProcessList = { sampledAt: string; platform: string; tmuxAvailable: boolean; processes: CodexProcess[] };
type ProcessMemory = {
  sampledAt: string;
  footprintBytes: number | null;
  peakBytes: number | null;
  compressedOrSwappedBytes: number | null;
  categories: Array<{ name: string; dirtyBytes: number; compressedOrSwappedBytes: number }>;
};

const KIND_LABEL: Record<CodexProcess["kind"], string> = {
  tmux: "tmux", "app-server": "app-server", app: "Codex App", other: "其他 / 未知",
};
const CATEGORY_LABEL: Record<string, string> = {
  MALLOC_SMALL: "堆：小对象", MALLOC_LARGE: "堆：大对象", MALLOC_TINY: "堆：微小对象",
  MALLOC_NANO: "堆：极小对象", "MALLOC metadata": "堆：元数据", stack: "线程栈",
};

async function processRequest<T>(path: string, body?: object): Promise<T> {
  const headers = new Headers();
  if (body) {
    headers.set("Content-Type", "application/json");
    headers.set("X-Bridge-Action-Token", await getActionToken());
  }
  const response = await fetch(`/tmux-dashboard/api/codex-processes${path}`, {
    method: body ? "POST" : "GET", headers, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || `请求失败（${response.status}）。`);
  return payload;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "未知";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function elapsed(startedAtMs: number | null, sampledAt: string): string {
  if (startedAtMs === null) return "运行时长未知";
  const minutes = Math.max(0, Math.floor((Date.parse(sampledAt) - startedAtMs) / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  return days ? `运行 ${days} 天 ${hours} 小时` : hours ? `运行 ${hours} 小时 ${minutes % 60} 分钟` : `运行 ${minutes} 分钟`;
}

export function TmuxCodexProcesses({ onClose, onOpenSession }: {
  onClose: () => void;
  onOpenSession: (pane: ProcessPane) => void;
}): ReactElement {
  const [data, setData] = useState<ProcessList | null>(null);
  const [filter, setFilter] = useState<"all" | CodexProcess["kind"]>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [memory, setMemory] = useState<Record<number, { identity: string; value: ProcessMemory }>>({});
  const [expandedChildren, setExpandedChildren] = useState<Record<number, string>>({});
  const pending = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);

  const refresh = useCallback(async (force = false): Promise<void> => {
    if (pending.current) {
      await pending.current;
      if (!force || !mounted.current) return;
    }
    const request = (async (): Promise<void> => {
      setLoading(true);
      try {
        const result = await processRequest<ProcessList>("");
        if (mounted.current) { setData(result); setError(""); }
      } catch (failure) {
        if (mounted.current) setError(failure instanceof Error ? failure.message : "读取进程失败。");
      } finally { if (mounted.current) setLoading(false); }
    })();
    pending.current = request;
    try { await request; }
    finally { if (pending.current === request) pending.current = null; }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 20_000);
    const onVisible = (): void => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { mounted.current = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  const processes = useMemo(() => (data?.processes ?? []).filter((item) => {
    if (filter !== "all" && item.kind !== filter) return false;
    const term = query.trim().toLowerCase();
    return !term || [String(item.pid), item.name, item.session?.sessionName, item.session?.cwd].some((value) => value?.toLowerCase().includes(term));
  }), [data, filter, query]);

  const inspectMemory = async (item: CodexProcess): Promise<void> => {
    if (memory[item.pid]?.identity === item.identity) {
      setMemory((previous) => { const next = { ...previous }; delete next[item.pid]; return next; });
      return;
    }
    setBusy(item.pid); setError(""); setNotice("");
    try {
      const value = await processRequest<ProcessMemory>(`/${item.pid}/memory`, { identity: item.identity });
      if (mounted.current) setMemory((previous) => ({ ...previous, [item.pid]: { identity: item.identity, value } }));
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : "读取内存构成失败。"); }
    finally { if (mounted.current) setBusy(null); }
  };

  const terminate = async (item: CodexProcess): Promise<void> => {
    if (!item.canTerminate || !item.session) return;
    if (!window.confirm(`结束 PID ${item.pid}（${item.session.sessionName}，窗口 ${item.session.windowIndex}，${item.session.paneId}）？\n\n可能中断正在运行的任务。仅向此进程发送 SIGTERM，不会自动结束其他进程；如果它是窗格根进程，窗格也可能关闭。`)) return;
    setBusy(item.pid); setError(""); setNotice("");
    try {
      const result = await processRequest<{ status: "exited" | "signal-sent" }>(`/${item.pid}/terminate`, { identity: item.identity });
      if (mounted.current) {
        setNotice(result.status === "exited" ? `PID ${item.pid} 已退出；子进程是否退出请另行核对。` : `已向 PID ${item.pid} 发送信号，退出尚未确认，请刷新检查。`);
        await refresh(true);
      }
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : "结束进程失败。"); }
    finally { if (mounted.current) setBusy(null); }
  };

  return (
    <div className="codex-process-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="codex-process-dialog" role="dialog" aria-modal="true" aria-labelledby="codex-process-title">
        <header className="codex-process-header">
          <div><h2 id="codex-process-title">Codex 进程管理</h2><p>本机进程 · 任务忙闲状态未知 · 不会自动结束</p></div>
          <button type="button" onClick={onClose} aria-label="关闭进程管理">×</button>
        </header>
        <div className="codex-process-controls">
          <input type="search" aria-label="搜索 Codex 进程" placeholder="搜索 PID、Session 或目录" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="进程来源" value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
            <option value="all">全部来源</option><option value="tmux">tmux</option><option value="app-server">app-server</option>
            <option value="app">Codex App</option><option value="other">其他 / 未知</option>
          </select>
          <button className="codex-process-icon" type="button" onClick={() => void refresh()} disabled={loading} aria-busy={loading} aria-label={loading ? "正在刷新进程" : "刷新进程"} title={loading ? "正在刷新进程" : "刷新进程"}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M5.6 9A7 7 0 0 1 18 6.3L20 8M4 16l2 1.7A7 7 0 0 0 18.4 15" /></svg>
          </button>
        </div>
        <p className="codex-process-note">{data ? `${processes.length} / ${data.processes.length} 个进程 · 更新于 ${new Date(data.sampledAt).toLocaleTimeString()}` : "正在读取进程…"} · 系统占用与 RSS 口径不同</p>
        {data && !data.tmuxAvailable ? <p className="codex-process-warning">无法读取 tmux，请检查权限；进程关联和结束操作暂不可用。</p> : null}
        {error ? <p className="codex-process-warning" role="alert">{error}</p> : null}
        {notice ? <p className="codex-process-success" role="status">{notice}</p> : null}
        <div className="codex-process-list">
          {data && processes.length === 0 ? <p className="codex-process-empty">没有匹配的 Codex 进程。</p> : null}
          {processes.map((item) => {
            const details = memory[item.pid]?.identity === item.identity ? memory[item.pid]!.value : null;
            const childrenOpen = expandedChildren[item.pid] === item.identity;
            return <article className="codex-process-card" key={`${item.pid}:${item.startedAt}`}>
              <div className="codex-process-main">
                <div className="codex-process-card-heading"><strong>PID {item.pid}</strong><span className="codex-process-kind">{KIND_LABEL[item.kind]}</span><span>{item.name}</span></div>
                <div className="codex-process-location">{item.session ? <><strong>{item.session.sessionName}</strong><span>窗口 {item.session.windowIndex} · {item.session.paneId}</span><span className="codex-process-path" title={item.session.cwd}>{item.session.cwd}</span></> : "未关联 tmux"}</div>
                <div className="codex-process-meta">{elapsed(item.startedAtMs, data!.sampledAt)} · CPU {item.cpuPercent.toFixed(1)}% · 启动于 {item.startedAtMs === null ? item.startedAt : new Date(item.startedAtMs).toLocaleString()}</div>
              </div>
              <div className="codex-process-side">
                <strong className="codex-process-memory">{formatBytes(item.memoryBytes)}<small>{item.memoryMetric === "footprint" ? "系统占用" : "RSS"}</small></strong>
                <div className="codex-process-actions">
                  {item.session ? <button className="codex-process-icon" type="button" onClick={() => onOpenSession(item.session!)} aria-label={`打开 PID ${item.pid} 的 Session`} title="打开 Session"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 5h6v6M19 5l-9 9M19 13v5H5V5h5" /></svg></button> : null}
                  {data?.platform === "darwin" ? <button className="codex-process-icon" type="button" disabled={busy !== null} onClick={() => void inspectMemory(item)} aria-expanded={Boolean(details)} aria-label={`${details ? "收起" : "查看"} PID ${item.pid} 的内存构成`} title={details ? "收起内存构成" : "查看内存构成"}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M12 4v8l5.5 5.5M12 12h8" /></svg></button> : null}
                  {item.children.length > 0 ? <button className="codex-process-icon codex-process-children-toggle" type="button" aria-expanded={childrenOpen} aria-label={`${childrenOpen ? "收起" : "查看"} PID ${item.pid} 的子进程`} title={`${childrenOpen ? "收起" : "查看"}子进程（${item.children.length}${item.childrenTruncated ? "+" : ""}）`} onClick={() => setExpandedChildren((previous) => ({ ...previous, [item.pid]: childrenOpen ? "" : item.identity }))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14M5 8h5M5 16h5M10 6h8v4h-8zM10 14h8v4h-8z" /></svg><span>{item.children.length}{item.childrenTruncated ? "+" : ""}</span></button> : null}
                  {item.canTerminate ? <button className="codex-process-icon codex-process-terminate" type="button" disabled={busy !== null} onClick={() => void terminate(item)} aria-label={`结束 PID ${item.pid} 的进程`} title="结束进程"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" /></svg></button> : null}
                </div>
              </div>
              {details ? <div className="codex-process-breakdown">
                <div>采样于 {new Date(details.sampledAt).toLocaleTimeString()} · 系统占用 {formatBytes(details.footprintBytes)} · 历史峰值 {formatBytes(details.peakBytes)} · 压缩或换出 {formatBytes(details.compressedOrSwappedBytes)}</div>
                {details.categories.map((category) => <div key={category.name}>{CATEGORY_LABEL[category.name] ?? category.name}：{formatBytes(category.dirtyBytes)}，其中压缩或换出 {formatBytes(category.compressedOrSwappedBytes)}</div>)}
                <p>压缩或换出不等于当前驻留内存。内存分类不能单独说明具体数据来源，也不能证明内存泄漏。</p>
              </div> : null}
              {childrenOpen ? <div className="codex-process-children"><strong>子进程 {item.children.length}{item.childrenTruncated ? "+" : ""}</strong>
                {item.children.map((child) => <div key={child.pid}>PID {child.pid} · {child.name} · {formatBytes(child.memoryBytes)}（{child.memoryMetric === "footprint" ? "系统占用" : "RSS"}）</div>)}
              </div> : null}
            </article>;
          })}
        </div>
      </section>
    </div>
  );
}
