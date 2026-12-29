import { useEffect, useRef, useState, type ReactElement } from "react";
import { getActionToken } from "./api.js";
import { scopedStorageKey } from "./local-draft-scope.js";
import { startForegroundPolling } from "./foreground-polling.js";
import { copyTextToClipboard } from "./tmux-file-api.js";
import { useMobileBack } from "./use-mobile-back.js";

interface DiskFileIdentity { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string }
interface DiskFile { path: string; sizeBytes: number; modifiedAt: string; identity?: DiskFileIdentity }
interface Snapshot {
  startedAt: string; finishedAt: string; minimumBytes: number;
  scannedFiles: number; matchedFiles: number; skipped: number; files: DiskFile[];
}
interface Progress {
  state: "running" | "complete" | "cancelled" | "failed" | "interrupted";
  startedAt: string; minimumBytes: number; scannedFiles: number; matchedFiles: number; skipped: number; files?: DiskFile[]; error?: string;
}
interface Status { snapshot: Snapshot | null; scan: Progress | null; capacity: { totalBytes: number; availableBytes: number } | null; warning?: string }

const DEFAULT_MINIMUM_BYTES = 500_000_000;
const thresholds = [
  { value: 10 * 1024 ** 2, label: "10 MiB" },
  { value: 100 * 1024 ** 2, label: "100 MiB" },
  { value: DEFAULT_MINIMUM_BYTES, label: "500 MB" },
  { value: 1024 ** 3, label: "1 GiB" },
  { value: 10 * 1024 ** 3, label: "10 GiB" },
];
const defaultView = { query: "", minimum: DEFAULT_MINIMUM_BYTES, previousFor: "" };

function readView(key: string | null): typeof defaultView {
  if (key) {
    try {
      const view = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (typeof view?.query === "string" && typeof view.previousFor === "string"
        && thresholds.some(option => option.value === view.minimum)) return view;
    } catch { /* Storage is optional. */ }
  }
  return defaultView;
}

function bytes(value: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let n = value, unit = 0;
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit++; }
  return `${unit ? n.toFixed(1) : n.toFixed(0)} ${units[unit]}`;
}
function threshold(value: number): string {
  return thresholds.find(option => option.value === value)?.label ?? bytes(value);
}
function timestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function CopyPathIcon(): ReactElement {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="8" y="8" width="11" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2" />
  </svg>;
}

function DeleteFileIcon(): ReactElement {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 7h16M9 7V4h6v3m3 0-.7 12a2 2 0 0 1-2 2H8.7a2 2 0 0 1-2-2L6 7m4 4v6m4-6v6" />
  </svg>;
}

function sameDiskFile(a: DiskFile, b: DiskFile): boolean {
  if (a.path !== b.path || a.sizeBytes !== b.sizeBytes || a.modifiedAt !== b.modifiedAt) return false;
  if (Boolean(a.identity) !== Boolean(b.identity)) return false;
  return !a.identity || !b.identity || (a.identity.dev === b.identity.dev && a.identity.ino === b.identity.ino
    && a.identity.size === b.identity.size && a.identity.mtimeNs === b.identity.mtimeNs && a.identity.ctimeNs === b.identity.ctimeNs);
}

export function HostDisk(): ReactElement {
  const [status, setStatus] = useState<Status | null>(null);
  const viewKey = scopedStorageKey("host-disk-view");
  const [view, setView] = useState(() => readView(viewKey));
  const { query, minimum, previousFor } = view;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<DiskFile | null>(null);
  const [deleteToken, setDeleteToken] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [legacyDelete, setLegacyDelete] = useState(false);
  const [deletePhase, setDeletePhase] = useState<"preparing" | "ready" | "deleting" | "failed">("preparing");
  const [locallyDeleted, setLocallyDeleted] = useState<DiskFile[]>([]);
  const action = useRef<AbortController | null>(null);
  const deletion = useRef<AbortController | null>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const deleteCancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!viewKey || viewKey !== scopedStorageKey("host-disk-view")) return;
    try { sessionStorage.setItem(viewKey, JSON.stringify(view)); } catch { /* Storage is optional. */ }
  }, [viewKey, view]);

  useEffect(() => {
    const changed = (): void => {
      action.current?.abort(); action.current = null;
      deletion.current?.abort(); deletion.current = null;
      setDeleteTarget(null); setDeleteToken(""); setDeleteError(""); setLegacyDelete(false); setDeletePhase("preparing"); setLocallyDeleted([]);
      setStatus(null); setError(""); setNotice(""); setPending(false); setView(defaultView);
      setRevision((value) => value + 1);
    };
    window.addEventListener("bridge:mobile-connection", changed);
    return () => { action.current?.abort(); deletion.current?.abort(); window.removeEventListener("bridge:mobile-connection", changed); };
  }, []);

  useEffect(() => startForegroundPolling(async (signal) => {
    try {
      const response = await fetch("/api/system/host-disk", { signal, cache: "no-store", headers: { Accept: "application/json" } });
      if (signal.aborted) return false;
      if (response.status === 401 || response.status === 403) {
        deletion.current?.abort(); setDeleteTarget(null); setDeleteToken("");
        setStatus(null); setError("设备授权已失效，请重新配对。");
        return false;
      }
      const payload = await response.json() as Status & { error?: string };
      if (!response.ok) throw new Error(payload.error || `请求失败：${response.status}`);
      if (signal.aborted) return false;
      setStatus(payload); setError("");
      return payload.scan?.state === "running";
    } catch (failure) {
      if (!signal.aborted) setError((failure instanceof Error ? failure.message : "读取磁盘信息失败。") + " 正在重试…");
      return !signal.aborted; // Retry the read only, never start another scan.
    }
  }, 2_000), [revision]);

  const runAction = async (operation: "scan" | "cancel"): Promise<void> => {
    if (action.current) return;
    const controller = new AbortController(); action.current = controller;
    if (operation === "scan") setView({ ...view, previousFor: "" });
    setPending(true); setError(""); setNotice("");
    try {
      const token = await getActionToken(controller.signal);
      const response = await fetch(`/api/system/host-disk/${operation}`, {
        method: "POST", signal: controller.signal, cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Bridge-Action-Token": token },
        body: JSON.stringify(operation === "scan" ? { minimumBytes: minimum } : {}),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || `请求失败：${response.status}`);
      if (!controller.signal.aborted) setRevision((value) => value + 1);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "操作失败。");
    } finally {
      if (action.current === controller) { action.current = null; setPending(false); }
    }
  };

  const closeDelete = (): void => {
    if (deletePhase === "deleting") return;
    deletion.current?.abort(); deletion.current = null;
    setDeleteTarget(null); setDeleteToken(""); setDeleteError(""); setLegacyDelete(false); setDeletePhase("preparing");
  };
  useMobileBack(Boolean(deleteTarget), closeDelete, 500);

  useEffect(() => {
    const dialog = deleteDialog.current;
    if (!deleteTarget || !dialog) return;
    dialog.showModal();
    deleteCancel.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, [deleteTarget]);

  const openDelete = async (file: DiskFile, source: "current" | "previous", resultAt: string): Promise<void> => {
    if (deletion.current) return;
    const controller = new AbortController(); deletion.current = controller;
    setDeleteTarget(file); setDeleteToken(""); setDeleteError(""); setLegacyDelete(false); setDeletePhase("preparing"); setNotice("");
    try {
      const actionToken = await getActionToken(controller.signal);
      const response = await fetch("/api/system/host-disk/files/prepare-delete", {
        method: "POST", signal: controller.signal, cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Bridge-Action-Token": actionToken },
        body: JSON.stringify({ path: file.path, source, resultAt }),
      });
      const payload = await response.json() as { token?: string; legacySnapshot?: boolean; error?: string };
      if (!response.ok) throw new Error(payload.error || `核对文件失败：${response.status}`);
      if (!payload.token) throw new Error("无法确认文件身份，请刷新结果。");
      if (!controller.signal.aborted) { setDeleteToken(payload.token); setLegacyDelete(Boolean(payload.legacySnapshot)); setDeletePhase("ready"); }
    } catch (failure) {
      if (!controller.signal.aborted) { setDeleteError(failure instanceof Error ? failure.message : "核对文件失败。"); setDeletePhase("failed"); }
    } finally {
      if (deletion.current === controller) deletion.current = null;
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget || !deleteToken || deletePhase !== "ready" || deletion.current) return;
    const target = deleteTarget;
    const controller = new AbortController(); deletion.current = controller;
    setDeletePhase("deleting"); setDeleteError("");
    try {
      const actionToken = await getActionToken(controller.signal);
      let response: Response;
      try {
        response = await fetch("/api/system/host-disk/files/delete", {
          method: "POST", signal: controller.signal, cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Bridge-Action-Token": actionToken },
          body: JSON.stringify({ token: deleteToken }),
        });
      } catch { throw new Error("删除结果未确认，请刷新后核对。"); }
      const payload = await response.json().catch(() => { throw new Error("删除结果未确认，请刷新后核对。"); }) as { status?: string; cacheUpdated?: boolean; error?: string };
      if (!response.ok) {
        if (response.status === 401) throw new Error("设备授权已失效，删除结果请重新配对后核对。");
        throw new Error(payload.error || `删除失败：${response.status}`);
      }
      if (payload.status !== "deleted") throw new Error("删除结果未确认，请刷新后核对。");
      if (controller.signal.aborted) return;
      setLocallyDeleted((previous) => [...previous, target]);
      setDeleteTarget(null); setDeleteToken("");
      setNotice(payload.cacheUpdated ? "文件已永久删除。" : "文件已删除，但结果缓存更新失败，请重新扫描。");
      setRevision((value) => value + 1);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setDeleteToken(""); setDeletePhase("failed");
        setDeleteError(failure instanceof Error ? failure.message : "删除结果未确认，请刷新后核对。");
      }
    } finally {
      if (deletion.current === controller) deletion.current = null;
    }
  };

  const scan = status?.scan;
  const runningScan = scan?.state === "running" ? scan : null;
  const running = Boolean(runningScan);
  const snapshot = status?.snapshot;
  const current = runningScan ?? (scan?.files?.length ? scan : null);
  const showCurrent = current && (!snapshot || previousFor !== current.startedAt);
  const sourceFiles = showCurrent ? current.files ?? [] : snapshot?.files ?? [];
  const term = query.trim().toLocaleLowerCase();
  const files = sourceFiles.filter((file) => !locallyDeleted.some((deleted) => sameDiskFile(file, deleted))
    && (!term || file.path.toLocaleLowerCase().includes(term)));
  const skipped = showCurrent ? current.skipped : snapshot?.skipped ?? 0;
  return <main className="page-main host-disk-page">
    <header className="host-disk-header">
      <div><h2 className="sr-only">磁盘管理</h2><p>扫描系统卷和数据卷，跳过其他挂载卷和符号链接。</p></div>
      {status?.capacity ? <p className="host-disk-capacity">可用 <strong>{bytes(status.capacity.availableBytes)}</strong> / {bytes(status.capacity.totalBytes)}</p> : null}
    </header>
    <section className="host-disk-panel" aria-label="大文件筛选">
      <div className="host-disk-toolbar">
        <div><h3>大文件</h3><p>匹配的文件逐条保存，按逻辑大小显示前 300 条。</p></div>
        <label>{(snapshot || current) && !running ? "下次扫描" : "最小大小"} <select aria-label="大文件最小大小" value={runningScan?.minimumBytes ?? minimum} disabled={pending || running || !status} onChange={(event) => setView({ ...view, minimum: Number(event.target.value) })}>
          {thresholds.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select></label>
        {running ? <button type="button" disabled={pending} onClick={() => void runAction("cancel")}>停止扫描</button>
          : <button type="button" disabled={pending || !status} onClick={() => void runAction("scan")}>{snapshot || current ? "重新扫描" : "开始扫描"}</button>}
      </div>
      {error ? <p className="host-disk-error" role="alert">{error}</p> : null}
      {status?.warning ? <p className="host-disk-error" role="alert">{status.warning}</p> : null}
      {scan?.state === "failed" ? <p className="host-disk-error" role="alert">{scan.error}</p> : null}
      {scan?.state === "cancelled" ? <p className="host-disk-muted" role="status">扫描已停止。</p> : null}
      {running && scan ? <p className="host-disk-progress" role="status">正在扫描系统盘 · 已检查 {scan.scannedFiles.toLocaleString("zh-CN")} 个文件 · 匹配 {scan.matchedFiles.toLocaleString("zh-CN")} 个 · 跳过 {scan.skipped.toLocaleString("zh-CN")} 项</p> : null}
      {showCurrent || snapshot ? <>
        <div className="host-disk-results-header">
          <div className="host-disk-results-meta">
            {showCurrent && running ? <p>本次扫描 · 实时结果</p> : null}
            {showCurrent && !running ? <p>
              {current.state === "interrupted" ? "已恢复部分结果" : "部分结果"} · <time dateTime={current.startedAt}>{timestamp(current.startedAt)}</time> 开始
              {" · ≥ "}{threshold(current.minimumBytes)} · 匹配 {current.matchedFiles.toLocaleString("zh-CN")} 个
            </p> : null}
            {!showCurrent && snapshot ? <p>
              上次完成 <time dateTime={snapshot.finishedAt}>{timestamp(snapshot.finishedAt)}</time> · ≥ {threshold(snapshot.minimumBytes)}
              {" · 匹配 "}{snapshot.matchedFiles.toLocaleString("zh-CN")} 个 · 跳过 {snapshot.skipped.toLocaleString("zh-CN")} 项
            </p> : null}
            {current && snapshot ? <button type="button" className="host-disk-history-toggle" onClick={() => setView({ ...view, previousFor: showCurrent ? current.startedAt : "" })}>
              {showCurrent ? "查看上次完整结果" : running ? "查看本次结果" : "查看部分结果"}
            </button> : null}
          </div>
          <input type="search" aria-label="搜索大文件路径" placeholder="搜索文件名或目录" value={query} onChange={(event) => setView({ ...view, query: event.target.value })} />
        </div>
        {skipped ? <p className="host-disk-muted">部分项目因权限或文件变化未能读取，结果仅覆盖可访问的文件。</p> : null}
        <div className="host-disk-files">
          {files.map((file) => {
            const slash = file.path.lastIndexOf("/");
            const name = file.path.slice(slash + 1) || file.path;
            const parent = file.path.slice(0, slash) || "/";
            return <div className="host-disk-file" key={file.path}>
              <span className="host-disk-rank">{sourceFiles.indexOf(file) + 1}</span>
              <div className="host-disk-file-path"><strong title={file.path}>{name}</strong><span title={parent}>{parent}</span></div>
              <div className="host-disk-file-size"><strong>{bytes(file.sizeBytes)}</strong><span>{timestamp(file.modifiedAt)}</span></div>
              <div className="host-disk-file-actions">
                <button type="button" title="复制路径" aria-label={`复制 ${name} 的路径`} onClick={() => { void copyTextToClipboard(file.path).then(() => setNotice("路径已复制。"), () => setNotice("复制失败，请手动选择路径。")); }}><CopyPathIcon /></button>
                <button type="button" className="host-disk-delete-button" title="删除文件" aria-label={`删除 ${name}`} aria-haspopup="dialog"
                  onClick={() => { const resultAt = showCurrent ? current.startedAt : snapshot?.finishedAt; if (resultAt) void openDelete(file, showCurrent ? "current" : "previous", resultAt); }}><DeleteFileIcon /></button>
              </div>
            </div>;
          })}
          {!files.length ? <p className="host-disk-empty">{term ? "没有匹配的文件。" : showCurrent ? (runningScan?.files ? "正在扫描，暂未发现符合条件的文件。" : "当前服务暂不支持显示实时结果。") : "没有达到上次筛选大小的文件。"}</p> : null}
        </div>
      </> : !error && !status?.warning ? <p className="host-disk-empty">{status ? "暂无扫描结果。点击“开始扫描”查找系统盘中的大文件。" : "正在读取上次结果…"}</p> : null}
      {notice ? <p className="host-disk-notice" role="status">{notice}</p> : null}
    </section>
    {deleteTarget ? <dialog ref={deleteDialog} className="host-disk-dialog" role="alertdialog" aria-modal="true"
      aria-labelledby="host-disk-delete-title" aria-describedby="host-disk-delete-path host-disk-delete-warning"
      onCancel={(event) => { event.preventDefault(); closeDelete(); }}>
      <section className="host-disk-confirm">
        <h2 id="host-disk-delete-title">确认删除文件</h2>
        <p id="host-disk-delete-path" className="host-disk-confirm-path">{deleteTarget.path}</p>
        <p className="host-disk-muted">{bytes(deleteTarget.sizeBytes)} · 修改于 {timestamp(deleteTarget.modifiedAt)}</p>
        <p id="host-disk-delete-warning">将使用 <strong>rm -rf</strong> 永久删除此文件，无法恢复。</p>
        {legacyDelete ? <p className="host-disk-muted">历史扫描未记录文件身份，已按大小和修改时间核对当前文件；确认前也可重新扫描。</p> : null}
        {deletePhase === "preparing" ? <p className="host-disk-muted" role="status">正在核对文件身份…</p> : null}
        {deleteError ? <p className="host-disk-error" role="alert">{deleteError}</p> : null}
        <div className="host-disk-confirm-actions">
          <button ref={deleteCancel} type="button" disabled={deletePhase === "deleting"} onClick={closeDelete}>取消</button>
          <button type="button" className="danger" disabled={deletePhase !== "ready" || !deleteToken} onClick={() => void confirmDelete()}>{deletePhase === "deleting" ? "正在删除…" : "确认永久删除"}</button>
        </div>
      </section>
    </dialog> : null}
  </main>;
}
