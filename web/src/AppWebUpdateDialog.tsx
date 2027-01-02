import { createContext, useContext, useEffect, useRef } from "react";
import type { MobileWebAppView, MobileWebBuildStatus } from "./api.js";
import type { useMobileWebUpdate } from "./MobileWebUpdate.js";
import { useMobileBack } from "./use-mobile-back.js";

type WebRelease = NonNullable<MobileWebBuildStatus["latest"]>;
export interface SubmittedWebBuild {
  appId: string;
  startedAt?: string;
  previousRevision?: string;
  notes: string;
}

// The last job and the current publication are independent. Only prompt for our own new release.
export function publishedWebRelease(apps: MobileWebAppView[], submitted: SubmittedWebBuild | null): WebRelease | null {
  if (!submitted?.startedAt) return null;
  const web = apps.find(view => view.app.id === submitted.appId)?.web;
  if (web?.state !== "succeeded" || web.startedAt !== submitted.startedAt || !web.latest
    || web.latest.revision === submitted.previousRevision || web.latest.notes !== submitted.notes) return null;
  return web.latest;
}

type WebUpdate = ReturnType<typeof useMobileWebUpdate>;

// Share the connection screen's updater without importing native plugins in the browser build.
export const AppWebUpdateContext = createContext<{
  update: WebUpdate;
  canApply: boolean;
} | null>(null);

export function webReleaseActions(release: WebRelease, update: WebUpdate | undefined, autoDownload: boolean) {
  const status = update?.status;
  const canUpdate = status?.enabled && !status.rollbackPending;
  const ready = canUpdate && status.pending === release.build;
  const needsUpdate = canUpdate && Math.max(status.current, status.pending) < release.build;
  const candidate = update?.candidate;
  const available = candidate?.available && candidate.revision === release.revision && candidate.build === release.build;
  const automatic = !needsUpdate || update?.busy ? null : !available ? "check" : autoDownload ? "download" : null;
  return { ready, needsUpdate, available, automatic } as const;
}

export function AppWebUpdateDialog({ release, onClose, autoDownload = false }: {
  release: WebRelease;
  onClose: () => void;
  autoDownload?: boolean;
}) {
  const context = useContext(AppWebUpdateContext);
  const update = context?.update;
  const status = update?.status;
  const dialog = useRef<HTMLDialogElement>(null);
  const started = useRef({ check: false, download: false });
  const { ready, needsUpdate, available, automatic } = webReleaseActions(release, update, autoDownload);
  const committing = update?.busy && (ready || available || (autoDownload && needsUpdate));
  const dismiss = () => { if (!committing) onClose(); };

  useMobileBack(true, dismiss, 230);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    // Progress, resume checks and failed downloads can all re-render this dialog.
    // Start each automatic step once per publication. Failures leave a manual retry.
    if (!update || !automatic || started.current[automatic]) return;
    started.current[automatic] = true;
    if (automatic === "check") void update.check(true);
    else void update.download();
  }, [automatic, update]);

  let message: string;
  if (!update) message = "请在手机 App 中连接此 Bridge，打开“应用更新”，选择“检查页面更新”。";
  else if (!status?.enabled) message = "当前 App 无法更新页面资源，请先安装支持页面更新的 App 版本。";
  else if (status.rollbackPending) message = "已安排回退，请在回退完成后到“应用更新”中检查页面更新。";
  else if (ready) message = update.busy ? "正在启用页面更新…" : "页面资源已下载并校验。现在启用会重新加载页面。";
  else if (!needsUpdate) message = "本机已有相同或更高版本的页面资源。";
  else if (update.busy) message = update.message || (available ? "正在下载页面更新…" : "正在检查页面更新…");
  else if (available) message = autoDownload ? "正在准备下载页面更新…" : "要更新这台设备的页面吗？无需重新安装 App。";
  else if (update.candidate) message = "Bridge 上的版本已变更，请在“应用更新”中检查最新页面。";
  else message = update.message || "暂无可下载的页面更新。";

  return <dialog ref={dialog} className="app-management-dialog app-web-update-dialog" aria-labelledby="app-web-update-title"
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <header><h2 id="app-web-update-title">{ready ? "Web 资源已就绪" : "Web 资源已发布"}</h2>
      <button type="button" aria-label="关闭" disabled={committing} onClick={dismiss}>×</button>
    </header>
    <div className="app-web-update-content">
      <dl>
        {status?.enabled && <div><dt>本机版本</dt><dd>{status.current}</dd></div>}
        <div><dt>发布版本</dt><dd>{release.build} · {(release.size / 1048576).toFixed(1)} MiB</dd></div>
      </dl>
      <p className="app-web-update-notes">{release.notes}</p>
      {(needsUpdate || ready) && update?.error ? <p role="alert" className="app-management-error">{update.error}</p> : <p role="status">{message}</p>}
      <div className="delivery-actions">
        <button type="button" disabled={committing} onClick={dismiss}>{ready ? "下次启动时启用" : needsUpdate ? "稍后" : "知道了"}</button>
        {update && needsUpdate && !(autoDownload && update.busy) && (available
          ? <button type="button" className="primary" disabled={update.busy} onClick={() => void update.download()}>{autoDownload ? "重试下载" : "下载页面更新"}</button>
          : <button type="button" className="primary" disabled={update.busy} onClick={() => void update.check(true)}>检查页面更新</button>)}
        {update && ready && <button type="button" className="primary" disabled={update.busy || !context?.canApply}
          onClick={() => void update.apply()}>现在启用</button>}
      </div>
    </div>
  </dialog>;
}
