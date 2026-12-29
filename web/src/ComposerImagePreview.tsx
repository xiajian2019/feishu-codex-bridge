import { useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { readComposerAsset, type ComposerAssetReference } from "./composer-asset-client.js";
import { imageSwipeDirection } from "./composer-image-swipe.js";
import { logDebugDiagnostic } from "./debug-log-capture.js";
import { getLocalDraftScope } from "./local-draft-scope.js";
import { readSharedAttachment } from "./shared-space-api.js";
import type { SharedSpaceComposerReference } from "./shared-space-composer.js";
import { useMobileBack } from "./use-mobile-back.js";

function useFileObjectUrl(file: File | null): string {
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(null);

  useEffect(() => {
    if (!file) {
      setPreview(null);
      return;
    }
    const url = URL.createObjectURL(file);
    logDebugDiagnostic("tmux-image-preview", "object-url-created", {
      contentType: file.type || "unknown",
      sizeBytes: file.size,
      sourceScheme: "blob",
    });
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return preview?.file === file ? preview.url : "";
}

function logImagePreviewResult(
  stage: "thumbnail-loaded" | "thumbnail-failed" | "lightbox-loaded" | "lightbox-failed",
  file: File,
  image: HTMLImageElement,
): void {
  logDebugDiagnostic("tmux-image-preview", stage, {
    contentType: file.type || "unknown",
    sizeBytes: file.size,
    sourceScheme: image.currentSrc.startsWith("blob:") ? "blob" : image.currentSrc.startsWith("data:") ? "data" : "other",
    naturalWidth: image.naturalWidth,
    naturalHeight: image.naturalHeight,
    complete: image.complete,
  });
}

export function ImagePreview({ file, onOpen }: { file: File; onOpen: () => void }): ReactElement {
  const previewUrl = useFileObjectUrl(file);
  return (
    <button
      className="dashboard-composer-image-preview"
      type="button"
      aria-label={"Preview " + file.name}
      title="点击放大预览"
      onClick={onOpen}
    >
      {previewUrl ? (
        <img
          src={previewUrl}
          alt={file.name}
          onLoad={(event) => logImagePreviewResult("thumbnail-loaded", file, event.currentTarget)}
          onError={(event) => logImagePreviewResult("thumbnail-failed", file, event.currentTarget)}
        />
      ) : <span>IMG</span>}
    </button>
  );
}

type ComposerPreviewAsset = ComposerAssetReference | SharedSpaceComposerReference;
export type ComposerPreviewItem = { id: string; name: string; file?: File; asset?: ComposerPreviewAsset };
function previewAssetId(asset: ComposerPreviewAsset): string { return "messageId" in asset ? asset.messageId : asset.assetId; }
async function readPreviewAsset(asset: ComposerPreviewAsset, sessionId: string, signal: AbortSignal, thumbnail = false): Promise<Blob | null> {
  if ("messageId" in asset) {
    const scope = getLocalDraftScope();
    if (!scope) throw new Error("设备授权已变化。");
    const blob = await readSharedAttachment(scope, asset.messageId, signal);
    return new Blob([blob], { type: asset.contentType });
  }
  return readComposerAsset(sessionId, asset.sessionCreatedAt, asset.assetId, signal, thumbnail);
}

export function RemoteImagePreview({ asset, sessionId, onOpen }: { asset: ComposerPreviewAsset; sessionId: string; onOpen: () => void }): ReactElement {
  const [preview, setPreview] = useState<{ id: string; url: string } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const assetId = previewAssetId(asset);
  useEffect(() => {
    const controller = new AbortController();
    let url = "";
    setPreview(null);
    setUnavailable(false);
    const timer = window.setTimeout(() => {
      void readPreviewAsset(asset, sessionId, controller.signal, true).then((blob) => {
        if (controller.signal.aborted || !blob) return;
        url = URL.createObjectURL(blob);
        setPreview({ id: assetId, url });
      }).catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [assetId, asset.sessionCreatedAt, sessionId]);
  return <button className="dashboard-composer-image-preview" type="button" aria-label={"Preview " + asset.name} title={unavailable ? "图片暂不可用，点击重试" : "点击放大预览"} onClick={onOpen}>
    {preview?.id === assetId ? <img src={preview.url} alt={asset.name} /> : <span>{unavailable ? "不可用" : "IMG"}</span>}
  </button>;
}

export function ImageLightbox({ source, sessionId, position, total, onNavigate, onClose }: {
  source: ComposerPreviewItem;
  sessionId: string | null;
  position: number;
  total: number;
  onNavigate: (direction: -1 | 1) => void;
  onClose: () => void;
}): ReactElement {
  useMobileBack(true, onClose, 500);
  const [remoteFile, setRemoteFile] = useState<{ id: string; file: File } | null>(null);
  const [remoteError, setRemoteError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setRemoteFile(null);
    setRemoteError("");
    const timer = window.setTimeout(() => {
      if (source.asset && sessionId) {
        const asset = source.asset;
        void readPreviewAsset(asset, sessionId, controller.signal).then((blob) => {
          if (!controller.signal.aborted && blob) setRemoteFile({ id: previewAssetId(asset), file: new File([blob], asset.name, { type: asset.contentType || blob.type }) });
        }).catch((error: unknown) => { if (!controller.signal.aborted) setRemoteError(error instanceof Error ? `图片暂不可用：${error.message}` : "图片暂不可用。"); });
      }
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [source.id, source.asset && previewAssetId(source.asset), source.asset?.sessionCreatedAt, sessionId]);
  const file = source.file ?? (remoteFile && source.asset && remoteFile.id === previewAssetId(source.asset) ? remoteFile.file : null);
  const previewUrl = useFileObjectUrl(file);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const touchStartRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const onCloseRef = useRef(onClose);
  const onNavigateRef = useRef(onNavigate);
  onCloseRef.current = onClose;
  onNavigateRef.current = onNavigate;

  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [source.id]);

  useEffect(() => {
    const previousFocus = document.activeElement;
    closeButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        onNavigateRef.current(event.key === "ArrowLeft" ? -1 : 1);
      } else if (event.key === "Tab") {
        const buttons = [...(dialogRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === buttons.length - 1)) {
          event.preventDefault();
          (event.shiftKey ? buttons[buttons.length - 1] : buttons[0])?.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <div
      ref={dialogRef}
      className="dashboard-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={"Preview " + source.name}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {total > 1 ? <div className="dashboard-image-lightbox-navigation">
        <button type="button" aria-label="上一张图片" disabled={position === 0} onClick={() => onNavigate(-1)}>‹</button>
        <span aria-live="polite">{position + 1} / {total}</span>
        <button type="button" aria-label="下一张图片" disabled={position === total - 1} onClick={() => onNavigate(1)}>›</button>
      </div> : null}
      <button ref={closeButtonRef} className="dashboard-image-lightbox-close" type="button" aria-label="关闭图片预览" onClick={onClose}>×</button>
      <div
        ref={contentRef}
        className="dashboard-image-lightbox-content"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          touchStartRef.current = event.touches.length === 1 && touch && (window.visualViewport?.scale ?? 1) <= 1.01
            ? { id: touch.identifier, x: touch.clientX, y: touch.clientY }
            : null;
        }}
        onTouchMove={(event) => {
          if (event.touches.length !== 1) touchStartRef.current = null;
        }}
        onTouchCancel={() => { touchStartRef.current = null; }}
        onTouchEnd={(event) => {
          const start = touchStartRef.current;
          touchStartRef.current = null;
          if (!start || event.touches.length !== 0 || (window.visualViewport?.scale ?? 1) > 1.01) return;
          const touch = Array.from(event.changedTouches).find((item) => item.identifier === start.id);
          if (!touch) return;
          const direction = imageSwipeDirection(touch.clientX - start.x, touch.clientY - start.y);
          if (direction === null) return;
          if (event.cancelable) event.preventDefault();
          onNavigate(direction);
        }}
      >
        {previewUrl ? (
          <img
            src={previewUrl}
            alt={source.name}
            onLoad={(event) => { if (file) logImagePreviewResult("lightbox-loaded", file, event.currentTarget); }}
            onError={(event) => { if (file) logImagePreviewResult("lightbox-failed", file, event.currentTarget); }}
          />
        ) : <span>{remoteError || "图片加载中…"}</span>}
      </div>
    </div>,
    document.body,
  );
}
