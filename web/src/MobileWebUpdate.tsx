import { useCallback, useEffect, useRef, useState } from "react";
import { getMobileConnection, applyPendingMobileWebUpdate, MOBILE_CONNECTION_EVENT, MOBILE_RESUME_EVENT } from "./mobile-runtime.js";
import { getBridgeCapabilities } from "./client-capabilities.js";
import { checkWebRelease, compatibilityIssue, stageWebRelease, webUpdate, webUpdateSupported, type Candidate, type WebBundleStatus } from "./mobile-web-update.js";

export function useMobileWebUpdate(connected: boolean, connectionRevision: number) {
  const [status, setStatus] = useState<WebBundleStatus | null>(null);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(""), [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const lastCheck = useRef(0);
  const perform = useCallback(async (operation: (signal: AbortSignal) => Promise<void>) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setError(""); setMessage("");
    try { await operation(controller.signal); }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (pending.current === controller) { pending.current = null; setBusy(false); } }
  }, []);
  const check = useCallback((manual: boolean) => perform(async signal => {
    lastCheck.current = Date.now();
    const next = await checkWebRelease(signal);
    if (signal.aborted) return;
    setCandidate(next);
    if (manual && !next) setMessage("已是可用的最新页面。");
  }), [perform]);

  useEffect(() => {
    let live = true;
    const reset = () => {
      pending.current?.abort(); pending.current = null;
      setCandidate(null); setBusy(false); setMessage(""); setError("");
    };
    reset();
    const automatic = () => {
      if (connected && getBridgeCapabilities()?.features.includes("mobile-web-updates") && Date.now() - lastCheck.current >= 60_000) void check(false);
    };
    if (webUpdateSupported()) void webUpdate.status().then(s => {
      if (!live) return;
      setStatus(s);
      if (s.enabled) { lastCheck.current = 0; automatic(); }
    }).catch(() => {});
    window.addEventListener(MOBILE_RESUME_EVENT, automatic);
    window.addEventListener(MOBILE_CONNECTION_EVENT, reset);
    return () => {
      live = false; pending.current?.abort(); pending.current = null;
      window.removeEventListener(MOBILE_RESUME_EVENT, automatic);
      window.removeEventListener(MOBILE_CONNECTION_EVENT, reset);
    };
  }, [connected, connectionRevision, check]);
  const download = () => perform(async signal => {
    if (!candidate || getMobileConnection()?.server !== candidate.server) throw new Error("请重新检查更新。");
    const next = await stageWebRelease(candidate, signal, p => { if (!signal.aborted) setMessage("正在下载 " + p + "%"); });
    if (!signal.aborted) { setStatus(next); setCandidate(null); setMessage(""); }
  });
  const rollback = () => perform(async () => {
    const next = await webUpdate.requestRollback();
    setStatus(next); setCandidate(null);
  });
  const apply = () => perform(async () => { await applyPendingMobileWebUpdate(); });
  return { status, candidate, busy, message, error, check, download, apply, rollback };
}

export function MobileWebUpdatePanel({ update, canApply = false }: { update: ReturnType<typeof useMobileWebUpdate>; canApply?: boolean }) {
  const { status, candidate, busy, message, error } = update;
  if (!status?.enabled) return null;
  const warning = compatibilityIssue(status, getBridgeCapabilities());
  return <section className="mobile-web-update" aria-label="页面资源更新">
    <div className="mobile-environment-app-version"><strong>页面资源</strong><span>{status.current === status.builtin ? "内置版" : "资源包"} · {status.current}</span></div>
    <p className="mobile-app-updates-description">更新应用内页面，无需重新安装。</p>
    {candidate && <p>可更新至 {candidate.build}（{(candidate.size / 1048576).toFixed(1)} MiB）<br />{candidate.notes}</p>}
    {status.pending > 0 && <p role="status">{status.rollbackPending
      ? "下次启动时回退到本地版本 " + status.pending + "。"
      : "版本 " + status.pending + " 已就绪，下次启动时启用。"}</p>}
    {status.restoredFrom > 0 && <p role="status">已从版本 {status.restoredFrom} 回退。</p>}
    {status.rejected > 0 && <p role="status">版本 {status.rejected} 未能启动，已恢复可用页面。</p>}
    {(error || warning) && <p className="mobile-connect-error" role="alert">{error || warning}</p>}
    {message && <p role="status">{message}</p>}
    <div className="mobile-environment-app-actions">
      <button type="button" className="mobile-connect-secondary" disabled={busy} onClick={() => void update.check(true)}>检查页面更新</button>
      {candidate && <button type="button" className="mobile-connect-primary" disabled={busy} onClick={() => void update.download()}>下载页面更新</button>}
      {status.rollbackTarget > 0 && !status.rollbackPending && <button type="button" className="mobile-connect-secondary" disabled={busy}
        onClick={() => void update.rollback()}>回退到上一版页面</button>}
      {status.pending > 0 && canApply && <button type="button" className="mobile-connect-primary" disabled={busy} onClick={() => void update.apply()}>现在启用</button>}
    </div>
  </section>;
}
