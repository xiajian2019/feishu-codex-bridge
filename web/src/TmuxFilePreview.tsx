import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import type { Components } from "react-markdown";
import { BridgeImage } from "./BridgeMedia.js";
import { BridgeResponseError } from "./bridge-json.js";
import { isBridgeApiPath } from "./mobile-connection.js";
import { downloadBridgeFile, isMobileApp, openBridgeExternal, shareBridgeFileToApps } from "./mobile-runtime.js";
import { LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT } from "./local-draft-scope.js";
import { copyImageToClipboard, copyTextToClipboard, formatFileSize, loadPreview, responseError, shareFileType,
  type PreviewFile, type PreviewScope } from "./tmux-file-api.js";
import { previewLink, type PreviewTarget } from "./tmux-preview-path.js";
import { useMobileBack } from "./use-mobile-back.js";
import "./tmux-file-preview.css";

// The dialog and its request must not wait for Markdown or CodeMirror to download.
const loadingRenderer = <div className="tmux-files-message tmux-files-preview-feedback" role="status">正在加载预览组件…</div>;

function rendererUnavailable(renderer: string) {
  console.warn("[tmux-file-preview] renderer load failed", { renderer });
  return { default: () => (
    <div className="tmux-files-message tmux-files-preview-feedback is-error" role="alert">
      预览组件加载失败，请刷新页面重试。也可复制全文或下载文件。
    </div>
  ) };
}

const CodeTextViewer = lazy<typeof import("./CodeTextViewer.js").CodeTextViewer>(() => import("./CodeTextViewer.js")
  .then(module => ({ default: module.CodeTextViewer }))
  .catch(() => rendererUnavailable("code")));
const MarkdownText = lazy(() => Promise.all([import("react-markdown"), import("remark-gfm")])
  .then(([{ default: Markdown }, { default: gfm }]) => ({
    default: ({ components, text }: { components: Components; text?: string }) =>
      <Markdown components={components} remarkPlugins={[gfm]}>{text}</Markdown>,
  })).catch(() => rendererUnavailable("markdown")));

type SessionFileAction = "view" | "download" | "copy" | "forward";
export type ForwardTarget = { path: string; name: string; downloadUrl: string };

export function SessionFileActionIcon({ action }: { action: SessionFileAction }): ReactElement {
  if (action === "view") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></svg>;
  }
  if (action === "download") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11m0 0 4-4m-4 4-4-4M4 16.5v3h16v-3" /></svg>;
  }
  if (action === "copy") {
    return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>;
  }
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m13 4 7 7-7 7" /><path d="M20 11H9a5 5 0 0 0-5 5v2" /></svg>;
}

export function FileForwardDialog({ sessionId, target, onClose, onForward }: {
  sessionId: string; target: ForwardTarget; onClose: () => void; onForward?: () => void;
}): ReactElement {
  const navigate = useNavigate();
  const [forwardPhase, setForwardPhase] = useState<"choose" | "preparing" | "ready">("choose");
  const [forwardError, setForwardError] = useState("");
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const forwardAbortRef = useRef<AbortController | null>(null);
  const forwardDialogRef = useRef<HTMLElement | null>(null);

  useMobileBack(true, onClose, 110);
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    forwardDialogRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", closeOnEscape, true);
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, onClose);
    return () => {
      forwardAbortRef.current?.abort();
      window.removeEventListener("keydown", closeOnEscape, true);
      window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, onClose);
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [onClose]);

  const forwardFileToSession = (path: string): void => {
    onForward?.();
    navigate(`/tmux-dashboard?session=${encodeURIComponent(sessionId)}`, {
      state: {
        sessionFileForward: {
          id: `${Date.now()}-${Math.random()}`,
          sessionId,
          text: path,
        },
      },
    });
  };

  const prepareForwardToApps = async (): Promise<void> => {
    if (forwardPhase === "preparing") return;
    setForwardError("");
    const controller = new AbortController();
    forwardAbortRef.current = controller;
    setForwardPhase("preparing");
    try {
      const path = target.downloadUrl;
      if (isMobileApp()) {
        await shareBridgeFileToApps(path, target.name, controller.signal);
        if (!controller.signal.aborted) onClose();
        return;
      }
      if (typeof navigator.share !== "function") throw new Error("当前浏览器不支持文件分享，请使用下载功能。");
      const response = await fetch(path, { signal: controller.signal });
      if (!response.ok) throw new Error(await responseError(response));
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const file = new File([blob], target.name, { type: shareFileType(target.name, blob.type) });
      if (typeof navigator.canShare === "function" && !navigator.canShare({ files: [file] })) {
        throw new Error("当前浏览器无法分享此文件，请使用下载功能。");
      }
      setPreparedFile(file);
      setForwardPhase("ready");
    } catch (failure) {
      if (controller.signal.aborted) return;
      setForwardError(failure instanceof Error ? failure.message : "文件分享失败，请重试。");
      setForwardPhase("choose");
    }
  };

  const openBrowserShare = async (): Promise<void> => {
    if (!preparedFile) return;
    setForwardError("");
    try {
      await navigator.share({ files: [preparedFile], title: preparedFile.name });
      onClose();
    } catch (failure) {
      if (failure instanceof Error && failure.name === "AbortError") return;
      setForwardError(failure instanceof Error ? failure.message : "无法打开系统分享，请重试或下载文件。");
    }
  };

  return (
    <div className="tmux-files-forward-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={forwardDialogRef} className="tmux-files-forward-dialog" role="dialog" aria-modal="true" aria-label="转发文件">
        <header><strong>转发文件</strong><button type="button" onClick={onClose} aria-label="关闭转发">×</button></header>
        <p className="tmux-files-forward-name" title={target.path}>{target.path}</p>
        {forwardError ? <p className="tmux-files-message is-error" role="alert">{forwardError}</p> : null}
        {forwardPhase === "preparing" ? <p className="tmux-files-forward-status" role="status">正在准备文件…</p> : null}
        <div className="tmux-files-forward-options">
          <button type="button" disabled={forwardPhase === "preparing"} onClick={() => forwardFileToSession(target.path)}>
            <strong>Session 聊天框</strong><span>将文件路径追加到草稿</span>
          </button>
          {forwardPhase === "ready" ? (
            <button type="button" onClick={() => void openBrowserShare()}><strong>打开系统分享</strong><span>选择接收文件的 App</span></button>
          ) : (
            <button type="button" disabled={forwardPhase === "preparing"} onClick={() => void prepareForwardToApps()}>
              <strong>其他 App</strong><span>分享文件本身</span>
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

function useBlobUrl(blob?: Blob): string | undefined {
  const [resource, setResource] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setResource({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return resource?.blob === blob ? resource?.url : undefined;
}

function LocalImage({ scope, path, alt }: { scope: PreviewScope; path: string; alt: string }): ReactElement {
  const [image, setImage] = useState<Blob>();
  const [error, setError] = useState(false);
  const url = useBlobUrl(image);
  useEffect(() => {
    const controller = new AbortController();
    void loadPreview(scope, path, controller.signal, true).then(file => setImage(file.blob))
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [scope, path]);
  return error ? <span>图片无法加载 · {alt}</span> : <img src={url} alt={alt} aria-busy={!url} />;
}

function MarkdownReader({ file, scope, onOpen, onError }: {
  file: PreviewFile; scope: PreviewScope; onOpen: (target: PreviewTarget) => void; onError: (error: string) => void;
}): ReactElement {
  const components = useMemo<Components>(() => ({
    table: ({ children }) => <div className="codex-markdown-table-scroll"><table>{children}</table></div>,
    img: ({ src, alt }) => {
      if (typeof src !== "string") return <span>{alt}</span>;
      if (file.relativePath && isBridgeApiPath(src.split(/[?#]/, 1)[0]!)) return <BridgeImage src={src} alt={alt ?? ""} />;
      if (/^(?:https?:)?\/\//i.test(src)) return <img referrerPolicy="no-referrer" src={src} alt={alt ?? ""} />;
      const local = previewLink(file.path, src, file.root);
      return local ? <LocalImage scope={scope} path={local.path} alt={alt ?? ""} /> : <span>{alt || "图片路径无效"}</span>;
    },
    a: ({ href, children, title }) => {
      if (!href) return <span>{children}</span>;
      if (href.startsWith("#")) return <a href={href}>{children}</a>;
      if (/^(?:https?:\/\/|\/\/|mailto:|tel:)/i.test(href)) {
        return <a href={href} title={title} target="_blank" rel="noreferrer" onClick={event => {
          if (!isMobileApp() || !/^(?:https?:)?\/\//i.test(href)) return;
          event.preventDefault();
          void openBridgeExternal(href).catch(() => onError("无法打开此链接。"));
        }}>{children}</a>;
      }
      return <a href="#" title={title ?? href} onClick={event => {
        event.preventDefault();
        const target = previewLink(file.path, href, file.root);
        if (target) onOpen(target);
        else onError("文件链接无效或超出当前目录范围。");
      }}>{children}</a>;
    },
  }), [file, scope, onOpen, onError]);
  return (
    <article className="tmux-files-markdown codex-assistant-markdown" tabIndex={0}>
      <Suspense fallback={loadingRenderer}>
        <MarkdownText components={components} text={file.content} />
      </Suspense>
    </article>
  );
}

function HtmlReader({ file }: { file: PreviewFile }): ReactElement {
  // A separate document has its own restrictive response CSP. Never share the
  // Bridge origin with a report or execute its JS in a native plugin WebView.
  const interactive = file.inlineHtml === true && !isMobileApp();
  const [loading, setLoading] = useState(true);
  const staticHtml = interactive ? undefined : '<!doctype html><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; ' +
    'img-src data:; font-src data:; media-src data:; base-uri \'none\'; form-action \'none\'">' + file.content;
  return (
    <>
      {loading ? <div className="tmux-files-message tmux-files-preview-feedback" role="status">正在加载网页…</div> : null}
      {!interactive && /<script\b/i.test(file.content ?? "") ? (
        <small className="tmux-preview-html-hint">当前仅显示静态内容。交互式报告请使用新版 Bridge 的浏览器页面查看。</small>
      ) : null}
      <iframe className="tmux-preview-html" title={file.name}
        sandbox={interactive ? "allow-scripts" : ""} referrerPolicy="no-referrer"
        src={interactive ? file.downloadUrl + "?inline=html" : undefined}
        srcDoc={staticHtml} onLoad={() => setLoading(false)} />
    </>
  );
}

type OpenFile = { file: PreviewFile; target: PreviewTarget };

export function TmuxFilePreview({ sessionId, createdAt, root, initial, onClose }: PreviewScope & {
  initial: PreviewTarget; onClose: () => void;
}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<(() => void) | null>(null);
  const controller = useRef<AbortController | null>(null);
  const [opened, setOpened] = useState<OpenFile>();
  const [history, setHistory] = useState<PreviewTarget[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [source, setSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [forward, setForward] = useState(false);
  const closeForward = useCallback(() => setForward(false), []);
  const file = opened?.file;
  const mediaUrl = useBlobUrl(file?.blob);
  const scope = useMemo(() => ({ sessionId, createdAt, root: root ?? file?.root }), [sessionId, createdAt, root, file?.root]);
  const name = file?.name ?? initial.path.split("/").pop();
  useMobileBack(true, onClose, 100);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, onClose);
    return () => window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, onClose);
  }, [onClose]);

  const open = useCallback(async (target: PreviewTarget, operation: "initial" | "refresh" | "back" | "link", previous?: OpenFile) => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await loadPreview({ sessionId, createdAt, root: root ?? previous?.file.root }, target.path, next.signal);
      if (next.signal.aborted) return;
      if (operation === "back") setHistory(list => list.slice(0, -1));
      if (operation === "link" && previous) setHistory(list => [...list, previous.target].slice(-50));
      if (operation !== "refresh") setSource(Boolean(target.lineNumber));
      setZoom(1);
      setOpened({ target, file: result });
    } catch (failure) {
      if (next.signal.aborted) return;
      console.warn("[tmux-file-preview] load failed", {
        sessionId, operation, error: failure instanceof Error ? failure.name : "unknown",
        status: failure instanceof BridgeResponseError ? failure.status : undefined,
      });
      setError(failure instanceof Error ? failure.message : "无法加载预览。");
    } finally {
      if (!next.signal.aborted) setBusy(false);
    }
  }, [sessionId, createdAt, root]);
  useEffect(() => {
    void open(initial, "initial");
    return () => controller.current?.abort();
  }, [open, initial]);
  const openLink = useCallback((target: PreviewTarget) => void open(target, "link", opened), [open, opened]);
  const formatted = useMemo(() => {
    if (file?.mimeType !== "application/json" || !file.content) return null;
    try {
      // A formatted view must not silently round a 64-bit ID or drop keys.
      const formatted = JSON.stringify(JSON.parse(file.content), null, 2);
      const compact = (value: string) => value.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token.startsWith('"') ? token : "");
      return compact(file.content) === compact(formatted) ? formatted : null;
    } catch { return null; }
  }, [file]);
  const html = file?.type === "text" && file.content !== undefined && /\.html?$/i.test(file.name);
  const viewLabel = html ? "网页" : file?.type === "markdown" ? "阅读" : formatted !== null ? "格式化" : null;
  const copy = async (pathOnly: boolean) => {
    if (!file) return;
    setError("");
    setNotice("");
    try {
      if (file.type === "image" && file.blob && !pathOnly) {
        try {
          await copyImageToClipboard(file.blob);
          setNotice("已复制图片");
          return;
        } catch (failure) {
          if (isMobileApp()) throw failure;
          await copyTextToClipboard(file.path);
          setNotice("浏览器无法复制该图片，已复制文件路径。");
          return;
        }
      }
      await copyTextToClipboard(pathOnly ? file.path : file.content ?? "");
      setNotice(pathOnly ? "已复制文件路径" : "已复制原文");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法复制，请重试。");
    }
  };

  return createPortal(
    <dialog ref={dialog} className="tmux-files-preview" aria-label={"预览 " + name}
      onCancel={event => { event.preventDefault(); if (forward) closeForward(); else onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="tmux-preview-layout">
        <header className="tmux-preview-header">
          {history.length ? (
            <button type="button" aria-label="返回上一个文件预览" title="返回上一个文件" disabled={busy}
              onClick={() => void open(history.at(-1)!, "back", opened)}>←</button>
          ) : null}
          <div className="tmux-preview-title">
            <strong title={name}>{name}</strong>
            <small title={file?.path ?? initial.path}>{file?.path ?? initial.path}</small>
          </div>
          <div className="tmux-files-preview-actions">
            <button type="button" title="刷新预览" aria-label="刷新预览" disabled={busy}
              onClick={() => void open(opened?.target ?? initial, "refresh", opened)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v4h-4M4 17v-4h4M5.5 10a7 7 0 0 1 12-2L20 11M4 13l2.5 3a7 7 0 0 0 12-2" /></svg>
            </button>
            {file ? <>
              <a href={file.downloadUrl} download={file.name} target="_blank" rel="noreferrer" aria-label={"下载 " + file.name} title="下载" onClick={event => {
                if (!isMobileApp()) return;
                event.preventDefault();
                void downloadBridgeFile(file.downloadUrl, file.name).catch(failure => setError(failure.message));
              }}><SessionFileActionIcon action="download" /></a>
              <button type="button" aria-label={"转发 " + file.name} title="转发或分享" disabled={busy} onClick={() => setForward(true)}>
                <SessionFileActionIcon action="forward" />
              </button>
            </> : null}
            <button type="button" aria-label="关闭预览" title="关闭预览" onClick={onClose}>×</button>
          </div>
        </header>
        {file ? (
          <div className="tmux-preview-tools">
            {viewLabel ? (
              <div className="tmux-preview-mode" role="group" aria-label="查看模式">
                <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>{viewLabel}</button>
                <button type="button" aria-pressed={source} onClick={() => setSource(true)}>源码</button>
              </div>
            ) : file.type === "image" ? (
              <div className="tmux-preview-mode">
                <button type="button" aria-label="缩小" disabled={zoom <= 0.5} onClick={() => setZoom(zoom / 2)}>−</button>
                <button type="button" aria-label="重置缩放" onClick={() => setZoom(1)}>{zoom * 100}%</button>
                <button type="button" aria-label="放大" disabled={zoom >= 8} onClick={() => setZoom(zoom * 2)}>＋</button>
              </div>
            ) : null}
            <span>{formatFileSize(file.size)}</span>
            {(file.type === "text" && !html) || ((html || file.type === "markdown") && source) ? (
              <button type="button" title="查找" aria-label="查找" onClick={() => search.current?.()}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6" /><path d="m15 15 5 5" /></svg>
              </button>
            ) : null}
            <button type="button" onClick={() => void copy(true)}>复制路径</button>
            {file.content !== undefined || file.type === "image" ? (
              <button type="button" onClick={() => void copy(false)}>{file.type === "image" ? "复制图片" : "复制全文"}</button>
            ) : null}
          </div>
        ) : null}
        {busy ? <div className="tmux-files-message tmux-files-preview-feedback" role="status">正在读取文件…</div> : null}
        {error ? <div className="tmux-files-message tmux-files-preview-feedback is-error" role="alert">{error}</div>
          : notice ? <div className="tmux-files-message tmux-files-preview-feedback" role="status">{notice}</div> : null}
        {html && !source ? (
          <HtmlReader key={file.downloadUrl} file={file} />
        ) : file?.type === "markdown" && !source ? (
          <MarkdownReader key={file.downloadUrl} file={file} scope={scope} onOpen={openLink} onError={setError} />
        ) : file?.type === "image" ? (
          <div className="tmux-preview-image">
            <img src={mediaUrl} alt={file.name} style={{ width: zoom * 100 + "%" }}
              onError={() => setError("无法显示这张图片，可下载或分享后查看。")} />
          </div>
        ) : file?.type === "pdf" ? (
          <>
            <small className="tmux-preview-pdf-hint">若设备无法显示 PDF，可下载或分享至系统阅读器。</small>
            <iframe title={file.name} src={file.blob ? mediaUrl : file.downloadUrl + "?inline=pdf"} />
          </>
        ) : file?.type === "binary" ? (
          <p className="tmux-preview-unavailable">{file.tooLarge ? "文本预览上限为 2 MiB。" : "该文件暂不支持内嵌预览。"}可下载或分享后查看。</p>
        ) : file ? (
          <Suspense fallback={loadingRenderer}>
            <CodeTextViewer searchRef={search} fileName={file.name} text={(!source && formatted !== null ? formatted : file.content) ?? ""} lineNumber={opened?.target.lineNumber} />
          </Suspense>
        ) : null}
      </div>
      {forward && file ? <FileForwardDialog sessionId={sessionId}
        target={{ path: file.relativePath ?? file.path, name: file.name, downloadUrl: file.downloadUrl }}
        onClose={closeForward} onForward={onClose} /> : null}
    </dialog>,
    document.body,
  );
}
