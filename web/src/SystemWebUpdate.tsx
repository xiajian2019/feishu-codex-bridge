import { useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { buildMobileAppWeb, fetchMobileWebApps, type MobileWebAppView } from "./api.js";
import { AppWebUpdateContext, AppWebUpdateDialog, publishedWebRelease, type SubmittedWebBuild } from "./AppWebUpdateDialog.js";
import { bridgeFeatureUnavailable } from "./client-capabilities.js";
import { startForegroundPolling } from "./foreground-polling.js";
import { MOBILE_CONNECTION_EVENT } from "./mobile-runtime.js";
import "./app-management.css";

type Submission = SubmittedWebBuild & { autoDownload: boolean };

export function SystemWebUpdate() {
  const update = useContext(AppWebUpdateContext)?.update;
  const unsupported = bridgeFeatureUnavailable("mobile-app-management") ?? bridgeFeatureUnavailable("mobile-web-updates");
  const [apps, setApps] = useState<MobileWebAppView[] | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const [posting, setPosting] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const enabled = apps?.filter(view => view.app.enabled) ?? [];
  const target = enabled.length === 1 ? enabled[0] : enabled.find(view => view.app.id === selectedId);
  const running = apps?.some(view => view.web?.state === "running") ?? false;
  const published = submitted && apps && publishedWebRelease(apps, submitted);
  const status = update?.status;
  const canDownload = Boolean(status?.enabled && !status.rollbackPending);

  useEffect(() => {
    const reset = () => {
      request.current?.abort();
      request.current = null;
      setPosting(false);
      setSubmitted(null);
      setApps(null);
      setSelectedId("");
      setError("");
      setReadError("");
      setRefresh(value => value + 1);
    };
    window.addEventListener(MOBILE_CONNECTION_EVENT, reset);
    return () => {
      request.current?.abort();
      window.removeEventListener(MOBILE_CONNECTION_EVENT, reset);
    };
  }, []);

  useEffect(() => {
    if (posting || published || unsupported) return;
    let polling = Boolean(submitted);
    return startForegroundPolling(async signal => {
      try {
        const next = await fetchMobileWebApps(signal);
        if (signal.aborted || request.current) return false;
        setApps(next);
        setReadError("");
        if (submitted && !publishedWebRelease(next, submitted)) {
          const web = next.find(view => view.app.id === submitted.appId)?.web;
          if (web?.startedAt !== submitted.startedAt || web?.state !== "running") {
            setSubmitted(null);
            setError(web?.startedAt === submitted.startedAt && web?.state === "failed"
              ? web.message || "Web 资源打包失败。"
              : "无法确认本次发布的版本，已停止自动更新。");
          }
        }
        polling = next.some(view => view.web?.state === "running");
        return polling;
      } catch (cause) {
        if (signal.aborted || request.current) return false;
        const reason = cause instanceof Error ? cause.message : "无法读取 Web 资源状态。";
        setReadError(polling ? `${reason} 正在重试…` : reason);
        return polling;
      }
    }, 2_000);
  }, [posting, published, refresh, submitted, unsupported]);

  const start = async () => {
    if (!target?.web?.available || request.current || submitted || running || update?.busy || status?.rollbackPending) return;
    const controller = new AbortController();
    request.current = controller;
    setPosting(true);
    setError("");
    const notes = `Web 资源更新 · ${new Date().toLocaleString("zh-CN", { hour12: false })}`;
    try {
      const accepted = await buildMobileAppWeb(target.app.id, notes, { webOnly: true, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (accepted.app.id !== target.app.id || !accepted.web?.startedAt) throw new Error("未能确认打包任务，请查看 App 管理。");
      setApps(current => current?.map(view => view.app.id === target.app.id ? accepted : view) ?? null);
      setSubmitted({ appId: target.app.id, startedAt: accepted.web.startedAt, notes,
        previousRevision: target.web.latest?.revision, autoDownload: canDownload });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法启动 Web 资源打包。");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPosting(false);
      }
    }
  };

  const web = target?.web;
  const unavailable = unsupported || (apps && !enabled.length ? "请在 App 管理中配置并启用 bjump。" : web?.unavailableReason);
  const busy = posting || running || Boolean(submitted);
  const action = canDownload ? "打包并更新" : "打包并发布";
  const message = posting ? "正在提交打包任务…"
    : running ? submitted ? "正在打包并发布 Web 资源…" : "已有 Web 资源正在打包，请稍候。"
    : !apps ? "正在读取 Web 资源状态…"
    : !target ? "请选择要打包的 App。"
    : status?.rollbackPending ? "本机已安排回退，请在回退后更新。"
    : status?.enabled && status.pending > 0 ? `版本 ${status.pending} 已就绪，下次启动时启用。`
    : canDownload ? "发布后自动下载并校验。"
    : "发布后请在支持页面更新的手机 App 中下载。";

  return <section className="system-web-update" aria-label="Web 资源">
    <div className="system-web-update-info">
      <div className="system-web-update-heading">
        <h2>Web 资源</h2>
        {enabled.length > 1
          ? <select aria-label="Web 资源所属 App" value={selectedId} disabled={busy} onChange={event => {
            setSelectedId(event.target.value);
            setError("");
          }}>
            <option value="">选择 App</option>
            {enabled.map(({ app }) => <option key={app.id} value={app.id}>{app.name}</option>)}
          </select>
          : target && <strong>{target.app.name}</strong>}
      </div>
      {web && <div className="system-web-update-versions">
        {status?.enabled && <span>本机 {status.current}</span>}
        {(!status?.enabled || status.current !== web.latest?.build)
          && <span>{web.latest ? `已发布 ${web.latest.build}` : "尚未发布"}</span>}
      </div>}
      {readError || error || unavailable
        ? <p role="alert">{readError || error || unavailable} {!unsupported && <Link to="/system-management/apps">App 管理</Link>}</p>
        : <p role="status">{message}</p>}
    </div>
    {readError && !busy
      ? <button type="button" onClick={() => setRefresh(value => value + 1)}>重新读取</button>
      : <button type="button" className="primary" onClick={() => void start()}
        disabled={busy || !web?.available || Boolean(unavailable) || update?.busy || status?.rollbackPending}>
        {posting ? "正在提交…" : running ? "打包中…" : action}
      </button>}
    {published && <AppWebUpdateDialog release={published} autoDownload={submitted.autoDownload} onClose={() => setSubmitted(null)} />}
  </section>;
}
