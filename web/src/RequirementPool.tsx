import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import {
  cancelRequirementSchedule, editRequirement, fetchRequirements,
  resolveRequirementGate, runRequirementNow, scheduleRequirement, type Requirement,
} from "./workbench-api.js";
import { useMobileBack } from "./use-mobile-back.js";
import { ScheduleTimePicker } from "./ScheduleTimePicker.js";
import { delayedScheduleTime, localScheduleTime, resolveScheduleTime } from "./schedule-time.js";
import { BridgeImage } from "./BridgeMedia.js";
import "./requirement-pool.css";

export interface RequirementSession { id: string; name: string; createdAt: number; available: boolean }
const message = (error: unknown): string => error instanceof Error ? error.message : "请求失败，请重试。";
const displayTime = (at: number | null): string => at ? new Date(at).toLocaleString() : "未设置";

function statusLabel(item: Requirement): string {
  switch (item.state) {
    case "draft": return "待安排";
    case "scheduled": return "待发送";
    case "sending": return "发送中";
    case "sent": return "已提交";
    case "failed": return "发送失败";
    case "unconfirmed": return "结果待核对";
  }
}

export function RequirementPool({ session, onClose }: { session: RequirementSession; onClose: () => void }): ReactElement {
  const [items, setItems] = useState<Requirement[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editPaths, setEditPaths] = useState<string[]>([]);
  const [scheduling, setScheduling] = useState<string | null>(null);
  const [scheduleTime, setScheduleTime] = useState(() => delayedScheduleTime(60));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<{ id: string; immediate: boolean } | null>(null);
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const mutationVersion = useRef(0);
  useMobileBack(true, onClose, 90);

  const load = useCallback(async (showLoading = false): Promise<void> => {
    if (showLoading) { setLoading(true); setActionError(null); }
    const version = mutationVersion.current;
    try {
      const result = await fetchRequirements(session.id, session.createdAt);
      if (version === mutationVersion.current) { setItems(result.requirements); setError(null); }
    } catch (failure) { if (version === mutationVersion.current) setError(message(failure)); }
    finally { if (showLoading) setLoading(false); }
  }, [session.id, session.createdAt]);
  useEffect(() => {
    void load(true);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 5_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const updateItem = (item: Requirement): void => {
    mutationVersion.current += 1;
    setItems((current) => current.map((entry) => entry.id === item.id ? item : entry));
  };
  const run = async (id: string, action: () => Promise<void>, immediate = false): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy({ id, immediate }); setError(null); setActionError(null);
    try { await action(); } catch (failure) {
      setActionError({ id, message: message(failure) });
      if (immediate) void load();
    } finally { busyRef.current = false; setBusy(null); }
  };
  const startSchedule = (item: Requirement): void => {
    setEditing(null); setScheduling(item.id); setActionError(null);
    setScheduleTime(item.scheduledAt && item.scheduledAt > Date.now() ? localScheduleTime(item.scheduledAt) : delayedScheduleTime(60));
    setError(null);
  };

  const runNow = (item: Requirement): Promise<void> => run(item.id, async () => {
    const { requirement } = await runRequirementNow(item.id, session.id, session.createdAt, item.revision);
    updateItem(requirement);
    if (scheduling === item.id) setScheduling(null);
    if (requirement.state === "scheduled") setActionError({ id: item.id, message: "未能立即执行，已保留原定时。" });
  }, true);

  return createPortal(<div className="dashboard-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="dashboard-modal requirement-pool" role="dialog" aria-modal="true" aria-labelledby="requirement-pool-title">
      <header className="requirement-pool-header">
        <div className="requirement-pool-heading"><h2 id="requirement-pool-title">任务 · {session.name}</h2></div>
        <div className="requirement-pool-header-actions">
          <button className="requirement-refresh" type="button" aria-label="刷新任务" title="刷新" onClick={() => void load(true)} disabled={loading}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M5.6 9A7 7 0 0 1 18 6.3L20 8M4 16l2 1.7A7 7 0 0 0 18.4 15" /></svg></button>
          <button type="button" aria-label="关闭任务" onClick={onClose}>×</button>
        </div>
      </header>
      {error ? <p className="requirement-reason" role="alert">{error}</p> : null}
      {loading ? <p className="requirement-muted">正在读取…</p> : !items.length ? <div className="requirement-empty"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5h14v15H5zM8 9h8M8 13h8M8 17h5" /></svg><span>暂无任务</span></div> : null}
      <ul className="requirement-list">{items.map((item) => {
        const attachments = item.attachments ?? [];
        const canEdit = item.state === "draft" || item.state === "scheduled" || item.state === "failed";
        const needsReview = item.state === "unconfirmed" && item.gate !== "done";
        return <li className="requirement-card" key={item.id}>
          <div className="requirement-card-heading"><span>{item.target ? `创建于 ${displayTime(item.createdAt)}` : "旧任务 · 尚未关联 Session"}</span><span className={`requirement-state is-${item.state}`}>{statusLabel(item)}</span></div>
          {editing === item.id ? <form onSubmit={(event) => { event.preventDefault(); void run(item.id, async () => { updateItem((await editRequirement(item.id, "", editText, editPaths)).requirement); setEditing(null); }); }}>
            <label className="requirement-field">内容<textarea value={editText} rows={4} maxLength={20_000} onChange={(event) => setEditText(event.target.value)} /></label>
            {attachments.map((attachment) => <label className="requirement-keep-attachment" key={attachment.path}><input type="checkbox" checked={editPaths.includes(attachment.path)} onChange={(event) => setEditPaths((current) => event.target.checked ? [...current, attachment.path] : current.filter((path) => path !== attachment.path))} />保留 {attachment.name}</label>)}
            <div className="requirement-actions"><button className="primary" type="submit" disabled={Boolean(busy) || (!editText.trim() && !editPaths.length)}>保存修改</button><button type="button" onClick={() => setEditing(null)} disabled={Boolean(busy)}>取消</button></div>
          </form> : <>
            {item.text ? <p className="requirement-text">{item.text}</p> : null}
            {attachments.length ? <div className="requirement-attachments">{attachments.map((attachment) => {
              const fileName = attachment.path.split(/[\\/]/).pop() ?? "";
              const imageUrl = `/tmux-dashboard/api/attachments/images/${encodeURIComponent(fileName)}`;
              return attachment.isImage ? <a key={attachment.path} href={imageUrl} target="_blank" rel="noreferrer" title={attachment.name}><BridgeImage src={imageUrl} alt={attachment.name} /></a>
                : <span key={attachment.path}>📎 {attachment.name}</span>;
            })}</div> : null}
          </>}
          <div className="requirement-meta"><span>计划：{displayTime(item.scheduledAt)}</span>{item.sentAt ? <span>提交：{displayTime(item.sentAt)}</span> : null}</div>
          {item.reason ? <p className="requirement-reason" role="status">{item.reason}</p> : null}
          {actionError?.id === item.id && (canEdit || needsReview) ? <p className="requirement-reason" role="alert">{actionError.message}</p> : null}
          {needsReview ? <p className="requirement-muted">请先核对是否已提交。</p> : null}
          {scheduling === item.id && canEdit ? <form className="requirement-schedule" onSubmit={(event) => { event.preventDefault(); void run(item.id, async () => {
            const { at, error } = resolveScheduleTime(scheduleTime);
            if (at === null) throw new Error(error);
            updateItem((await scheduleRequirement(item.id, session.id, session.createdAt, at)).requirement); setScheduling(null);
          }); }}>
            <ScheduleTimePicker value={scheduleTime} onChange={setScheduleTime} />
            <p className="requirement-muted">按设备本地时间发到当前 pane。</p>
            <div className="requirement-actions">
              <button className="primary" type="submit" disabled={Boolean(busy) || resolveScheduleTime(scheduleTime).at === null}>保存时间</button>
              <button type="button" onClick={() => setScheduling(null)} disabled={Boolean(busy)}>取消</button>
            </div>
          </form> : null}
          <div className="requirement-actions">
            {canEdit && editing !== item.id ? <button type="button" onClick={() => { setScheduling(null); setEditing(item.id); setEditText(item.text); setEditPaths(attachments.map((entry) => entry.path)); }} disabled={Boolean(busy)}>编辑</button> : null}
            {canEdit && scheduling !== item.id ? <button type="button" onClick={() => startSchedule(item)} disabled={Boolean(busy) || !session.available}>{item.state === "scheduled" ? "修改时间" : "设置时间"}</button> : null}
            {item.state === "scheduled" ? <button type="button" onClick={() => void run(item.id, async () => { updateItem((await cancelRequirementSchedule(item.id)).requirement); setScheduling(null); })} disabled={Boolean(busy)}>取消定时</button> : null}
            {item.state === "scheduled" && editing !== item.id ? <button className="requirement-run-now" type="button"
              onClick={() => void runNow(item)} disabled={Boolean(busy) || !session.available}
              title="立即发送到原定的 pane，成功后不再定时发送">{busy?.id === item.id && busy.immediate ? "执行中…" : "立即执行"}</button> : null}
            {needsReview ? <button type="button" onClick={() => { if (window.confirm("请先在目标 Session 中核对提交和执行情况。确认后将允许相关的下一项任务继续，是否解除等待？")) void run(item.id, async () => updateItem((await resolveRequirementGate(item.id)).requirement)); }} disabled={Boolean(busy)}>已核对，解除等待</button> : null}
          </div>
        </li>;
      })}</ul>
    </section>
  </div>, document.body);
}
