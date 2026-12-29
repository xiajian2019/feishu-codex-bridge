import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { startForegroundPolling } from "./foreground-polling.js";
import { getActionToken } from "./api.js";
import { useMobileBack } from "./use-mobile-back.js";
import "./host-processes.css";

interface ProcessRow {
  pid: number;
  parentPid: number;
  name: string;
  user: string;
  started: string;
  state: string;
  cpuPercent: number | null;
  rssBytes: number | null;
  footprintBytes: number | null;
}
interface Snapshot {
  sampledAt: string;
  hostname: string;
  platform: string;
  cpu: { totalPercent: number | null; userPercent: number | null; systemPercent: number | null; cores: number };
  memory: { totalBytes: number; usedBytes: number | null; availableBytes: number | null; wiredBytes: number | null; compressedBytes: number | null; swapUsedBytes: number | null; swapTotalBytes: number | null };
  footprintAvailable: boolean;
  fileTable?: { used: string; limit: string } | null;
  processes: ProcessRow[];
}
interface Detail {
  process: ProcessRow;
  executable: string | null;
  arguments: string | null;
  cwd: string | null;
  cpuTimeSeconds: number | null;
  virtualMemoryBytes: number | null;
  parent: { pid: number; name: string } | null;
  children: Array<{ pid: number; name: string }>;
  childrenTruncated: boolean;
  terminationIdentity: string | null;
}
type Sort = "cpu" | "footprint" | "rss";
type RowAction = "detail" | "terminate";
type HistoryPoint = { cpu: number | null; memory: number | null };

const POLL_INTERVAL_MS = 4_000;
const PAGE_SIZE = 100;

async function readJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, cache: "no-store", headers: { Accept: "application/json" } });
  const payload = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || `请求失败：${response.status}`);
  return payload;
}

function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let n = value;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit++; }
  return `${unit === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[unit]}`;
}

function percent(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value.toFixed(1)}%`;
}

export function fileTableDisplay(value: Snapshot["fileTable"]): { used: bigint; limit: bigint; percent: number; warning: boolean } | null {
  if (!value || !/^\d+$/.test(value.used) || !/^\d+$/.test(value.limit)) return null;
  const used = BigInt(value.used);
  const limit = BigInt(value.limit);
  if (limit <= 0n) return null;
  return { used, limit, percent: Number(used * 1000n / limit) / 10, warning: used * 10n >= limit * 9n };
}

function processDate(value: string): Date {
  return new Date(value.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T"));
}

function time(value: string): string {
  const date = processDate(value);
  return Number.isNaN(date.getTime()) ? value || "未知" : date.toLocaleString();
}

// The monitor derives start time from elapsed seconds, which can shift slightly between samples.
export function sameHostProcess(a: ProcessRow, b: ProcessRow): boolean {
  return a.pid === b.pid && a.parentPid === b.parentPid && a.user === b.user && a.name === b.name
    && Math.abs(processDate(a.started).getTime() - processDate(b.started).getTime()) <= 3_000;
}

function TerminateIcon(): ReactElement {
  return <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" />
  </svg>;
}

export function HostProcessList({ rows, useRss, onOpen }: {
  rows: ProcessRow[];
  useRss: boolean;
  onOpen: (item: ProcessRow, action: RowAction) => void;
}): ReactElement {
  const memoryLabel = useRss ? "RSS" : "系统内存";
  return <div className="host-process-list">
    <div className="host-process-columns" aria-hidden="true">
      <span>进程名称</span><span>PID</span><span className="host-process-user">用户</span>
      <span>CPU</span><span>{memoryLabel}</span><span>操作</span>
    </div>
    {rows.map((item) => {
      const target = `${item.name}（PID ${item.pid}）`;
      const cpu = percent(item.cpuPercent);
      const memory = bytes(useRss ? item.rssBytes : item.footprintBytes);
      return <div className="host-process-row" key={item.pid}>
        <button type="button" className="host-process-open" title={`${target} · ${item.user}`} aria-haspopup="dialog"
          aria-label={`查看 ${target}详情，用户 ${item.user}，CPU ${cpu}，${memoryLabel} ${memory}`}
          onClick={() => onOpen(item, "detail")}>
          <strong>{item.name}</strong><span className="host-process-pid">{item.pid}</span>
          <span className="host-process-user">{item.user}</span><span>{cpu}</span><span>{memory}</span>
        </button>
        <button type="button" className="host-process-terminate" title={`终止进程 ${target}`}
          aria-label={`终止进程 ${target}`} aria-haspopup="dialog" disabled={item.pid <= 1 || !item.started}
          onClick={() => onOpen(item, "terminate")}>
          <TerminateIcon />
        </button>
      </div>;
    })}
    {!rows.length ? <p className="host-process-empty">没有匹配的进程。</p> : null}
  </div>;
}

function Sparkline({ values, label }: { values: Array<number | null>; label: string }): ReactElement {
  const points = values.map((value, index) => {
    if (value === null || !Number.isFinite(value)) return null;
    const x = values.length <= 1 ? 100 : index * 100 / (values.length - 1);
    return `${x},${32 - Math.max(0, Math.min(100, value)) * 0.3}`;
  }).filter((value): value is string => value !== null).join(" ");
  return <svg className="host-sparkline" viewBox="0 0 100 34" preserveAspectRatio="none" role="img" aria-label={label}>
    <path d="M0 33 H100" className="host-sparkline-base" />
    {points ? <polyline points={points} fill="none" vectorEffect="non-scaling-stroke" /> : null}
  </svg>;
}

export function HostProcesses(): ReactElement {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<Sort>("cpu");
  const [expanded, setExpanded] = useState(false);
  const [showNote, setShowNote] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [selected, setSelected] = useState<ProcessRow | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [confirmFrom, setConfirmFrom] = useState<"list" | "detail" | null>(null);
  const confirming = confirmFrom !== null;
  const [terminating, setTerminating] = useState(false);
  const [terminateError, setTerminateError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const terminateController = useRef<AbortController | null>(null);

  useEffect(() => {
    const changed = (): void => {
      terminateController.current?.abort();
      terminateController.current = null;
      setTerminating(false); setConfirmFrom(null); setTerminateError(""); setNotice("");
      setSnapshot(null); setHistory([]); setSelected(null); setError("");
      setRevision((value) => value + 1);
    };
    window.addEventListener("bridge:mobile-connection", changed);
    return () => { terminateController.current?.abort(); window.removeEventListener("bridge:mobile-connection", changed); };
  }, []);

  useEffect(() => startForegroundPolling(async (signal) => {
    setLoading(true);
    try {
      const value = await readJson<Snapshot>("/api/system/host-processes", signal);
      if (signal.aborted) return;
      setSnapshot(value);
      setError("");
      const memory = value.memory.usedBytes === null || !value.memory.totalBytes ? null : value.memory.usedBytes / value.memory.totalBytes * 100;
      setHistory((old) => [...old, { cpu: value.cpu.totalPercent, memory }].slice(-60));
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : "读取主机进程失败。");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, POLL_INTERVAL_MS), [revision]);

  useEffect(() => {
    if (!selected) { setDetail(null); setDetailError(""); return; }
    return startForegroundPolling(async (signal) => {
      setDetailLoading(true);
      try {
        const params = new URLSearchParams({ started: selected.started });
        const value = await readJson<Detail>(`/api/system/host-processes/${selected.pid}?${params}`, signal);
        if (!signal.aborted) { setDetail(value); setDetailError(""); }
      } catch (failure) {
        if (!signal.aborted) setDetailError(failure instanceof Error ? failure.message : "读取详情失败。");
      } finally { if (!signal.aborted) setDetailLoading(false); }
      return false;
    }, POLL_INTERVAL_MS);
  }, [selected]);

  const openRow = (item: ProcessRow, action: RowAction): void => {
    setNotice(""); setTerminateError(""); setDetailError("");
    setDetail(null); setDetailLoading(true);
    setConfirmFrom(action === "terminate" ? "list" : null);
    setSelected(item);
  };

  const dismiss = (): void => {
    if (terminateController.current) return;
    if (confirmFrom !== "detail") {
      dialogRef.current?.close();
      setSelected(null);
    }
    setConfirmFrom(null);
    setTerminateError("");
  };
  useMobileBack(Boolean(selected), dismiss);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!selected || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [selected]);

  useEffect(() => {
    if (selected && !terminating) (confirming ? cancelRef : closeRef).current?.focus();
  }, [selected, confirming, terminating]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 5_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const selectedLive = selected && snapshot?.processes.find((item) => sameHostProcess(item, selected));
  const currentDetail = selectedLive || detail?.process || selected;
  const identity = selected && selectedLive && detail && sameHostProcess(detail.process, selected)
    && !detailError && !detailLoading ? detail.terminationIdentity : null;

  const terminate = async (): Promise<void> => {
    if (!confirming || !selected || !identity || terminateController.current) return;
    const target = selected;
    const controller = new AbortController();
    terminateController.current = controller;
    setTerminating(true); setTerminateError("");
    try {
      const token = await getActionToken(controller.signal);
      if (controller.signal.aborted) return;
      const response = await fetch(`/api/system/host-processes/${target.pid}/terminate`, {
        method: "POST", signal: controller.signal, cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Bridge-Action-Token": token },
        body: JSON.stringify({ identity }),
      });
      const payload = await response.json() as { status?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || `结束进程失败：${response.status}`);
      if (controller.signal.aborted) return;
      if (payload.status !== "signal-sent") throw new Error("未能确认信号已发送，请刷新列表核对。");
      setNotice(`已向 ${target.name}（PID ${target.pid}）发送 SIGKILL。`);
      setConfirmFrom(null); setSelected(null);
      setRevision((value) => value + 1);
    } catch (failure) {
      if (!controller.signal.aborted) setTerminateError(failure instanceof Error ? failure.message : "结束进程失败。");
    } finally {
      if (terminateController.current === controller) {
        terminateController.current = null;
        setTerminating(false);
      }
    }
  };

  const activeSort = sort === "footprint" && !snapshot?.footprintAvailable ? "rss" : sort;
  const rows = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    const items = (snapshot?.processes ?? []).filter((item) => !term ||
      [item.name, item.user, String(item.pid), String(item.parentPid)].some((value) => value.toLocaleLowerCase().includes(term)));
    const metric = (item: ProcessRow): number | null => activeSort === "cpu" ? item.cpuPercent : activeSort === "footprint" ? item.footprintBytes : item.rssBytes;
    return items.sort((a, b) => (metric(b) ?? -1) - (metric(a) ?? -1) || a.pid - b.pid);
  }, [snapshot, query, activeSort]);
  const missingFootprints = snapshot?.processes.filter((item) => item.footprintBytes === null).length ?? 0;
  const memoryPercent = snapshot && snapshot.memory.usedBytes !== null ? snapshot.memory.usedBytes / snapshot.memory.totalBytes * 100 : null;
  const fileTable = fileTableDisplay(snapshot?.fileTable);

  return <main className="page-main host-process-page">
    <header className="host-process-header">
      <div className="host-process-heading">
        <h2 className="sr-only">主机进程</h2>
        <p>{snapshot ? <><span>{snapshot.hostname} · {snapshot.platform}</span> · <time dateTime={snapshot.sampledAt} title={time(snapshot.sampledAt)}>更新于 {processDate(snapshot.sampledAt).toLocaleTimeString("zh-CN", { hour12: false })}</time></> : "查看 Bridge 所在主机的实时资源"}</p>
      </div>
      <div className="host-process-actions">
        {snapshot ? <button type="button" className="host-overview-toggle" aria-expanded={expanded} aria-controls="host-overview"
          onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起" : "资源详情"}
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg>
        </button> : null}
        <button type="button" onClick={() => setRevision((value) => value + 1)} disabled={loading} aria-label="刷新主机进程">↻</button>
      </div>
    </header>
    {fileTable?.warning ? <div className="host-file-warning" role="alert">句柄占用过高 · {percent(fileTable.percent)}</div> : null}
    {error ? <p className="host-process-error" role="alert">{error}</p> : null}
    {notice ? <p className="host-process-notice" role="status">{notice}</p> : null}
    {!snapshot && !error ? <p className="host-process-empty">正在读取主机状态…</p> : null}
    {snapshot ? <>
      <div id="host-overview" className={`host-overview${expanded ? " is-expanded" : ""}`}>
        <section className="host-stat-card" aria-label="CPU 状态">
          <div className="host-stat-title"><h2>CPU</h2><span>{snapshot.cpu.cores} 核心</span></div>
          <div className="host-stat-main">{percent(snapshot.cpu.totalPercent)}</div>
          <p>用户 {percent(snapshot.cpu.userPercent)} · 系统 {percent(snapshot.cpu.systemPercent)}</p>
          <Sparkline values={history.map((point) => point.cpu)} label="本次查看期间 CPU 占用变化" />
        </section>
        <section className="host-stat-card host-memory-card" aria-label="内存状态">
          <div className="host-stat-title"><h2>内存</h2><span>{percent(memoryPercent)}</span></div>
          <div className="host-stat-main">{bytes(snapshot.memory.usedBytes)} <small>/ {bytes(snapshot.memory.totalBytes)}</small></div>
          <p>可用 {bytes(snapshot.memory.availableBytes)} · 已压缩 {bytes(snapshot.memory.compressedBytes)} · 有线 {bytes(snapshot.memory.wiredBytes)}</p>
          <p>Swap {bytes(snapshot.memory.swapUsedBytes)} / {bytes(snapshot.memory.swapTotalBytes)}</p>
          <Sparkline values={history.map((point) => point.memory)} label="本次查看期间内存占用变化" />
        </section>
        <section className={`host-stat-card host-file-card${fileTable?.warning ? " is-warning" : ""}`} aria-label="系统句柄状态">
          <div className="host-stat-title"><h2><span>系统</span>句柄</h2><span>{fileTable ? percent(fileTable.percent) : "—"}</span></div>
          <div className="host-stat-main">{fileTable ? fileTable.used.toLocaleString("zh-CN") : "—"} <small>/ {fileTable ? fileTable.limit.toLocaleString("zh-CN") : "—"}</small></div>
          <p>{fileTable ? `系统文件表 · 剩余 ${((fileTable.limit > fileTable.used) ? fileTable.limit - fileTable.used : 0n).toLocaleString("zh-CN")}` : "系统文件表数据不可用"}</p>
          {fileTable ? <div className="host-file-progress" role="progressbar" aria-label="系统句柄使用率" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, fileTable.percent)} aria-valuetext={percent(fileTable.percent)}>
            <span style={{ width: `${Math.min(100, fileTable.percent)}%` }} />
          </div> : null}
        </section>
      </div>
      <section className="host-process-panel" aria-labelledby="host-process-list-title">
        <div className="host-process-panel-title">
          <h2 id="host-process-list-title">进程 <span>{query.trim() ? `${rows.length} / ` : ""}{snapshot.processes.length}</span></h2>
          <input type="search" value={query} onChange={(event) => { setQuery(event.target.value); setVisibleCount(PAGE_SIZE); }} placeholder="搜索名称、PID 或用户" aria-label="搜索主机进程" />
        </div>
        <div className="host-process-sorts" role="group" aria-label="进程排序">
          <span>排序</span>
          <button type="button" aria-pressed={activeSort === "cpu"} onClick={() => { setSort("cpu"); setVisibleCount(PAGE_SIZE); }}>CPU</button>
          {snapshot.footprintAvailable ? <button type="button" aria-pressed={activeSort === "footprint"} onClick={() => { setSort("footprint"); setVisibleCount(PAGE_SIZE); }}>系统内存</button> : null}
          <button type="button" aria-pressed={activeSort === "rss"} onClick={() => { setSort("rss"); setVisibleCount(PAGE_SIZE); }}>驻留内存 RSS</button>
          <button type="button" className="host-note-toggle" aria-label="指标说明" aria-expanded={showNote} aria-controls="host-process-metrics"
            onClick={() => setShowNote(!showNote)}>
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <circle cx="10" cy="10" r="8"/><path d="M10 9v5M10 6v.1" />
            </svg>
          </button>
        </div>
        <p id="host-process-metrics" className={`host-process-note${showNote ? " is-expanded" : ""}`}>{snapshot.footprintAvailable
          ? `系统内存为 macOS footprint。${missingFootprints ? `${missingFootprints} 个进程无法读取，按系统内存排序时排在末尾。` : ""}`
          : "系统内存暂不可用，进程内存按 RSS 显示。"} 单个进程使用多个核心时 CPU 可超过 100%。点击进程查看详情。</p>
        <HostProcessList rows={rows.slice(0, visibleCount)} useRss={activeSort === "rss" || !snapshot.footprintAvailable} onOpen={openRow} />
        {rows.length > visibleCount ? <button type="button" className="host-process-more" onClick={() => setVisibleCount((value) => value + PAGE_SIZE)}>显示更多（剩余 {rows.length - visibleCount}）</button> : null}
      </section>
    </> : null}
    {selected ? <dialog ref={dialogRef} className="host-detail-backdrop" role={confirming ? "alertdialog" : "dialog"}
      aria-modal="true" aria-labelledby="host-detail-title" aria-describedby={confirming ? "host-detail-target host-terminate-user host-terminate-warning" : "host-detail-target"}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onMouseDown={(event) => { if (!confirming && event.target === event.currentTarget) dismiss(); }}>
      <section className="host-detail">
        <header>
          <div><h2 id="host-detail-title">{confirming ? "确认终止进程" : "进程详情"}</h2><p id="host-detail-target">{selected.name} · PID {selected.pid}</p></div>
          <button ref={closeRef} type="button" disabled={terminating} onClick={dismiss} aria-label={confirming ? "取消终止进程" : "关闭进程详情"}>×</button>
        </header>
        {confirming ? <div className="host-terminate-confirm">
          <p id="host-terminate-user">用户 {selected.user} · 启动于 {time(selected.started)}</p>
          <p id="host-terminate-warning">将发送 <strong>SIGKILL（kill -9）</strong>强制结束此进程。未保存的数据可能丢失，子进程可能继续运行。</p>
          {terminateError ? <p className="host-process-error" role="alert">{terminateError}</p>
            : !selectedLive ? <p className="host-process-error" role="alert">进程已退出或身份已变化，请取消并刷新列表。</p>
            : detailLoading ? <p className="host-process-note" role="status">正在核对进程身份…</p>
            : !identity ? <p className="host-process-error" role="alert">{detailError || "无法确认身份或该进程受保护，暂不能终止。"}</p> : null}
          <div className="host-terminate-actions">
            <button ref={cancelRef} type="button" disabled={terminating} onClick={dismiss}>取消</button>
            <button className="danger" type="button" disabled={terminating || !identity} onClick={() => void terminate()}>{terminating ? "正在发送…" : "确认强制结束"}</button>
          </div>
        </div> : <>
        {detailLoading ? <p className="host-process-empty">正在读取详情…</p> : null}
        {detailError ? <p className="host-process-error" role="alert">{detailError}</p> : null}
        {detail && currentDetail ? <>
          {!selectedLive ? <p className="host-process-note">当前列表中已找不到该进程，数据可能已过期。</p> : null}
          <dl className="host-detail-grid">
            <div><dt>CPU</dt><dd>{percent(currentDetail.cpuPercent)}</dd></div>
            <div><dt>系统内存</dt><dd>{bytes(currentDetail.footprintBytes)}</dd></div>
            <div><dt>驻留内存 RSS</dt><dd>{bytes(currentDetail.rssBytes)}</dd></div>
            <div><dt>虚拟内存</dt><dd>{bytes(detail.virtualMemoryBytes)}</dd></div>
            <div><dt>运行用户</dt><dd>{currentDetail.user}</dd></div>
            <div><dt>状态</dt><dd>{currentDetail.state}</dd></div>
            <div><dt>启动时间</dt><dd>{time(currentDetail.started)}</dd></div>
            <div><dt>CPU 时间</dt><dd>{detail.cpuTimeSeconds === null ? "—" : `${detail.cpuTimeSeconds.toFixed(1)} 秒`}</dd></div>
            <div className="host-detail-wide"><dt>可执行文件</dt><dd>{detail.executable || "不可读取"}</dd></div>
            <div className="host-detail-wide"><dt>启动参数</dt><dd>{detail.arguments || "无或不可读取"}</dd></div>
            <div className="host-detail-wide"><dt>工作目录</dt><dd>{detail.cwd || "不可读取"}</dd></div>
            <div className="host-detail-wide"><dt>父进程</dt><dd>{detail.parent ? `${detail.parent.name} · PID ${detail.parent.pid}` : `PID ${currentDetail.parentPid} · 不可读取`}</dd></div>
            <div className="host-detail-wide"><dt>子进程</dt><dd>{detail.children.length ? detail.children.map((child) => `${child.name}（${child.pid}）`).join("、") + (detail.childrenTruncated ? " …" : "") : "无或不可读取"}</dd></div>
          </dl>
          <p className="host-process-note">系统内存与 RSS 口径不同；启动参数中的常见敏感字段会被隐藏。</p>
          <div className="host-detail-actions">
            {selectedLive && !identity && !detailLoading && !detailError ? <p className="host-process-note">无法确认身份或该进程受保护，暂不能终止。</p> : null}
            <button className="danger" type="button" disabled={!identity} onClick={() => setConfirmFrom("detail")}><TerminateIcon />强制结束进程</button>
          </div>
        </> : null}
        </>}
      </section>
    </dialog> : null}
  </main>;
}
