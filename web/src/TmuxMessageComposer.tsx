import {
  AssistantRuntimeProvider,
  AttachmentPrimitive,
  ComposerPrimitive,
  useAui,
  useAuiState,
  useLocalRuntime,
  type AssistantRuntime,
  type AttachmentAdapter,
  type ChatModelAdapter,
  type ThreadUserMessage,
} from "@assistant-ui/react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type FormEvent, type ReactElement } from "react";
import { createPortal } from "react-dom";

import {
  beginDebugLogCapture,
  cancelDebugLogCapture,
  finishDebugLogCapture,
  isDebugLogCaptureActive,
  isDebugLogCapturePaused,
  logDebugDiagnostic,
  subscribeDebugLogCapture,
} from "./debug-log-capture.js";
import { useCompactComposerActions, useComposerShortcuts } from "./use-composer-shortcuts.js";
import {
  type ShortcutCategory,
  type ShortcutDefinition,
  type TerminalShortcut,
} from "./tmux-shortcuts.js";
import {
  clearDraftAttachments,
  clearDraftMetadata,
  loadDraftAttachment,
  loadDraftMetadata,
  saveDraftAttachment,
  saveDraftMetadata,
  type DraftAttachment,
} from "./tmux-draft-store.js";
import { useComposerCommands } from "./ComposerCommandPicker.js";
import { useComposerSkills } from "./ComposerSkillPicker.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_EVENT, LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT } from "./local-draft-scope.js";
import { isMobileApp, shareMobileBlob } from "./mobile-runtime.js";
import { useMobileBack } from "./use-mobile-back.js";
import { uploadFileInChunks, type DownloadUploadPhase, type UploadMetric } from "./download-upload.js";
import { ImageLightbox, ImagePreview, RemoteImagePreview, type ComposerPreviewItem } from "./ComposerImagePreview.js";
import { ComposerTransferReceiver } from "./ComposerTransferReceiver.js";
import { appendComposerTransferText } from "./composer-transfer-text.js";
import { prepareSharedSpaceComposerImport, sharedSpaceComposerAttachment, sharedSpaceComposerFromAttachment } from "./shared-space-composer.js";
import { resolveSharedComposerAttachments } from "./shared-space-api.js";
import { TmuxDirectionPad } from "./TmuxDirectionPad.js";
import { IosVoiceSend } from "./IosVoiceSend.js";
import { voiceDraftExceedsTerminalLimit } from "./ios-voice-contract.js";
import { ComposerAssetRequestError, acknowledgeComposerAdoption, adoptComposerTransfer, composerAssetAttachment, composerAssetFromAttachment, pendingComposerAdoptions, releaseComposerAsset, resolveComposerAssets, supportsComposerAssets, touchComposerAssets, type ComposerAssetAdoption } from "./composer-asset-client.js";
import { applyComposerAssetAdoption, serializeComposerDraftAttachments } from "./composer-asset-draft.js";
import { shouldAcceptComposerDraftSnapshot } from "./tmux-draft-snapshot-guard.js";
import { createComposerImeGuard } from "./composer-ime.js";
import { createPasteAttachmentQueue } from "./composer-paste-attachments.js";
import type { RequirementAttachment } from "./workbench-api.js";
import { ScheduleTimePicker } from "./ScheduleTimePicker.js";
import { delayedScheduleTime, resolveScheduleTime, type ScheduleTime } from "./schedule-time.js";

const TmuxShortcutPalette = lazy(() => import("./TmuxShortcutPalette.js").then((module) => ({ default: module.TmuxShortcutPalette })));

const API_ROOT = "/tmux-dashboard/api";

type HotDraftRecovery = { callbacks: Set<() => void>; timer: number };
const hotDraftRecovery: HotDraftRecovery = import.meta.hot?.data.hotDraftRecovery ?? { callbacks: new Set(), timer: 0 };
if (import.meta.hot) {
  const hot = import.meta.hot;
  hot.data.hotDraftRecovery = hotDraftRecovery;
  const afterUpdate = (): void => {
    window.clearTimeout(hotDraftRecovery.timer);
    hotDraftRecovery.timer = window.setTimeout(() => { for (const callback of hotDraftRecovery.callbacks) callback(); }, 250);
  };
  hot.on("vite:afterUpdate", afterUpdate);
  hot.dispose(() => hot.off("vite:afterUpdate", afterUpdate));
}

export type ComposerSubmissionResult = { ok: boolean; message?: string };
export type { TerminalShortcut };
export type SessionFileForwardImage = { name: string; url: string };
export type SessionFileForwardRequest = { id: string; sessionId: string; text: string; images?: SessionFileForwardImage[]; sharedSpaceMessageId?: string; sharedSpaceMessageIds?: string[]; sessionCreatedAt?: number; scope?: string };

type TmuxMessageComposerProps = {
  pageActive?: boolean;
  sessionId: string | null;
  sessionCreatedAt: number | null;
  sessionFileForward: SessionFileForwardRequest | null;
  onSessionFileForwardConsumed: (requestId: string) => void;
  diagnosticSessionActive: boolean;
  disabled: boolean;
  sendDisabled: boolean;
  sending: boolean;
  codexCommandsEnabled: boolean;
  placeholder: string;
  onSubmit: (text: string) => Promise<ComposerSubmissionResult>;
  onSchedule: (id: string, text: string, attachments: RequirementAttachment[], scheduledAt: number) => Promise<ComposerSubmissionResult>;
  onSubmitCommand: (text: string) => Promise<ComposerSubmissionResult>;
  onAttachmentError: (message: string) => void;
  onOpenFiles: () => void;
  onTerminalShortcut: (shortcut: TerminalShortcut) => Promise<ComposerSubmissionResult>;
  onTerminalSequence: (sequence: string) => Promise<ComposerSubmissionResult>;
  onScrollToTop: () => void;
  onScrollToBottom: () => void;
  onExportScrollDiagnostics: () => void;
};

type AttachmentUploadProgress = {
  bytes: number;
  total: number;
  phase: DownloadUploadPhase;
};

async function uploadAttachment(
  file: File,
  signal: AbortSignal,
  onProgress: (progress: AttachmentUploadProgress) => void,
): Promise<string> {
  let phase: DownloadUploadPhase = "preparing";
  let bytes = 0;
  const uploaded = await uploadFileInChunks(file, {
    endpoint: API_ROOT + "/attachments/uploads",
    parallel: true,
    signal,
    onPhase: (nextPhase) => {
      phase = nextPhase;
      if (phase === "saving") bytes = file.size;
      onProgress({ bytes, total: file.size, phase });
    },
    onProgress: (nextBytes, saving) => {
      bytes = nextBytes;
      onProgress({ bytes, total: file.size, phase: saving ? "saving" : phase });
    },
    onMetric: (metric: UploadMetric) => logDebugDiagnostic("tmux-upload", metric.type, metric),
  });
  return uploaded.filePath;
}

function escapePromptAttribute(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function fetchForwardImage(image: SessionFileForwardImage, signal: AbortSignal): Promise<File> {
  let url: URL;
  try {
    url = new URL(image.url, window.location.href);
  } catch {
    throw new Error("转发图片地址无效。");
  }
  const page = new URL(window.location.href);
  if (url.origin !== page.origin || !url.pathname.startsWith("/tmux-dashboard/api/attachments/images/")) {
    throw new Error("转发图片不属于当前 Bridge。");
  }
  const response = await fetch(url.pathname + url.search, { credentials: "same-origin", signal });
  if (!response.ok) throw new Error(`读取转发图片失败（${response.status}）。`);
  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) throw new Error("转发附件不是图片。");
  return new File([blob], image.name.trim() || "转发图片", { type: blob.type });
}

function downloadDebugLog(file: File): void | Promise<void> {
  if (isMobileApp()) return shareMobileBlob(file, file.name);
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

type ComposerFieldsProps = TmuxMessageComposerProps & {
  preparing: boolean;
  assetResolving: boolean;
  attachmentProgress: Readonly<Record<string, AttachmentUploadProgress>>;
  onSendStart: () => void;
  onScheduleStart: (at: number) => void;
  onImportAssets: (adoption: ComposerAssetAdoption) => Promise<void>;
  onDraftUserAction: () => void;
};

function ComposerFields({ pageActive = true, sessionId, sessionCreatedAt, diagnosticSessionActive, disabled, sendDisabled, sending, codexCommandsEnabled, placeholder, preparing, assetResolving, attachmentProgress, onSendStart, onSubmit, onSubmitCommand, onAttachmentError, onOpenFiles, onTerminalShortcut, onTerminalSequence, onScrollToTop, onScrollToBottom, onExportScrollDiagnostics, onImportAssets, onDraftUserAction, onScheduleStart }: ComposerFieldsProps): ReactElement {
  const aui = useAui();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [directionPadOpen, setDirectionPadOpen] = useState(false);
  const [directionPadShortcutMode, setDirectionPadShortcutMode] = useState<"closed" | "expanded">("closed");
  const [shortcutCategory, setShortcutCategory] = useState<ShortcutCategory>("favorites");
  const { shortcutStore, composerShortcuts, handleShortcutUse } = useComposerShortcuts();
  const [preview, setPreview] = useState<{ items: ComposerPreviewItem[]; position: number } | null>(null);
  const [phoneTransferOpen, setPhoneTransferOpen] = useState(false);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const compactComposerActions = useCompactComposerActions();
  const [reservedComposerSize, setReservedComposerSize] = useState<{ height: number; marginTop: number; marginBottom: number } | null>(null);
  useMobileBack(editorExpanded, () => setEditorExpanded(false), 40, { restoreFocus: false });
  const [scheduleTime, setScheduleTime] = useState<ScheduleTime | null>(null);
  const [scheduleError, setScheduleError] = useState("");
  useMobileBack(scheduleTime !== null, () => setScheduleTime(null), 90);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [addingDroppedFiles, setAddingDroppedFiles] = useState(false);
  const [pendingPastes, setPendingPastes] = useState(0);
  const [pasteNotice, setPasteNotice] = useState(false);
  const pasteActiveRef = useRef(true);
  const pasteNoticeTimerRef = useRef(0);
  const pasteQueueRef = useRef<ReturnType<typeof createPasteAttachmentQueue> | null>(null);
  if (!pasteQueueRef.current) pasteQueueRef.current = createPasteAttachmentQueue(aui.composer, () => pasteActiveRef.current);
  useEffect(() => {
    pasteActiveRef.current = true;
    return () => {
      pasteActiveRef.current = false;
      window.clearTimeout(pasteNoticeTimerRef.current);
    };
  }, []);
  useEffect(() => setPreview(null), [sessionId]);
  useMobileBack(shortcutsOpen, () => setShortcutsOpen(false), 61);
  useMobileBack(directionPadOpen, () => setDirectionPadOpen(false), 60, { escape: false, restoreFocus: false });
  const [debugLogActive, setDebugLogActive] = useState(() => isDebugLogCaptureActive());
  const [debugLogBusy, setDebugLogBusy] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const [voiceInputFocused, setVoiceInputFocused] = useState(false);
  const [voiceInputSlot, setVoiceInputSlot] = useState<HTMLDivElement | null>(null);
  const composerText = useAuiState((state) => state.composer.text);
  const composerCanSend = useAuiState((state) => state.composer.canSend);
  const voiceTextTooLong = voiceAvailable && voiceDraftExceedsTerminalLimit(composerText);
  const inputDisabled = disabled || sending || preparing || debugLogBusy;
  const addingAttachments = addingDroppedFiles || pendingPastes > 0;
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const slashSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const insertComposerSlash = (): void => {
    const text = aui.composer.getState().text;
    const selection = slashSelectionRef.current ?? { start: text.length, end: text.length };
    const start = Math.min(selection.start, text.length);
    const end = Math.max(start, Math.min(selection.end, text.length));
    slashSelectionRef.current = null;
    onDraftUserAction();
    aui.composer.setText(text.slice(0, start) + "/" + text.slice(end));
    window.requestAnimationFrame(() => {
      if (!compactComposerActions) inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.setSelectionRange(start + 1, start + 1);
    });
  };
  const commands = useComposerCommands({
    input: inputRef,
    enabled: codexCommandsEnabled && !!sessionId && !inputDisabled && !sendDisabled && !addingAttachments && !voiceBusy,
    store: shortcutStore,
    send: shortcut => {
      void handleShortcutUse(shortcut.id);
      return onSubmitCommand(shortcut.value);
    },
    clearQuery: text => {
      if (aui.composer.getState().text !== text) return;
      onDraftUserAction();
      aui.composer.setText("");
    },
    compact: compactComposerActions,
    insertSlash: insertComposerSlash,
  });
  const voiceControlsDisabled = inputDisabled || sendDisabled || addingAttachments || commands.sending;
  const controlsDisabled = voiceControlsDisabled || voiceBusy;
  const debugLogControlsDisabled = sending || preparing || debugLogBusy || (disabled && !debugLogActive);
  useEffect(() => {
    if (controlsDisabled) setDraggingFiles(false);
  }, [controlsDisabled]);
  const composerFormRef = useRef<HTMLFormElement | null>(null);
  const imeGuard = useRef(createComposerImeGuard()).current;
  const skills = useComposerSkills({
    input: inputRef, sessionId, sessionCreatedAt,
    getText: () => aui.composer.getState().text,
    setText: text => aui.composer.setText(text),
    onOpen: () => setDirectionPadOpen(false),
  });
  useEffect(() => {
    if (!voiceBusy) return;
    skills.close();
    commands.close();
    setShortcutsOpen(false);
    setDirectionPadOpen(false);
  }, [voiceBusy]);
  const diagnosticActiveRef = useRef(diagnosticSessionActive);
  diagnosticActiveRef.current = diagnosticSessionActive;
  useEffect(() => subscribeDebugLogCapture((active) => setDebugLogActive(active)), []);

  useEffect(() => () => cancelDebugLogCapture(), []);

  useEffect(() => {
    const form = composerFormRef.current;
    const workspace = form?.parentElement;
    const terminalFrame = workspace?.querySelector<HTMLElement>(".dashboard-terminal-frame");
    const viewport = window.visualViewport;
    if (!form || !workspace || !terminalFrame || !viewport || !window.matchMedia("(max-width: 760px)").matches) return;

    const instance = Math.round(performance.now());
    let focusCycle = 0;
    let sequence = 0;
    let animationFrame = 0;
    let settleTimer = 0;
    const focusTimers = new Set<number>();
    const rectSnapshot = (element: HTMLElement): object => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width };
    };
    const logViewport = (event: string, detail: object = {}): void => {
      if (!isDebugLogCaptureActive() || !diagnosticActiveRef.current || isDebugLogCapturePaused()) return;
      const rect = form.getBoundingClientRect();
      const style = getComputedStyle(form);
      const snapshot = JSON.stringify({
        layoutVersion: "viewport-shell-v1",
        instance, sequence: ++sequence, focusCycle, event,
        ms: Math.round(performance.now()),
        focused: form.contains(document.activeElement),
        activeTag: document.activeElement?.tagName,
        visibility: document.visibilityState,
        window: { innerHeight: window.innerHeight, innerWidth: window.innerWidth, scrollY: window.scrollY },
        document: {
          clientHeight: document.documentElement.clientHeight,
          scrollHeight: document.documentElement.scrollHeight,
          scrollTop: document.documentElement.scrollTop,
          bodyScrollTop: document.body.scrollTop,
        },
        visual: {
          height: viewport.height, width: viewport.width,
          offsetTop: viewport.offsetTop, pageTop: viewport.pageTop, scale: viewport.scale,
        },
        viewportShell: {
          active: document.documentElement.classList.contains("tmux-mobile-viewport"),
          height: document.documentElement.style.getPropertyValue("--tmux-viewport-height"),
          top: document.documentElement.style.getPropertyValue("--tmux-viewport-top"),
          rect: rectSnapshot(document.getElementById("root")!),
        },
        composer: {
          ...rectSnapshot(form), position: style.position, rectBottom: rect.bottom,
          cssBottom: style.bottom,
          inputFontSize: getComputedStyle(form.querySelector("textarea") ?? form).fontSize,
        },
        terminal: {
          ...rectSnapshot(terminalFrame), flex: terminalFrame.style.flex,
          marginBottom: getComputedStyle(terminalFrame).marginBottom,
        },
        workspace: rectSnapshot(workspace),
        shellBottomMinusComposerBottom: document.getElementById("root")!.getBoundingClientRect().bottom - rect.bottom,
        pageScrollMinusViewportTop: window.scrollY - viewport.offsetTop,
        ...detail,
      });
      console.info("[tmux-keyboard] " + snapshot);
    };
    const scheduleSamples = (source: string): void => {
      if (!isDebugLogCaptureActive() || !diagnosticActiveRef.current || isDebugLogCapturePaused()) return;
      window.cancelAnimationFrame(animationFrame);
      window.clearTimeout(settleTimer);
      animationFrame = window.requestAnimationFrame(() => logViewport(source + ":raf"));
      settleTimer = window.setTimeout(() => logViewport(source + ":settled-300ms"), 300);
    };
    const sampleViewport = (source: string): void => {
      logViewport(source);
      scheduleSamples(source);
    };
    const onVisualResize = (): void => sampleViewport("visual.resize");
    const onVisualScroll = (): void => sampleViewport("visual.scroll");
    const onWindowResize = (): void => sampleViewport("window.resize");
    const onWindowScroll = (): void => sampleViewport("window.scroll");
    const onFocus = (event: FocusEvent): void => {
      if (!(event.target instanceof HTMLTextAreaElement)) return;
      if (event.type === "focusin") {
        focusCycle++;
      }
      if (!isDebugLogCaptureActive() || !diagnosticActiveRef.current || isDebugLogCapturePaused()) return;
      logViewport(event.type);
      // Capture even if WebKit does not dispatch a final viewport event.
      for (const delay of [100, 350, 700]) {
        const timer = window.setTimeout(() => {
          focusTimers.delete(timer);
          logViewport(event.type + ":" + delay + "ms");
        }, delay);
        focusTimers.add(timer);
      }
    };
    const resizeObserver = new ResizeObserver(() => sampleViewport("composer.resize"));
    const terminalObserver = new ResizeObserver(() => logViewport("terminal.resize"));
    const onCaptureChange = (active: boolean): void => {
      if (active) {
        sequence = 0;
        sampleViewport("capture-start");
      }
    };
    const unsubscribeCapture = subscribeDebugLogCapture(onCaptureChange);
    resizeObserver.observe(form);
    terminalObserver.observe(terminalFrame);
    viewport.addEventListener("resize", onVisualResize);
    viewport.addEventListener("scroll", onVisualScroll);
    window.addEventListener("resize", onWindowResize);
    window.addEventListener("scroll", onWindowScroll, { passive: true });
    form.addEventListener("focusin", onFocus);
    form.addEventListener("focusout", onFocus);
    sampleViewport("mount");

    return () => {
      logViewport("unmount");
      resizeObserver.disconnect();
      terminalObserver.disconnect();
      window.cancelAnimationFrame(animationFrame);
      window.clearTimeout(settleTimer);
      focusTimers.forEach((timer) => window.clearTimeout(timer));
      viewport.removeEventListener("resize", onVisualResize);
      viewport.removeEventListener("scroll", onVisualScroll);
      window.removeEventListener("resize", onWindowResize);
      window.removeEventListener("scroll", onWindowScroll);
      form.removeEventListener("focusin", onFocus);
      form.removeEventListener("focusout", onFocus);
      unsubscribeCapture();
    };
  }, []);

  useEffect(() => {
    if (!shortcutsOpen || !composerFormRef.current) {
      document.documentElement.style.removeProperty("--dashboard-shortcut-bottom");
      document.documentElement.style.removeProperty("--dashboard-shortcut-max-height");
      return;
    }
    const form = composerFormRef.current;

    const updateBottomOffset = (): void => {
      const workspaceRect = form.parentElement?.getBoundingClientRect();
      const rect = form.getBoundingClientRect();
      if (!workspaceRect) return;
      const viewport = window.visualViewport;
      const dialog = document.querySelector<HTMLElement>(".dashboard-shortcut-dialog");
      const dialogRect = dialog?.getBoundingClientRect();
      const anchorTop = editorExpanded
        ? form.querySelector<HTMLElement>(".dashboard-composer-actions")?.getBoundingClientRect().top ?? rect.top
        : rect.top;
      const bottom = Math.max(0, workspaceRect.bottom - anchorTop + 8);
      const maxHeight = Math.max(0, anchorTop - workspaceRect.top - 16);
      document.documentElement.style.setProperty(
        "--dashboard-shortcut-bottom",
        bottom + "px",
      );
      document.documentElement.style.setProperty(
        "--dashboard-shortcut-max-height",
        maxHeight + "px",
      );
      logDebugDiagnostic("tmux-shortcut", "layout", {
        open: shortcutsOpen,
        activeTag: document.activeElement?.tagName,
        viewport: viewport ? { height: viewport.height, offsetTop: viewport.offsetTop, pageTop: viewport.pageTop } : null,
        workspace: { top: workspaceRect.top, bottom: workspaceRect.bottom, height: workspaceRect.height },
        composer: { top: rect.top, bottom: rect.bottom, height: rect.height },
        dialog: dialog ? {
          view: dialog.dataset.shortcutView,
          top: dialogRect?.top,
          bottom: dialogRect?.bottom,
          height: dialogRect?.height,
          maxHeight: getComputedStyle(dialog).maxHeight,
          overflow: getComputedStyle(dialog).overflow,
        } : null,
        cssBottom: bottom + "px",
        cssMaxHeight: maxHeight + "px",
      });
    };
    const observer = new ResizeObserver(updateBottomOffset);
    observer.observe(form);
    if (form.parentElement) observer.observe(form.parentElement);
    window.addEventListener("resize", updateBottomOffset);
    window.visualViewport?.addEventListener("resize", updateBottomOffset);
    window.visualViewport?.addEventListener("scroll", updateBottomOffset);
    updateBottomOffset();

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateBottomOffset);
      window.visualViewport?.removeEventListener("resize", updateBottomOffset);
      window.visualViewport?.removeEventListener("scroll", updateBottomOffset);
      document.documentElement.style.removeProperty("--dashboard-shortcut-bottom");
      document.documentElement.style.removeProperty("--dashboard-shortcut-max-height");
    };
  }, [shortcutsOpen, editorExpanded]);

  const openShortcutPalette = (category: ShortcutCategory): void => {
    setDirectionPadOpen(false);
    if (shortcutsOpen && shortcutCategory === category) {
      setShortcutsOpen(false);
      return;
    }
    setShortcutCategory(category);
    setShortcutsOpen(true);
  };

  const toggleDebugLogCapture = async (): Promise<void> => {
    const captureActive = isDebugLogCaptureActive();
    if (debugLogControlsDisabled) return;
    if (!captureActive) {
      beginDebugLogCapture();
      return;
    }

    setDebugLogBusy(true);
    try {
      const file = finishDebugLogCapture();
      if (!file) return;
      if (import.meta.env.DEV) await aui.composer.addAttachment(file);
      else {
        const download = downloadDebugLog(file);
        if (download) await download;
      }
    } catch (error) {
      onAttachmentError(error instanceof Error ? error.message : "Could not attach the debug log.");
    } finally {
      setDebugLogBusy(false);
    }
  };

  const composerShortcutsFor = (mode: "closed" | "expanded"): ShortcutDefinition[] =>
    composerShortcuts.filter((shortcut) => shortcut.displayMode === mode || shortcut.displayMode === "both");

  const activeComposerShortcuts = composerShortcutsFor(shortcutsOpen ? "expanded" : "closed");
  const scrollShortcuts = composerShortcutsFor(directionPadShortcutMode).filter((shortcut) => shortcut.actionKey === "scroll-top" || shortcut.actionKey === "scroll-bottom");
  const toolbarShortcuts = compactComposerActions
    ? activeComposerShortcuts.filter((shortcut) => shortcut.actionKey !== "scroll-top" && shortcut.actionKey !== "scroll-bottom")
    : [...activeComposerShortcuts];
  if (!compactComposerActions) {
    const firstScrollIndex = toolbarShortcuts.findIndex((shortcut) => shortcut.actionKey === "scroll-top" || shortcut.actionKey === "scroll-bottom");
    const fileIndex = toolbarShortcuts.findIndex((shortcut) => shortcut.actionKey === "session-files");
    if (firstScrollIndex !== -1 && fileIndex > firstScrollIndex) {
      toolbarShortcuts.splice(firstScrollIndex, 0, toolbarShortcuts.splice(fileIndex, 1)[0]!);
    }
  }

  // Keep the fixed slash next to the skill picker even when other shortcuts are reordered.
  const skillIndex = toolbarShortcuts.findIndex((shortcut) => shortcut.actionKey === "skill-picker");
  const slashIndex = toolbarShortcuts.findIndex((shortcut) => shortcut.actionKey === "insert-slash");
  if (skillIndex !== -1 && slashIndex !== -1 && slashIndex !== skillIndex + 1) {
    const [slash] = toolbarShortcuts.splice(slashIndex, 1);
    const updatedSkillIndex = toolbarShortcuts.findIndex((shortcut) => shortcut.actionKey === "skill-picker");
    toolbarShortcuts.splice(updatedSkillIndex + 1, 0, slash!);
  }

  const renderComposerAction = (shortcut: ShortcutDefinition, inDirectionPad = false): ReactElement | null => {
    const track = (): void => { void handleShortcutUse(shortcut.id); };
    const terminalAction = (value: string): ReactElement => (
      <button key={shortcut.id} className={`dashboard-keybar-button is-icon${shortcut.actionKey === "terminal-enter" ? " is-enter" : ""}`} type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.detail || shortcut.title} disabled={controlsDisabled} onClick={() => { setShortcutsOpen(false); track(); void onTerminalShortcut(value as TerminalShortcut); }}>
        {shortcut.actionKey === "terminal-enter"
          ? <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20 4v7a4 4 0 0 1-4 4H4m5-5-5 5 5 5" /></svg>
          : shortcut.title}
      </button>
    );
    switch (shortcut.actionKey) {
      case "attachment":
        return <ComposerPrimitive.AddAttachment key={shortcut.id} className="dashboard-keybar-button is-attachment" type="button" multiple disabled={controlsDisabled} onClick={() => { releaseComposerSize(); track(); }}>{shortcut.title === "附件" ? "＋" : shortcut.title}</ComposerPrimitive.AddAttachment>;
      case "phone-transfer":
        return <button key={shortcut.id} className="dashboard-keybar-button is-phone-transfer" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.detail || shortcut.title} disabled={!sessionId || controlsDisabled} onClick={() => { track(); setShortcutsOpen(false); setDirectionPadOpen(false); setPhoneTransferOpen(true); }}>{shortcut.title || "手机"}</button>;
      case "skill-picker":
        return <button key={shortcut.id} ref={skills.button} className="dashboard-keybar-button is-skill-picker" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.detail || shortcut.title} aria-haspopup="dialog" aria-expanded={skills.isOpen} disabled={!sessionId || controlsDisabled} onPointerDown={skills.rememberSelection} onClick={() => { track(); skills.toggle(); }}>{shortcut.title || "$"}</button>;
      case "insert-slash":
        return <button key={shortcut.id} ref={commands.button} className="dashboard-keybar-button is-skill-picker" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.detail || shortcut.title} aria-haspopup="dialog" aria-expanded={commands.shortcutOpen} disabled={inputDisabled || addingAttachments || commands.sending || voiceBusy} onPointerDown={() => {
          const input = inputRef.current;
          if (input) slashSelectionRef.current = { start: input.selectionStart, end: input.selectionEnd };
        }} onClick={() => {
          track();
          skills.close();
          setDirectionPadOpen(false);
          setShortcutsOpen(false);
          inputRef.current?.blur();
          if (!codexCommandsEnabled || sendDisabled) insertComposerSlash();
          else commands.toggleShortcut();
        }}>{shortcut.title || "/"}</button>;
      case "scroll-top":
      case "scroll-bottom": {
        const isTop = shortcut.actionKey === "scroll-top";
        const label = isTop ? "滚动到顶部" : "滚动到底部";
        return <button key={shortcut.id} className={inDirectionPad ? "dashboard-direction-pad-action" : "dashboard-keybar-button is-icon is-scroll-jump"} type="button" title={shortcut.detail || shortcut.title} aria-label={label} disabled={controlsDisabled} onPointerDown={inDirectionPad ? (event) => event.preventDefault() : undefined} onClick={() => { track(); if (inDirectionPad) setDirectionPadOpen(false); if (isTop) onScrollToTop(); else onScrollToBottom(); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={isTop ? "M5 5h14M12 19V8m0 0-5 5m5-5 5 5" : "M5 19h14M12 5v11m0 0 5-5m-5 5-5-5"} /></svg></button>;
      }
      case "session-files":
        return <button key={shortcut.id} className="dashboard-keybar-button is-files" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.title} disabled={!sessionId || controlsDisabled} onClick={() => { track(); onOpenFiles(); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 6.5h6l2 2h9v9.5a1.5 1.5 0 0 1-1.5 1.5h-14a1.5 1.5 0 0 1-1.5-1.5z" /><path d="M3.5 8.5h17" /></svg></button>;
      case "debug-log":
        return <button key={shortcut.id} className={`dashboard-keybar-button is-debug-log${debugLogActive ? " is-recording" : ""}`} type="button" title={debugLogActive ? (import.meta.env.DEV ? "完成收集并添加日志文件" : "完成收集并下载日志") : "开始收集 console 日志"} aria-label={debugLogActive ? (import.meta.env.DEV ? "完成收集并添加日志文件" : "完成收集并下载日志") : "开始收集 console 日志"} aria-pressed={debugLogActive} disabled={debugLogControlsDisabled} onClick={() => { track(); void toggleDebugLogCapture(); }}>{debugLogBusy ? "…" : debugLogActive ? "■" : "●"}</button>;
      case "scroll-export":
        return <button key={shortcut.id} className="dashboard-keybar-button is-icon is-scroll-export" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.title} disabled={controlsDisabled} onClick={() => { track(); onExportScrollDiagnostics(); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10m0 0 4-4m-4 4-4-4M5 15v4h14v-4" /></svg></button>;
      case "terminal-escape":
      case "terminal-up":
      case "terminal-down":
      case "terminal-enter":
        return terminalAction(shortcut.value);
      case "terminal-answer":
        return terminalAction("codex-answer");
      case "terminal-prompt-back":
        return terminalAction("codex-prompt-back");
      case "terminal-warnings":
        return terminalAction("codex-warnings");
      case "codex-panel":
        return <button key={shortcut.id} className="dashboard-keybar-button" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.detail || shortcut.title} aria-expanded={shortcutsOpen && shortcutCategory === "codex-tui"} disabled={controlsDisabled} onClick={() => { track(); openShortcutPalette("codex-tui"); }}>{shortcut.title}</button>;
      case "keyboard-panel":
        return <button key={shortcut.id} className="dashboard-keybar-button is-keyboard" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.title} aria-expanded={shortcutsOpen} disabled={controlsDisabled} onClick={() => { track(); openShortcutPalette("keyboard"); }}>⌨</button>;
      case "ctrl-panel":
        return <button key={shortcut.id} className="dashboard-keybar-button" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.title} disabled={controlsDisabled} onClick={() => { track(); openShortcutPalette("ctrl"); }}>⌃</button>;
      case "close-panel":
        return <button key={shortcut.id} className="dashboard-keybar-button is-close" type="button" title={shortcut.detail || shortcut.title} aria-label={shortcut.title} disabled={controlsDisabled} onClick={() => { track(); setShortcutsOpen(false); }}>×</button>;
      default:
        return null;
    }
  };

  const handleFileDrag = (event: DragEvent<HTMLFormElement>): void => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = controlsDisabled ? "none" : "copy";
    if (!controlsDisabled) setDraggingFiles(true);
  };

  // Keep the terminal's flex allocation unchanged while the same form floats above it.
  const releaseComposerSize = (): void => {
    if (!editorExpanded) setReservedComposerSize(null);
  };

  const toggleEditorExpanded = (): void => {
    if (editorExpanded) {
      setEditorExpanded(false);
      return;
    }
    const form = composerFormRef.current;
    if (!form) return;
    const style = getComputedStyle(form);
    setReservedComposerSize({
      height: form.getBoundingClientRect().height,
      marginTop: parseFloat(style.marginTop) || 0,
      marginBottom: parseFloat(style.marginBottom) || 0,
    });
    setEditorExpanded(true);
  };

  const renderEditorExpandAction = (inDirectionPad = false): ReactElement => (
    <button
      className={inDirectionPad ? "dashboard-direction-pad-action" : "dashboard-composer-expand dashboard-keybar-button"}
      type="button"
      aria-label={editorExpanded ? "收起编辑区域" : "全屏编辑"}
      aria-pressed={inDirectionPad ? undefined : editorExpanded}
      title={editorExpanded ? "收起编辑区域" : "在 Session 详情中全屏编辑"}
      disabled={!sessionId}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { if (inDirectionPad) setDirectionPadOpen(false); toggleEditorExpanded(); }}
    ><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">{editorExpanded
      ? <path d="M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5" />
      : <path d="M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5" />}
    </svg></button>
  );

  return (
    <>
      {editorExpanded && reservedComposerSize ? <div
        className="dashboard-composer-spacer"
        aria-hidden="true"
        style={{ height: reservedComposerSize.height, marginTop: reservedComposerSize.marginTop, marginBottom: reservedComposerSize.marginBottom }}
      /> : null}
      <ComposerPrimitive.Root
        className={"dashboard-composer" + (editorExpanded ? " is-editor-expanded" : reservedComposerSize ? " is-size-locked" : "") + (draggingFiles && !controlsDisabled ? " is-file-dragging" : "")}
        style={!editorExpanded && reservedComposerSize ? {
          height: reservedComposerSize.height,
          marginTop: reservedComposerSize.marginTop,
          marginBottom: reservedComposerSize.marginBottom,
          boxSizing: "border-box",
        } : undefined}
        ref={composerFormRef}
        onDragEnter={handleFileDrag}
        onDragOver={handleFileDrag}
        onDragLeave={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDraggingFiles(false);
        }}
        onDrop={(event) => {
          const files = Array.from(event.dataTransfer.files);
          if (files.length === 0 && !Array.from(event.dataTransfer.types).includes("Files")) return;
          event.preventDefault();
          setDraggingFiles(false);
          if (controlsDisabled || files.length === 0) return;
          releaseComposerSize();
          setAddingDroppedFiles(true);
          void Promise.all(files.map(async (file) => {
            try {
              await aui.composer.addAttachment(file);
            } catch (error) {
              onAttachmentError(error instanceof Error ? error.message : "添加附件失败。");
            }
          })).finally(() => setAddingDroppedFiles(false));
        }}
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          if (controlsDisabled) {
            event.preventDefault();
            return;
          }
          if (voiceAvailable && voiceDraftExceedsTerminalLimit(aui.composer.getState().text)) {
            event.preventDefault();
            onAttachmentError("草稿超过 32 KiB，请拆分后发送。识别内容已保留。");
            return;
          }
          releaseComposerSize();
          skills.close();
          if (aui.composer.getState().isEmpty) return;
          setShortcutsOpen(false);
          onSendStart();
        }}
      >
        {draggingFiles && !controlsDisabled ? <span className="dashboard-composer-drop-hint" aria-hidden="true">松开以添加附件</span> : null}
        <div className="dashboard-composer-images" aria-label="Attachments to send">
          <ComposerPrimitive.Attachments>
            {({ attachment }) => {
              const progress = attachmentProgress[attachment.id];
              const percent = progress && progress.total > 0
                ? Math.min(100, Math.floor(progress.bytes / progress.total * 100))
                : 0;
              const remote = composerAssetFromAttachment(attachment);
              const shared = sharedSpaceComposerFromAttachment(attachment);
              const previewAsset = remote ?? shared;
              const isImage = attachment.file?.type.startsWith("image/") || previewAsset?.contentType.startsWith("image/");
              const openPreview = (): void => {
                const items = aui.composer.getState().attachments.flatMap((item): ComposerPreviewItem[] => {
                  if (item.file?.type.startsWith("image/")) return [{ id: item.id, name: item.name, file: item.file }];
                  const asset = composerAssetFromAttachment(item) ?? sharedSpaceComposerFromAttachment(item);
                  return asset?.contentType.startsWith("image/") ? [{ id: item.id, name: asset.name, asset }] : [];
                });
                const position = items.findIndex((item) => item.id === attachment.id);
                if (position !== -1) setPreview({ items, position });
              };
              return <AttachmentPrimitive.Root
                className={"dashboard-composer-image" + (isImage ? "" : " is-file")}
                key={attachment.id}
              >
                {attachment.file?.type.startsWith("image/")
                  ? <ImagePreview file={attachment.file} onOpen={openPreview} />
                  : previewAsset && isImage && sessionId ? <RemoteImagePreview asset={previewAsset} sessionId={sessionId} onOpen={openPreview} />
                    : <span className="dashboard-composer-file-name" title={attachment.name}>{attachment.name}</span>}
                {progress ? <span className="dashboard-composer-upload-progress" role="status" aria-live="polite">
                  <progress max={progress.total || 1} value={Math.min(progress.bytes, progress.total || 1)} aria-label={`${attachment.name} 上传进度`} />
                  <span>{uploadPhaseText(progress.phase)} {percent}%</span>
                </span> : null}
                <AttachmentPrimitive.Remove
                  className="dashboard-composer-image-remove"
                  type="button"
                  aria-label={"Remove " + attachment.name}
                  disabled={controlsDisabled}
                  onClick={() => { releaseComposerSize(); onDraftUserAction(); if (remote && sessionId) void releaseComposerAsset(sessionId, remote.sessionCreatedAt, remote.assetId).catch(() => {}); }}
                >×</AttachmentPrimitive.Remove>
              </AttachmentPrimitive.Root>;
            }}
          </ComposerPrimitive.Attachments>
          {pasteNotice ? <span className="dashboard-composer-paste-notice" role="status">图片已在附件中，无需重复粘贴</span> : null}
        </div>
        <div className="dashboard-composer-input-slot" ref={setVoiceInputSlot}>
          <ComposerPrimitive.Input
            className="dashboard-composer-input"
            ref={inputRef}
            aria-label="Message the Codex session"
            {...commands.aria}
            title={codexCommandsEnabled ? "输入 / 选择命令，输入 $ 选择技能" : undefined}
            placeholder={placeholder}
            maxLength={voiceAvailable ? undefined : 8_000}
            readOnly={voiceBusy}
            minRows={2}
            maxRows={6}
            disabled={inputDisabled}
            submitMode={controlsDisabled || voiceTextTooLong ? "none" : "enter"}
            unstable_insertNewlineOnTouchEnter
            unstable_focusOnRunStart={false}
            unstable_focusOnScrollToBottom={false}
            unstable_focusOnThreadSwitched={false}
            onInputCapture={() => { releaseComposerSize(); onDraftUserAction(); }}
            onPasteCapture={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (!files.length) return;
              releaseComposerSize();
              if (!files.some((file) => file.type.startsWith("image/"))) return;
              event.preventDefault();
              event.stopPropagation();
              onDraftUserAction();
              setPendingPastes((count) => count + 1);
              void pasteQueueRef.current!(files).then(({ duplicates, errors }) => {
                if (!pasteActiveRef.current) return;
                for (const error of errors) onAttachmentError(error instanceof Error ? error.message : "添加附件失败。");
                if (duplicates) {
                  setPasteNotice(true);
                  window.clearTimeout(pasteNoticeTimerRef.current);
                  pasteNoticeTimerRef.current = window.setTimeout(() => setPasteNotice(false), 3_000);
                }
              }).catch((error: unknown) => {
                if (pasteActiveRef.current) onAttachmentError(error instanceof Error ? error.message : "添加附件失败。");
              }).finally(() => {
                if (pasteActiveRef.current) setPendingPastes((count) => count - 1);
              });
            }}
            onCompositionStart={() => imeGuard.start()}
            onCompositionEnd={(event) => imeGuard.end(event.timeStamp)}
            onKeyDownCapture={(event) => {
              // Leave the native IME action intact while keeping it away from the submit handler.
              if (imeGuard.isImeEnter(event.nativeEvent)) event.stopPropagation();
            }}
            onInput={event => {
              commands.onInput(event);
              skills.onInput(event);
            }}
            onKeyDown={event => {
              commands.onKeyDown(event);
              if (!event.defaultPrevented) skills.onKeyDown(event);
            }}
            onSelect={event => {
              if (event.currentTarget.selectionStart !== event.currentTarget.value.length) commands.close();
            }}
            onBlur={() => { setVoiceInputFocused(false); imeGuard.reset(); skills.rememberSelection(); commands.close(); }}
            onFocus={() => {
              setVoiceInputFocused(true);
              setDirectionPadOpen(false);
              if (!shortcutsOpen) return;
              logDebugDiagnostic("tmux-shortcut", "composer-focus-close", { category: shortcutCategory });
              setShortcutsOpen(false);
            }}
          />
          {commands.picker}
          {skills.picker}
        </div>
        <div className="dashboard-composer-actions">
          <div className="dashboard-composer-keybar" role="toolbar" aria-label="Quick terminal keys">
            {toolbarShortcuts.slice(0, 1).map((shortcut) => renderComposerAction(shortcut))}
            <button className="dashboard-keybar-button is-icon dashboard-schedule-trigger" type="button" title="延迟发送" aria-label="延迟发送" disabled={controlsDisabled} onClick={() => {
              setScheduleTime(delayedScheduleTime(60));
              setScheduleError("");
            }}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></svg></button>
            {toolbarShortcuts.slice(1).map((shortcut) => renderComposerAction(shortcut))}
          </div>
          {compactComposerActions ? null : renderEditorExpandAction()}
          <button
            className="dashboard-direction-pad-trigger dashboard-keybar-button"
            type="button"
            aria-label={directionPadOpen ? "收起方向键" : "打开方向键"}
            aria-expanded={directionPadOpen}
            aria-controls="tmux-direction-pad"
            title={directionPadOpen ? "收起方向键" : "打开方向键"}
            disabled={controlsDisabled && !directionPadOpen}
            onClick={() => {
              inputRef.current?.blur();
              if (!directionPadOpen) setDirectionPadShortcutMode(shortcutsOpen ? "expanded" : "closed");
              setShortcutsOpen(false);
              skills.close();
              setDirectionPadOpen((open) => !open);
            }}
          ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 7 3-3 3 3M9 17l3 3 3-3M7 9l-3 3 3 3m10-6 3 3-3 3" /></svg></button>
          <IosVoiceSend
            pageActive={pageActive}
            inputSlot={voiceInputSlot}
            inputFocused={voiceInputFocused}
            inputDisabled={inputDisabled}
            text={composerText}
            canSend={composerCanSend}
            focusInput={() => inputRef.current?.focus({ preventScroll: true })}
            applyDisabled={inputDisabled || addingAttachments || commands.sending || assetResolving}
            sessionId={sessionId}
            sessionCreatedAt={sessionCreatedAt}
            disabled={voiceControlsDisabled}
            sendDisabled={sendDisabled}
            sendingLabel={addingAttachments ? "添加附件中…" : assetResolving ? "准备附件…" : sending || preparing ? "发送中…" : "发送"}
            sendAriaLabel={sendDisabled ? "等待连接恢复后发送" : addingAttachments ? "正在添加附件" : sending || preparing ? "正在发送" : "发送消息"}
            getText={() => aui.composer.getState().text}
            getAttachmentKey={() => JSON.stringify(aui.composer.getState().attachments.map((attachment) => attachment.id))}
            setText={(text) => aui.composer.setText(text)}
            onDraftUserAction={onDraftUserAction}
            onBusyChange={setVoiceBusy}
            onAvailableChange={setVoiceAvailable}
            onSend={() => composerFormRef.current?.requestSubmit()}
          />
        </div>
      </ComposerPrimitive.Root>
      {scheduleTime ? createPortal(<div className="dashboard-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setScheduleTime(null); }}>
        <form className="dashboard-modal dashboard-schedule-modal" role="dialog" aria-modal="true" aria-labelledby="schedule-send-title" onSubmit={(event) => {
          event.preventDefault();
          const { at, error } = resolveScheduleTime(scheduleTime);
          if (aui.composer.getState().isEmpty) { setScheduleError("请输入内容或添加附件。"); return; }
          if (at === null) { setScheduleError(error); return; }
          setScheduleTime(null);
          onScheduleStart(at);
          aui.composer.send();
        }}>
          <h2 id="schedule-send-title">延迟发送</h2>
          <ScheduleTimePicker value={scheduleTime} onChange={(value) => { setScheduleTime(value); setScheduleError(""); }} />
          <p>按设备本地时间发到当前 pane，不检查 Codex 状态。</p>
          {scheduleError ? <p role="alert" className="dashboard-schedule-error">{scheduleError}</p> : null}
          <div className="dashboard-schedule-modal-actions">
            <button type="button" onClick={() => setScheduleTime(null)}>取消</button>
            <button className="primary" type="submit" disabled={controlsDisabled || resolveScheduleTime(scheduleTime).at === null}>确认</button>
          </div>
        </form>
      </div>, document.body) : null}
      {directionPadOpen ? <TmuxDirectionPad
        disabled={controlsDisabled}
        onClose={() => setDirectionPadOpen(false)}
        onTerminalShortcut={onTerminalShortcut}
        actions={compactComposerActions ? <>
          {renderEditorExpandAction(true)}
          {scrollShortcuts.map((shortcut) => renderComposerAction(shortcut, true))}
        </> : undefined}
      /> : null}
      {preview ? <ImageLightbox
        source={preview.items[preview.position]!}
        sessionId={sessionId}
        position={preview.position}
        total={preview.items.length}
        onNavigate={(direction) => setPreview((current) => current ? {
          ...current,
          position: Math.max(0, Math.min(current.items.length - 1, current.position + direction)),
        } : null)}
        onClose={() => setPreview(null)}
      /> : null}
      {phoneTransferOpen ? <ComposerTransferReceiver
        sessionId={sessionId}
        sessionCreatedAt={sessionCreatedAt}
        onImportText={(incoming) => {
          const current = aui.composer.getState().text;
          const next = appendComposerTransferText(current, incoming);
          if (next !== current) aui.composer.setText(next);
        }}
        onImportFile={(file) => aui.composer.addAttachment(file).then(() => undefined)}
        onImportAssets={onImportAssets}
        onClose={() => setPhoneTransferOpen(false)}
      /> : null}
      <Suspense fallback={null}>
        <TmuxShortcutPalette
          open={shortcutsOpen}
          category={shortcutCategory}
          onOpenChange={setShortcutsOpen}
          onCategoryChange={setShortcutCategory}
          store={shortcutStore}
          onShortcutUse={handleShortcutUse}
          onSubmitText={onSubmit}
          onSubmitCommand={onSubmitCommand}
          onTerminalShortcut={onTerminalShortcut}
          onTerminalSequence={onTerminalSequence}
        />
      </Suspense>
    </>
  );
}

function localDraftRestorationFilter(attachments: readonly { name: string; file?: File }[]): (file: File) => boolean {
  const key = (file: File): string => JSON.stringify([file.name, file.size, file.type, file.lastModified]);
  const remaining = new Map<string, number>();
  for (const item of attachments) if (item.file) remaining.set(key(item.file), (remaining.get(key(item.file)) ?? 0) + 1);
  return (file) => {
    const value = key(file), count = remaining.get(value) ?? 0;
    if (count > 0) { remaining.set(value, count - 1); return false; }
    return true;
  };
}

function subscribeComposerDraftScope(listener: () => void): () => void {
  window.addEventListener(LOCAL_DRAFT_SCOPE_EVENT, listener);
  return () => window.removeEventListener(LOCAL_DRAFT_SCOPE_EVENT, listener);
}

export function TmuxMessageComposer(props: TmuxMessageComposerProps): ReactElement {
  const scope = useSyncExternalStore(subscribeComposerDraftScope, getLocalDraftScope, () => null);
  return <ScopedTmuxMessageComposer key={JSON.stringify([scope, props.sessionId, props.sessionCreatedAt])} {...props} />;
}

function ScopedTmuxMessageComposer(props: TmuxMessageComposerProps): ReactElement {
  const [preparing, setPreparing] = useState(false);
  const [assetResolving, setAssetResolving] = useState(false);
  const [attachmentProgress, setAttachmentProgress] = useState<Record<string, AttachmentUploadProgress>>({});
  const runtimeRef = useRef<AssistantRuntime | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const attachmentUploads = useRef(new Set<AbortController>());
  const assetImportState = useRef<{ key: string; imported: Set<string>; operations: Map<string, Promise<void>> }>({ key: "", imported: new Set(), operations: new Map() });
  const assetTouchAt = useRef(new Map<string, number>());
  const draftUserAction = useRef(false);
  const draftUserRevision = useRef(0);
  const draftResetRevision = useRef(0);
  const contextKey = JSON.stringify([getLocalDraftScope(), props.sessionId, props.sessionCreatedAt]);
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  if (assetImportState.current.key !== contextKey) assetImportState.current = { key: contextKey, imported: new Set(), operations: new Map() };
  const importAssets = async (adoption: ComposerAssetAdoption): Promise<void> => {
    const sessionId = props.sessionId;
    const sessionCreatedAt = props.sessionCreatedAt;
    const scope = getLocalDraftScope();
    const state = assetImportState.current;
    const composer = runtimeRef.current?.thread.composer;
    if (!sessionId || sessionCreatedAt === null || !composer || !scope) throw new Error("当前 Session 或设备尚未准备好。");
    const pending = state.operations.get(adoption.transferId);
    if (pending) return pending;
    const operation = applyComposerAssetAdoption(composer, sessionId, sessionCreatedAt, adoption, state.imported, scope, () => mountedRef.current && contextKeyRef.current === state.key);
    state.operations.set(adoption.transferId, operation);
    try { await operation; } finally { if (state.operations.get(adoption.transferId) === operation) state.operations.delete(adoption.transferId); }
  };
  useEffect(() => {
    setAttachmentProgress({});
    return () => {
      for (const upload of attachmentUploads.current) upload.abort();
      attachmentUploads.current.clear();
    };
  }, [props.sessionId]);
  const schedulePending = useRef<{ id: string; at: number } | null>(null);
  const scheduleRequestId = useRef<string | null>(null);
  const scheduledUploadPaths = useRef(new WeakMap<File, string>());
  const scheduledSharedPaths = useRef(new Map<string, { messageId: string; path: string; name: string; contentType: string; sizeBytes: number }>());
  const submitRef = useRef(props.onSubmit);
  const scheduleRef = useRef(props.onSchedule);
  scheduleRef.current = props.onSchedule;
  const attachmentErrorRef = useRef(props.onAttachmentError);
  const forwardConsumedRef = useRef(props.onSessionFileForwardConsumed);
  const processedForwardIdRef = useRef<string | null>(null);
  submitRef.current = props.onSubmit;
  attachmentErrorRef.current = props.onAttachmentError;
  forwardConsumedRef.current = props.onSessionFileForwardConsumed;

  const attachmentAdapter = useMemo<AttachmentAdapter>(() => ({
    accept: "*",
    async add({ file }) {
      const id = ["attachment", Date.now(), Math.random()].join("-");
      if (props.sessionId) await saveDraftAttachment(props.sessionId, id, file);
      return {
        id,
        type: file.type.startsWith("image/") ? "image" : "file",
        name: file.name,
        contentType: file.type,
        file,
        status: { type: "requires-action", reason: "composer-send" },
      };
    },
    async remove() {},
    async send(attachment) {
      const upload = new AbortController();
      attachmentUploads.current.add(upload);
      try {
        const cachedPath = schedulePending.current ? scheduledUploadPaths.current.get(attachment.file) : undefined;
        const path = cachedPath ?? await uploadAttachment(attachment.file, upload.signal, (progress) => {
          setAttachmentProgress((current) => ({ ...current, [attachment.id]: progress }));
        });
        if (schedulePending.current) scheduledUploadPaths.current.set(attachment.file, path);
        setAttachmentProgress((current) => {
          const next = { ...current };
          delete next[attachment.id];
          return next;
        });
        return {
          ...attachment,
          status: { type: "complete" },
          content: [{ type: "text", text: path }],
        };
      } catch (error) {
        setAttachmentProgress((current) => {
          const next = { ...current };
          delete next[attachment.id];
          return next;
        });
        setPreparing(false);
        schedulePending.current = null;
        attachmentErrorRef.current(error instanceof Error ? error.message : "Attachment upload failed.");
        throw error;
      } finally {
        attachmentUploads.current.delete(upload);
      }
    },
  }), [props.sessionId]);

  const chatModel = useMemo<ChatModelAdapter>(() => ({
    async run({ messages }) {
      const userMessage = [...messages].reverse().find((message): message is ThreadUserMessage => message.role === "user");
      if (!userMessage) {
        setPreparing(false);
        return { content: [] };
      }

      const pendingSchedule = schedulePending.current;
      const originalMessageText = userMessage.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      const messageText = originalMessageText.trim();
      const remoteAssets = userMessage.attachments.flatMap((attachment) => {
        const asset = composerAssetFromAttachment(attachment);
        return asset ? [asset] : [];
      });
      const draftScopeAtSend = getLocalDraftScope();
      const contextAtSend = JSON.stringify([draftScopeAtSend, props.sessionId, props.sessionCreatedAt]);
      const sharedAssets = userMessage.attachments.flatMap((attachment) => {
        const asset = sharedSpaceComposerFromAttachment(attachment);
        return asset ? [asset] : [];
      });
      let result: ComposerSubmissionResult;
      try {
        if (sharedAssets.length && (!props.sessionId || props.sessionCreatedAt === null || !draftScopeAtSend
          || sharedAssets.some((asset) => asset.sessionCreatedAt !== props.sessionCreatedAt))) {
          throw new Error("共享附件属于已变化的 Session，请重新添加。");
        }
        if (remoteAssets.length && (!props.sessionId || props.sessionCreatedAt === null
          || remoteAssets.some((asset) => asset.sessionCreatedAt !== props.sessionCreatedAt))) {
          throw new Error("草稿附件属于已变化的 Session，请重新添加。");
        }
        let resolved = new Map<string, { path: string; name: string; contentType: string }>();
        if (remoteAssets.length && props.sessionId && props.sessionCreatedAt !== null) {
          setAssetResolving(true);
          for (const transferId of new Set(remoteAssets.map((asset) => asset.transferId))) {
            await acknowledgeComposerAdoption(props.sessionId, props.sessionCreatedAt, transferId);
          }
          const items = await resolveComposerAssets(props.sessionId, props.sessionCreatedAt, remoteAssets);
          if (!mountedRef.current || contextKeyRef.current !== contextAtSend || getLocalDraftScope() !== draftScopeAtSend) throw new Error("Bridge、设备或 Session 已变化，附件未发送。");
          resolved = new Map(items.map((item) => [item.assetId, item]));
        }
        if (sharedAssets.length) setAssetResolving(true);
        const missingShared = pendingSchedule ? sharedAssets.filter((asset) => !scheduledSharedPaths.current.has(asset.messageId)) : sharedAssets;
        const newlyResolved = missingShared.length && props.sessionId && props.sessionCreatedAt !== null && draftScopeAtSend
          ? await resolveSharedComposerAttachments(draftScopeAtSend, props.sessionId, props.sessionCreatedAt, missingShared.map((asset) => asset.messageId), Boolean(pendingSchedule)) : [];
        if (pendingSchedule) for (const item of newlyResolved) scheduledSharedPaths.current.set(item.messageId, item);
        const sharedResolved = pendingSchedule ? sharedAssets.map((asset) => scheduledSharedPaths.current.get(asset.messageId)!) : newlyResolved;
        if (!mountedRef.current || contextKeyRef.current !== contextAtSend || getLocalDraftScope() !== draftScopeAtSend) throw new Error("Bridge、设备或 Session 已变化，附件未发送。");
        const sharedById = new Map(sharedResolved.map((item) => [item.messageId, item]));
        const uploadedAttachments = userMessage.attachments.flatMap((attachment) => {
          const shared = sharedSpaceComposerFromAttachment(attachment);
          if (shared) {
            const item = sharedById.get(shared.messageId);
            if (!item) throw new Error("共享附件尚未准备好，请重试。");
            return [{ path: item.path, name: item.name, isImage: item.contentType.startsWith("image/") }];
          }
          const remote = composerAssetFromAttachment(attachment);
          if (remote) {
            const item = resolved.get(remote.assetId);
            if (!item) throw new Error("草稿附件尚未准备好，请重试。");
            return [{ path: item.path, name: item.name, isImage: item.contentType.startsWith("image/") }];
          }
          return (attachment.content ?? [])
            .filter((part) => part.type === "text")
            .map((part) => ({ path: part.text, name: attachment.name, isImage: (attachment.contentType ?? attachment.file?.type ?? "").startsWith("image/") }));
        });
        const imageAttachments = uploadedAttachments.filter((attachment) => attachment.isImage);
        const fileAttachments = uploadedAttachments.filter((attachment) => !attachment.isImage);
        const imageNote = imageAttachments.length > 0
          ? "请打开并查看我附上的图片，再结合上面的文字处理：\n" + imageAttachments
            .map((attachment, index) => `<image name=[Image #${index + 1}] path="${attachment.path}">`)
            .join("\n")
          : "";
        const fileNote = fileAttachments.length > 0
          ? "请读取我附上的文件，再结合上面的文字处理：\n" + fileAttachments
            .map((attachment) => `<file name="${escapePromptAttribute(attachment.name)}" path="${attachment.path}">`)
            .join("\n")
          : "";
        const text = [messageText, imageNote, fileNote].filter(Boolean).join("\n\n");
        if (!mountedRef.current || contextKeyRef.current !== contextAtSend || getLocalDraftScope() !== draftScopeAtSend) throw new Error("Bridge、设备或 Session 已变化，消息未发送。");
        result = pendingSchedule
          ? await scheduleRef.current(pendingSchedule.id, messageText, uploadedAttachments, pendingSchedule.at)
          : await submitRef.current(text);
      } catch (error) {
        const message = error instanceof Error ? error.message : "草稿附件处理失败，请重试。";
        attachmentErrorRef.current(message);
        result = { ok: false, message };
      } finally {
        setAssetResolving(false);
        setPreparing(false);
        schedulePending.current = null;
      }
      if (result.ok && pendingSchedule) {
        scheduleRequestId.current = null;
        scheduledUploadPaths.current = new WeakMap();
        scheduledSharedPaths.current.clear();
      }

      if (result.ok && props.sessionId && mountedRef.current && contextKeyRef.current === contextAtSend && getLocalDraftScope() === draftScopeAtSend) {
        draftResetRevision.current += 1;
        clearDraftMetadata(props.sessionId, draftScopeAtSend);
        await clearDraftAttachments(props.sessionId);
        if (assetImportState.current.key === contextAtSend) assetImportState.current.imported.clear();
      }

      if (!result.ok) {
        const composer = runtimeRef.current?.thread.composer;
        if (mountedRef.current && contextKeyRef.current === contextAtSend && getLocalDraftScope() === draftScopeAtSend) {
          composer?.setText(originalMessageText);
          window.setTimeout(() => {
            if (!mountedRef.current || contextKeyRef.current !== contextAtSend || getLocalDraftScope() !== draftScopeAtSend) return;
            for (const attachment of userMessage.attachments) {
              const remote = composerAssetFromAttachment(attachment);
              const shared = sharedSpaceComposerFromAttachment(attachment);
              const source = remote ? composerAssetAttachment(remote) : shared ? sharedSpaceComposerAttachment(shared) : attachment.file;
              if (source) {
                void composer?.addAttachment(source).catch((error: unknown) => {
                  attachmentErrorRef.current(error instanceof Error ? error.message : "Could not restore the image draft.");
                });
              }
            }
          }, 0);
        }
      }

      return {
        content: [{ type: "text", text: result.ok ? "Delivered to the tmux session." : "Delivery status is uncertain or the message was rejected." }],
      };
    },
  }), [props.sessionId, props.sessionCreatedAt]);

  const runtime = useLocalRuntime(chatModel, { adapters: { attachments: attachmentAdapter } });
  runtimeRef.current = runtime;
  const runtimeLoading = useSyncExternalStore(runtime.thread.subscribe, () => runtime.thread.getState().isLoading);

  useEffect(() => {
    const sessionId = props.sessionId;
    if (!import.meta.hot || !sessionId) return;
    let cancelled = false;
    const recoverAfterUpdate = (): void => {
      const revision = draftUserRevision.current;
      const scope = getLocalDraftScope();
      const key = contextKey;
      void (async () => {
          if (cancelled || revision !== draftUserRevision.current || !scope || scope !== getLocalDraftScope() || contextKeyRef.current !== key) return;
          const currentRuntime = runtimeRef.current;
          if (!currentRuntime || currentRuntime.thread.getState().isLoading) return;
          const composer = currentRuntime.thread.composer;
          const draft = loadDraftMetadata(sessionId);
          if (!draft || (!draft.text && !draft.attachments.length)) return;
          if (assetImportState.current.key === key) for (const id of draft.importedTransferIds ?? []) assetImportState.current.imported.add(id);
          if (draft.text && !composer.getState().text) composer.setText(draft.text);
          const shouldRestoreLocal = localDraftRestorationFilter(composer.getState().attachments);
          for (const attachment of draft.attachments) {
            if (cancelled || revision !== draftUserRevision.current || scope !== getLocalDraftScope() || contextKeyRef.current !== key) return;
            if (attachment.remote) {
              if (!composer.getState().attachments.some((entry) => composerAssetFromAttachment(entry)?.assetId === attachment.remote!.assetId)) {
                await composer.addAttachment(composerAssetAttachment(attachment.remote));
              }
            } else if (attachment.shared) {
              if (!composer.getState().attachments.some((entry) => sharedSpaceComposerFromAttachment(entry)?.messageId === attachment.shared!.messageId)) {
                await composer.addAttachment(sharedSpaceComposerAttachment(attachment.shared));
              }
            } else {
              const file = await loadDraftAttachment(sessionId, attachment.id);
              if (cancelled || revision !== draftUserRevision.current || !file) continue;
              if (shouldRestoreLocal(file)) await composer.addAttachment(file);
            }
          }
      })().catch((error: unknown) => { if (!cancelled) attachmentErrorRef.current(error instanceof Error ? error.message : "恢复草稿失败。"); });
    };
    hotDraftRecovery.callbacks.add(recoverAfterUpdate);
    return () => { cancelled = true; hotDraftRecovery.callbacks.delete(recoverAfterUpdate); };
  }, [contextKey, props.sessionId, props.sessionCreatedAt]);

  useEffect(() => {
    const sessionId = props.sessionId;
    if (!sessionId || runtimeLoading) return;
    const draftScope = getLocalDraftScope();
    const composer = runtime.thread.composer;
    let cancelled = false;
    let restored = false;
    let saveTimer = 0;
    const forwardImageController = new AbortController();
    // The runtime can detach before this effect cleans up. Keep the last real
    // composer state rather than reading its temporary empty replacement.
    let latestState = composer.getState();
    let resetRevision = draftResetRevision.current;
    let explicitSnapshotPending = false;

    const flushDraft = (): void => {
      if (!restored || cancelled || resetRevision !== draftResetRevision.current) return;
      const state = latestState;
      const attachments: DraftAttachment[] = serializeComposerDraftAttachments(state.attachments);
      const previous = loadDraftMetadata(sessionId);
      if (!explicitSnapshotPending && previous && !shouldAcceptComposerDraftSnapshot(previous, { text: state.text, attachments }, false)) return;
      const imported = assetImportState.current.key === contextKey ? [...assetImportState.current.imported].slice(-1000) : [];
      if (!state.text && attachments.length === 0 && imported.length === 0) {
        clearDraftMetadata(sessionId, draftScope);
        explicitSnapshotPending = false;
        return;
      }
      if (saveDraftMetadata(sessionId, { text: state.text, attachments, importedTransferIds: imported }, draftScope)) explicitSnapshotPending = false;
      const remote = attachments.flatMap((attachment) => attachment.remote ? [attachment.remote] : []);
      if (supportsComposerAssets() && props.sessionCreatedAt !== null && remote.length && contextKeyRef.current === contextKey
        && remote.every((asset) => asset.sessionCreatedAt === props.sessionCreatedAt)) {
        const touchKey = contextKey + ":" + remote.map((asset) => asset.assetId).sort().join(",");
        if (Date.now() - (assetTouchAt.current.get(touchKey) ?? 0) > 12 * 60 * 60 * 1_000) {
          assetTouchAt.current.set(touchKey, Date.now());
          void touchComposerAssets(sessionId, props.sessionCreatedAt, remote).catch(() => { assetTouchAt.current.delete(touchKey); });
        }
      }
    };
    const persist = (): void => {
      if (!restored || cancelled || runtime.thread.getState().isLoading) return;
      const nextState = composer.getState();
      if (resetRevision !== draftResetRevision.current) {
        resetRevision = draftResetRevision.current;
      } else if (!shouldAcceptComposerDraftSnapshot(latestState, nextState, draftUserAction.current)) {
        draftUserAction.current = false;
        return;
      }
      explicitSnapshotPending ||= draftUserAction.current;
      draftUserAction.current = false;
      latestState = nextState;
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(flushDraft, 180);
    };

    const flushBeforePageHide = (): void => flushDraft();
    const flushWhenHidden = (): void => {
      if (document.visibilityState === "hidden") flushDraft();
    };

    const unsubscribe = composer.subscribe(persist);
    window.addEventListener("pagehide", flushBeforePageHide);
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, flushBeforePageHide);
    document.addEventListener("visibilitychange", flushWhenHidden);
    const restore = async (): Promise<void> => {
      const draft = loadDraftMetadata(sessionId);
      if (cancelled) return;

      if (draft) {
        if (assetImportState.current.key === contextKey) for (const id of draft.importedTransferIds ?? []) assetImportState.current.imported.add(id);
        if (!composer.getState().text && draft.text) composer.setText(draft.text);
        const shouldRestoreLocal = localDraftRestorationFilter(composer.getState().attachments);
        for (const attachment of draft.attachments) {
          if (cancelled) return;
          try {
            if (attachment.remote) {
              if (!composer.getState().attachments.some((current) => composerAssetFromAttachment(current)?.assetId === attachment.remote!.assetId)) {
                await composer.addAttachment(composerAssetAttachment(attachment.remote));
              }
            } else if (attachment.shared) {
              if (!composer.getState().attachments.some((current) => sharedSpaceComposerFromAttachment(current)?.messageId === attachment.shared!.messageId)) {
                await composer.addAttachment(sharedSpaceComposerAttachment(attachment.shared));
              }
            } else {
              const file = await loadDraftAttachment(sessionId, attachment.id);
              if (cancelled || !file) continue;
              if (shouldRestoreLocal(file)) await composer.addAttachment(file);
            }
          } catch (error) {
            attachmentErrorRef.current(error instanceof Error ? error.message : "Could not restore the image draft.");
          }
        }
      }
      if (cancelled) return;
      if (
        props.sessionFileForward?.sessionId === sessionId
        && processedForwardIdRef.current !== props.sessionFileForward.id
      ) {
        const forward = props.sessionFileForward;
        if (forward.sharedSpaceMessageId || forward.sharedSpaceMessageIds?.length) {
          try {
            if (!forward.scope || forward.scope !== getLocalDraftScope() || forward.sessionCreatedAt !== props.sessionCreatedAt) {
              throw new Error("Bridge、设备或目标 Session 已变化，请重新选择。");
            }
            const ids = forward.sharedSpaceMessageIds ?? [forward.sharedSpaceMessageId!];
            const imported = await prepareSharedSpaceComposerImport(forward.scope, ids, sessionId, forward.sessionCreatedAt);
            if (cancelled || contextKeyRef.current !== contextKey || forward.scope !== getLocalDraftScope()) return;
            for (const item of imported.attachments) {
              if (!composer.getState().attachments.some((entry) => sharedSpaceComposerFromAttachment(entry)?.messageId === item.messageId)) {
                await composer.addAttachment(sharedSpaceComposerAttachment(item));
              }
              if (cancelled || contextKeyRef.current !== contextKey || forward.scope !== getLocalDraftScope()) return;
            }
            if (imported.text) composer.setText(appendComposerTransferText(composer.getState().text, imported.text));
            processedForwardIdRef.current = forward.id;
            forwardConsumedRef.current(forward.id);
            if (imported.needsUpgrade) attachmentErrorRef.current(imported.text.trim()
              ? "文字已加入；附件需升级 Bridge，原件保留。"
              : "附件未加入，请升级 Bridge；原件仍在共享空间。");
          } catch (error) {
            if (!cancelled) {
              attachmentErrorRef.current(error instanceof Error ? error.message : "共享空间内容导入失败。");
              processedForwardIdRef.current = forward.id;
              forwardConsumedRef.current(forward.id);
            }
          }
        } else {
        processedForwardIdRef.current = forward.id;
        const currentText = composer.getState().text;
        const trimmedEnd = currentText.replace(/\n+$/, "");
        const lines = trimmedEnd.split("\n");
        let removedMatchingLines = false;
        if (props.sessionFileForward.text) {
          while (lines[lines.length - 1] === props.sessionFileForward.text) {
            lines.pop();
            removedMatchingLines = true;
          }
        }
        const baseText = removedMatchingLines ? lines.join("\n") : currentText;
        if (props.sessionFileForward.text) {
          const separator = baseText && !baseText.endsWith("\n") ? "\n" : "";
          composer.setText(`${baseText}${separator}${props.sessionFileForward.text}`);
        }
        for (const image of props.sessionFileForward.images ?? []) {
          if (cancelled) return;
          try {
            const file = await fetchForwardImage(image, forwardImageController.signal);
            if (cancelled) return;
            if (composer.getState().attachments.some((current) => current.name === file.name && current.file?.size === file.size)) continue;
            await composer.addAttachment(file);
          } catch (error) {
            if (!cancelled && !forwardImageController.signal.aborted) {
              attachmentErrorRef.current(error instanceof Error ? error.message : "转发图片读取失败。");
            }
          }
        }
        if (!cancelled) forwardConsumedRef.current(props.sessionFileForward.id);
        }
      }
      if (!cancelled) {
        restored = true;
        persist();
        void recoverPendingAssets();
      }
    };
    let recovering = false;
    let recoveryTimer = 0;
    let recoveryAttempts = 0;
    const recoverPendingAssets = async (): Promise<void> => {
      if (recovering || cancelled || !restored || document.visibilityState !== "visible" || !supportsComposerAssets() || props.sessionCreatedAt === null) return;
      recovering = true;
      let retryPreparing = false;
      try {
        const pending = await pendingComposerAdoptions(sessionId, props.sessionCreatedAt);
        const adoptions = [...pending.adoptions];
        for (const item of pending.preparing) {
          if (cancelled || contextKeyRef.current !== contextKey || getLocalDraftScope() !== draftScope) return;
          try { adoptions.push(await adoptComposerTransfer(sessionId, props.sessionCreatedAt, item.targetId, item.transferId)); }
          catch (error) {
            if (error instanceof ComposerAssetRequestError && error.status !== 409 && error.status < 500) throw error;
            retryPreparing = true;
          }
        }
        for (const adoption of adoptions) {
          if (cancelled || contextKeyRef.current !== contextKey || getLocalDraftScope() !== draftScope) return;
          await importAssets(adoption);
          if (cancelled || contextKeyRef.current !== contextKey || getLocalDraftScope() !== draftScope) return;
          await acknowledgeComposerAdoption(sessionId, props.sessionCreatedAt, adoption.transferId);
        }
      } catch (error) {
        if (!cancelled && navigator.onLine && contextKeyRef.current === contextKey) {
          attachmentErrorRef.current(error instanceof Error ? error.message : "恢复手机附件失败，请重试。");
        }
      } finally {
        recovering = false;
        if (retryPreparing && !cancelled) {
          const delay = Math.min(30_000, 2_000 * 2 ** Math.min(recoveryAttempts++, 4));
          recoveryTimer = window.setTimeout(() => { void recoverPendingAssets(); }, delay);
        } else recoveryAttempts = 0;
      }
    };
    const recoverWhenVisible = (): void => { if (document.visibilityState === "visible") void recoverPendingAssets(); };
    window.addEventListener("online", recoverWhenVisible);
    document.addEventListener("visibilitychange", recoverWhenVisible);
    void restore();

    return () => {
      window.clearTimeout(saveTimer);
      window.clearTimeout(recoveryTimer);
      flushDraft();
      cancelled = true;
      forwardImageController.abort();
      unsubscribe();
      window.removeEventListener("pagehide", flushBeforePageHide);
      window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, flushBeforePageHide);
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("online", recoverWhenVisible);
      document.removeEventListener("visibilitychange", recoverWhenVisible);
    };
  }, [props.sessionFileForward, props.sessionId, props.sessionCreatedAt, contextKey, runtime, runtimeLoading]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ComposerFields
        {...props}
        preparing={preparing}
        assetResolving={assetResolving}
        attachmentProgress={attachmentProgress}
        onImportAssets={importAssets}
        onDraftUserAction={() => { draftUserAction.current = true; draftUserRevision.current += 1; }}
        onSendStart={() => {
          if (!runtime.thread.composer.getState().isEmpty) setPreparing(true);
        }}
        onScheduleStart={(at) => {
          const id = scheduleRequestId.current ?? `scheduled-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          scheduleRequestId.current = id;
          schedulePending.current = { id, at };
          setPreparing(true);
        }}
      />
    </AssistantRuntimeProvider>
  );
}

function uploadPhaseText(phase: DownloadUploadPhase): string {
  switch (phase) {
    case "preparing": return "准备中";
    case "creating": return "创建上传任务";
    case "reading": return "读取文件";
    case "uploading": return "上传中";
    case "confirming": return "Mac 正在写入";
    case "saving": return "保存到 Mac";
  }
}
