import { ComposerPrimitive } from "@assistant-ui/react";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from "react";
import { createPortal, flushSync } from "react-dom";
import { Link } from "react-router";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT } from "./local-draft-scope.js";
import { iosVoiceAvailable, iosVoiceCancel, iosVoiceListen, iosVoiceStart, iosVoiceStop } from "./mobile-runtime.js";
import { advanceVoiceSegment, appendVoiceSegment, applyIosVoiceReplacements, parseIosVoiceSettings, resolveVoiceGesture, shouldAutoSendVoice, voiceDraft, voiceDraftExceedsTerminalLimit, voiceComposerTargetMatches, type IosVoiceEvent, type IosVoiceSettings, type VoiceGestureTarget, type VoiceSegments } from "./ios-voice-contract.js";
import { applyVoiceReviewToComposer, readVoiceReview, readVoiceTerms, registerVoiceComposer, writeVoiceReview } from "./ios-voice-store.js";

const HOLD_MS = 350;
const GESTURE_CURVE_PATH = "M -60 132 Q 145 55 374 25 A 86 86 0 0 1 374 197 Q 145 226 -60 304 Z";
type VoicePhase = "idle" | "listening" | "stopping" | "review" | "interrupted";
type VoiceSource = "input" | "sendButton" | "review";
type GestureTarget = VoiceGestureTarget;
type Recording = VoiceSegments & {
  id: string | null; scope: string; sessionId: string; createdAt: number; base: string; attachmentKey: string;
  settings: IosVoiceSettings; released: boolean;
  phase: VoicePhase; source: VoiceSource; releaseTarget: GestureTarget; branch?: string; message?: string;
};
type Press = { id: number; x: number; y: number; held: boolean; target: GestureTarget };
type Props = {
  sessionId: string | null;
  sessionCreatedAt: number | null;
  pageActive: boolean;
  inputSlot: HTMLDivElement | null;
  inputFocused: boolean;
  inputDisabled: boolean;
  text: string;
  canSend: boolean;
  focusInput: () => void;
  applyDisabled: boolean;
  disabled: boolean;
  sendDisabled: boolean;
  sendingLabel: string;
  sendAriaLabel: string;
  getText: () => string;
  getAttachmentKey: () => string;
  setText: (text: string) => void;
  onDraftUserAction: () => void;
  onBusyChange: (busy: boolean) => void;
  onAvailableChange: (available: boolean) => void;
  onSend: () => void;
};

export function IosVoiceSend(props: Props): ReactElement {
  const propsRef = useRef(props); propsRef.current = props;
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [preview, setPreview] = useState("");
  const [overlayMessage, setOverlayMessage] = useState("");
  const [gestureTarget, setGestureTarget] = useState<GestureTarget>("send");
  const cancelGesture = gestureTarget === "cancel";
  const [notice, setNotice] = useState("");
  const [hasReview, setHasReview] = useState(false);
  const composerScope = useRef(getLocalDraftScope()).current;
  const active = useRef<Recording | null>(null);
  const mounted = useRef(true);
  const holdTimer = useRef(0);
  const endTimer = useRef(0);
  const press = useRef<Press | null>(null);
  const suppressClick = useRef(false);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const cancelZoneRef = useRef<HTMLDivElement | null>(null);
  const editZoneRef = useRef<HTMLDivElement | null>(null);
  const eventHandler = useRef<(event: IosVoiceEvent) => void>(() => {});

  function sameTarget(recording: Recording): boolean {
    return mounted.current && active.current === recording && getLocalDraftScope() === recording.scope &&
      propsRef.current.sessionId === recording.sessionId && propsRef.current.sessionCreatedAt === recording.createdAt;
  }
  function current(recording: Recording): boolean { return sameTarget(recording) && propsRef.current.pageActive; }
  function rawText(recording: Recording): string { return appendVoiceSegment(recording.completed, recording.partial); }
  function updatePreview(recording: Recording, corrected = false): void {
    const raw = rawText(recording);
    setPreview(corrected ? applyIosVoiceReplacements(raw, recording.settings) : raw);
  }
  function changePhase(recording: Recording, next: VoicePhase, message = ""): void {
    recording.phase = next; recording.message = message;
    if (mounted.current) { setPhase(next); setOverlayMessage(message); }
  }
  function finish(recording: Recording): void {
    if (active.current !== recording) return;
    active.current = null;
    window.clearTimeout(holdTimer.current); window.clearTimeout(endTimer.current);
    press.current = null;
    if (mounted.current) {
      setBusy(false); setPhase("idle"); setPreview(""); setOverlayMessage(""); setGestureTarget("send");
      propsRef.current.onBusyChange(false);
    }
  }
  function cancel(message = ""): void {
    const recording = active.current;
    window.clearTimeout(holdTimer.current);
    press.current = null;
    if (!recording) return;
    const id = recording.id;
    finish(recording);
    if (id) void iosVoiceCancel(id).catch(() => {});
    if (mounted.current && message) setNotice(message);
  }
  // If the page or Session disappears, keep the last preview in its original scope.
  // A changed draft is never overwritten; the original remains available in voice management.
  function preserve(recording: Recording, updateComposer: boolean): void {
    const raw = rawText(recording);
    if (!raw || getLocalDraftScope() !== recording.scope) return;
    const corrected = applyIosVoiceReplacements(raw, recording.settings);
    const canUpdate = updateComposer && sameTarget(recording) && propsRef.current.getText() === recording.base;
    const draft = canUpdate ? voiceDraft(recording.base, corrected) : recording.base;
    if (canUpdate) { propsRef.current.onDraftUserAction(); propsRef.current.setText(draft); setHasReview(true); }
    writeVoiceReview({ sessionId: recording.sessionId, createdAt: recording.createdAt }, {
      base: recording.base, raw, draft, branch: recording.branch,
      ...(!canUpdate ? { candidate: corrected, candidateKind: "中断时保留的识别结果" } : {}),
    }, recording.scope);
  }
  function showReview(recording: Recording, message = ""): void {
    if (!current(recording)) return;
    window.clearTimeout(endTimer.current);
    recording.completed = rawText(recording);
    recording.partial = "";
    recording.id = null;
    updatePreview(recording, true);
    const reviewMessage = message || (rawText(recording).trim() ? "" : "没有识别到语音，可按住继续说话。");
    changePhase(recording, "review", reviewMessage);
    setGestureTarget("send");
    // Finish only after a final result; keep retry controls if nothing was recognized.
    if (recording.completed.trim() || recording.releaseTarget === "edit") finishReview();
  }
  function interrupt(recording: Recording, message: string): void {
    if (!current(recording)) return;
    recording.id = null;
    if (recording.released) showReview(recording, message);
    else changePhase(recording, "interrupted", message);
  }
  function startSegment(recording: Recording): void {
    if (!current(recording) || recording.released) return;
    const id = crypto.randomUUID();
    recording.id = id;
    recording.partial = "";
    recording.pausedPrefix = undefined;
    changePhase(recording, "listening");
    void iosVoiceStart(id, recording.settings.terms).then(({ branch }) => {
      if (!current(recording) || recording.id !== id) { void iosVoiceCancel(id).catch(() => {}); return; }
      recording.branch = branch;
      if (recording.released) void iosVoiceStop(id).catch(() => {});
    }).catch((error: unknown) => {
      if (!current(recording) || recording.id !== id) return;
      interrupt(recording, error instanceof Error ? error.message : "语音启动失败，请检查权限和设备语音资源。");
    });
  }
  eventHandler.current = (event) => {
    const recording = active.current;
    if (!recording || event.id !== recording.id || !current(recording)) return;
    if (event.kind === "started") { recording.branch = event.branch; return; }
    const next = advanceVoiceSegment(recording, { kind: event.kind, text: event.text, message: event.message }, recording.released);
    recording.completed = next.completed;
    recording.partial = next.partial;
    recording.pausedPrefix = next.pausedPrefix;
    recording.emptyRestarts = next.emptyRestarts;
    if (propsRef.current.getText() !== recording.base) {
      const hasTranscript = Boolean(rawText(recording));
      if (hasTranscript) preserve(recording, false);
      cancel(hasTranscript ? "草稿已变化；识别原稿保留在语音词表中。" : "草稿已变化，已停止语音识别并保留现有内容。");
      return;
    }
    updatePreview(recording);
    if (next.action === "preview") return;
    recording.id = null;
    if (next.action === "review") { showReview(recording, event.message); return; }
    if (next.action === "interrupt") { interrupt(recording, event.message || "语音识别暂不可用，松开后可检查已识别内容。"); return; }
    startSegment(recording);
  };

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let remove: (() => Promise<void>) | undefined;
    void (async () => {
      try {
        if (!await iosVoiceAvailable() || disposed) return;
        const listener = await iosVoiceListen((event) => eventHandler.current(event));
        if (disposed) { await listener.remove(); return; }
        remove = () => listener.remove();
        setAvailable(true); propsRef.current.onAvailableChange(true);
        const p = propsRef.current;
        if (p.sessionId && p.sessionCreatedAt !== null) setHasReview(Boolean(readVoiceReview({ sessionId: p.sessionId, createdAt: p.sessionCreatedAt }, composerScope)));
      } catch { /* An older iOS App retains the existing send control. */ }
    })();
    const scopeChanging = (): void => {
      const recording = active.current;
      if (recording) { preserve(recording, true); cancel(); }
    };
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, scopeChanging);
    return () => {
      window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, scopeChanging);
      window.clearTimeout(holdTimer.current); window.clearTimeout(endTimer.current);
      const recording = active.current;
      if (recording) preserve(recording, false);
      active.current = null;
      mounted.current = false; disposed = true;
      if (recording?.id) void iosVoiceCancel(recording.id).catch(() => {});
      if (remove) void remove();
    };
  }, []);

  useEffect(() => {
    const recording = active.current;
    if ((props.disabled || !props.pageActive) && recording) {
      preserve(recording, true);
      cancel("已离开 Session 或连接发生变化，已停止识别并保留当前转写。");
    }
  }, [props.disabled, props.pageActive]);

  useEffect(() => {
    if (!available) return;
    return registerVoiceComposer((request) => applyVoiceReviewToComposer(request, {
      scope: composerScope, sessionId: propsRef.current.sessionId, createdAt: propsRef.current.sessionCreatedAt,
      busy: Boolean(active.current) || propsRef.current.applyDisabled, getText: propsRef.current.getText, setText: propsRef.current.setText,
      onDraftUserAction: propsRef.current.onDraftUserAction,
    }));
  }, [available, composerScope]);

  useEffect(() => {
    const element = previewRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [preview]);
  useEffect(() => {
    if (phase === "review") confirmRef.current?.focus({ preventScroll: true });
  }, [phase]);

  function begin(source: Exclude<VoiceSource, "review">): void {
    const p = propsRef.current;
    const scope = getLocalDraftScope();
    if (!press.current || p.disabled || !p.pageActive || !scope || scope !== composerScope || !p.sessionId || p.sessionCreatedAt === null) {
      setNotice("请先连接并选择 Session。"); return;
    }
    if (source === "input" && p.getText().length !== 0) { setNotice("草稿已变化，请检查后再操作。"); return; }
    const recording: Recording = {
      id: null, scope, sessionId: p.sessionId, createdAt: p.sessionCreatedAt, base: p.getText(), attachmentKey: p.getAttachmentKey(),
      settings: parseIosVoiceSettings(readVoiceTerms(scope)), completed: "", partial: "", released: false,
      phase: "listening", source, releaseTarget: "send", emptyRestarts: 0,
    };
    active.current = recording;
    setBusy(true); p.onBusyChange(true); setPreview(""); setNotice("");
    startSegment(recording);
  }
  function continueRecording(): void {
    const recording = active.current;
    if (!recording || !current(recording) || recording.phase !== "review") return;
    recording.released = false;
    recording.source = "review";
    recording.releaseTarget = "send";
    recording.emptyRestarts = 0;
    startSegment(recording);
  }
  function pointerDown(event: PointerEvent<HTMLButtonElement>, source: VoiceSource): void {
    const recording = active.current;
    if (event.button !== 0) return;
    if (propsRef.current.inputDisabled || !propsRef.current.pageActive ||
      (source === "review" ? !recording || recording.phase !== "review" : Boolean(recording))) {
      // A press begun while stopping cannot confirm a draft that appears during it.
      suppressClick.current = true;
      return;
    }
    suppressClick.current = false;
    press.current = { id: event.pointerId, x: event.clientX, y: event.clientY, held: false, target: "send" };
    event.currentTarget.setPointerCapture(event.pointerId);
    holdTimer.current = window.setTimeout(() => {
      if (!press.current || press.current.id !== event.pointerId) return;
      press.current.held = true;
      suppressClick.current = true;
      if (source === "review") continueRecording(); else begin(source);
    }, HOLD_MS);
  }
  function pointerMove(event: PointerEvent<HTMLButtonElement>): void {
    const value = press.current;
    if (!value || value.id !== event.pointerId) return;
    const target = resolveVoiceGesture(event.clientX, event.clientY, value.x, value.y, cancelZoneRef.current?.getBoundingClientRect() ?? null, editZoneRef.current?.getBoundingClientRect() ?? null);
    if (!value.held && target === "cancel") { window.clearTimeout(holdTimer.current); value.target = "cancel"; suppressClick.current = true; }
    else if (value.held) { value.target = target; setGestureTarget(target); }
  }
  function pointerEnd(event: PointerEvent<HTMLButtonElement>, cancelled = false): void {
    const value = press.current;
    if (!value || value.id !== event.pointerId) return;
    window.clearTimeout(holdTimer.current);
    press.current = null;
    if (!value.held) { if (cancelled || value.target === "cancel") suppressClick.current = true; return; }
    suppressClick.current = true;
    if (cancelled) {
      const recording = active.current;
      if (recording) preserve(recording, true);
      cancel("语音手势被中断，已保留当前转写和附件。");
      return;
    }
    value.target = resolveVoiceGesture(event.clientX, event.clientY, value.x, value.y, cancelZoneRef.current?.getBoundingClientRect() ?? null, editZoneRef.current?.getBoundingClientRect() ?? null);
    if (value.target === "cancel") { cancel("已取消本次语音，原草稿和附件已保留。"); return; }
    const recording = active.current;
    if (!recording) return;
    recording.releaseTarget = value.target;
    recording.released = true;
    if (!recording.id || recording.phase === "interrupted") { showReview(recording, recording.message); return; }
    const id = recording.id;
    changePhase(recording, "stopping");
    void iosVoiceStop(id).catch(() => {
      if (current(recording) && recording.id === id) {
        void iosVoiceCancel(id).catch(() => {});
        showReview(recording, "识别结束失败，已保留当前转写。");
      }
    });
    endTimer.current = window.setTimeout(() => {
      if (current(recording) && recording.id === id) {
        void iosVoiceCancel(id).catch(() => {});
        showReview(recording, "识别响应超时，已保留当前转写。");
      }
    }, 9_000);
  }
  function overlayKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (phase !== "review") return;
    if (event.key === "Escape") { event.preventDefault(); cancel("已取消本次语音，原草稿和附件已保留。"); return; }
    if (event.key !== "Tab") return;
    const first = event.currentTarget.querySelector<HTMLButtonElement>(".ios-voice-overlay-cancel");
    const last = event.currentTarget.querySelector<HTMLButtonElement>(".ios-voice-overlay-edit") ?? confirmRef.current;
    if (event.shiftKey && document.activeElement === first && last) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last && first) { event.preventDefault(); first.focus(); }
  }
  function finishReview(): void {
    const recording = active.current;
    if (!recording || !current(recording) || recording.phase !== "review") return;
    const raw = rawText(recording);
    if (propsRef.current.getText() !== recording.base) {
      if (raw) preserve(recording, false);
      cancel(raw ? "草稿已变化；识别原稿保留在语音词表中。" : "草稿已变化，已保留现有内容。");
      return;
    }
    if (!raw) { const message = recording.message || "没有识别到语音，原草稿已保留。"; finish(recording); setNotice(message); return; }
    const next = voiceDraft(recording.base, applyIosVoiceReplacements(raw, recording.settings));
    const tooLong = voiceDraftExceedsTerminalLimit(next);
    const attachmentKey = propsRef.current.getAttachmentKey();
    const attachmentsChanged = attachmentKey !== recording.attachmentKey;
    // WebKit can run the next animation frame while the old draft is still
    // read-only. Commit the draft and release the gesture before focusing.
    flushSync(() => {
      propsRef.current.onDraftUserAction();
      propsRef.current.setText(next);
      finish(recording);
    });
    const saved = writeVoiceReview({ sessionId: recording.sessionId, createdAt: recording.createdAt }, {
      base: recording.base, raw, draft: next, branch: recording.branch,
    }, recording.scope);
    setHasReview(true);
    const { scope, sessionId, createdAt } = recording;
    const p = propsRef.current;
    const actual = { scope: getLocalDraftScope(), sessionId: p.sessionId, createdAt: p.sessionCreatedAt,
      text: p.getText(), attachmentKey: p.getAttachmentKey() };
    const expected = { scope, sessionId, createdAt, text: next, attachmentKey: recording.attachmentKey };
    const ready = mounted.current && p.pageActive && p.canSend && !p.inputDisabled && !p.disabled && !p.sendDisabled &&
      !p.applyDisabled && !active.current;
    if (shouldAutoSendVoice({ releaseTarget: recording.releaseTarget, expected, actual, ready, recognitionMessage: recording.message })) {
      setNotice("");
      p.onSend();
      return;
    }
    if (mounted.current && p.pageActive && !p.inputDisabled && !active.current &&
      voiceComposerTargetMatches({ ...expected, attachmentKey }, actual)) p.focusInput();
    const message = tooLong ? "草稿超过 32 KiB，请拆分后发送。"
      : recording.message ? "识别未完整结束，已保留当前文字，请检查后发送。"
      : attachmentsChanged ? "附件已变化，请检查草稿和附件后再发送。"
      : recording.releaseTarget === "send" ? "未能自动发送，内容已保留在草稿中，请检查后发送。"
      : next.length > 8_000 ? "已完整保留超过 8,000 字的草稿，请检查后发送。"
      : "语音已写入草稿，请确认后发送。";
    setNotice(saved ? message : message + " 原稿未能持久保存，请勿刷新页面。");
  }

  if (!available) return <ComposerPrimitive.Send className="dashboard-compose-send" type="button" disabled={props.disabled}
    aria-label={props.sendAriaLabel} title={props.sendDisabled ? "连接不可用，恢复后可发送" : undefined}>
    <span className="dashboard-send-label">{props.sendingLabel}</span><span aria-hidden="true">↑</span></ComposerPrimitive.Send>;

  const showReviewControls = phase === "review" || (active.current?.source === "review" && phase !== "idle");
  const overlayStatus = cancelGesture ? "松开取消，下滑继续说话" : gestureTarget === "edit" ? "松开编辑" : phase === "stopping" ? "正在完成识别…" : phase === "interrupted" ? (overlayMessage || "识别已中断，松开后检查") : phase === "review" ? (overlayMessage || "检查文字后完成，或按住继续说话") : "松手 发送";
  return <>
    {props.inputSlot && (busy || (!props.text && !props.inputFocused)) ? createPortal(
      <button type="button" className="dashboard-voice-input"
        disabled={props.inputDisabled && !busy}
        aria-label={busy ? (cancelGesture ? "松开取消语音" : gestureTarget === "edit" ? "松开编辑" : "松手发送，滑动可取消或编辑") : "按住说话转文字，轻点输入文字"}
        title={props.sendDisabled ? "轻点输入文字，连接恢复后可按住说话" : "按住说话，松手发送，滑动可取消或编辑。轻点输入文字"}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => pointerDown(event, "input")} onPointerMove={pointerMove} onPointerUp={(event) => pointerEnd(event)}
        onPointerCancel={(event) => pointerEnd(event, true)} onLostPointerCapture={(event) => pointerEnd(event, true)}
        onClick={() => {
          if (suppressClick.current) { suppressClick.current = false; return; }
          if (!propsRef.current.inputDisabled && propsRef.current.pageActive && !active.current) propsRef.current.focusInput();
        }}>{!busy ? <span className="dashboard-voice-input-hint">可按住 转文字</span> : null}</button>, props.inputSlot) : null}
    {busy ? createPortal(<div className={"ios-voice-overlay" + (showReviewControls ? " is-interactive" : "") + (cancelGesture ? " is-cancelling" : "")}
      role={phase === "review" ? "dialog" : undefined} aria-modal={phase === "review" ? true : undefined} aria-label={phase === "review" ? "语音识别结果" : undefined} onKeyDown={overlayKeyDown}>
      <div className="ios-voice-overlay-content">
        <div className="ios-voice-preview" ref={previewRef} role="status" aria-live="polite">{preview || "正在听…"}</div>
        <div className="ios-voice-overlay-status" role="status" aria-live="polite">{overlayStatus}</div>
      </div>
      <div className={"ios-voice-gesture-zones" + (phase === "listening" || phase === "interrupted" ? " is-visible" : "")} aria-hidden="true">
        <div ref={cancelZoneRef} className={"ios-voice-gesture-zone" + (gestureTarget === "cancel" ? " is-selected" : "")}>
          <svg className="ios-voice-gesture-shape" viewBox="0 0 460 320" preserveAspectRatio="none" aria-hidden="true">
            <path d={GESTURE_CURVE_PATH} />
          </svg><span>取消</span>
        </div>
        <div ref={editZoneRef} className={"ios-voice-gesture-zone" + (gestureTarget === "edit" ? " is-selected" : "")}>
          <svg className="ios-voice-gesture-shape" viewBox="0 0 460 320" preserveAspectRatio="none" aria-hidden="true">
            <path d={GESTURE_CURVE_PATH} />
          </svg><span>编辑</span>
        </div>
      </div>
      <div className={"ios-voice-overlay-controls" + (showReviewControls ? " is-visible" : "")} aria-hidden={!showReviewControls}>
        <button type="button" className="ios-voice-overlay-cancel" disabled={phase !== "review"} onClick={() => cancel("已取消本次语音，原草稿和附件已保留。")}>取消</button>
        <button type="button" ref={confirmRef} className="ios-voice-overlay-confirm" tabIndex={showReviewControls ? 0 : -1}
          aria-label="轻点完成，按住继续说话" onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => pointerDown(event, "review")} onPointerMove={pointerMove} onPointerUp={(event) => pointerEnd(event)}
          onPointerCancel={(event) => pointerEnd(event, true)} onLostPointerCapture={(event) => pointerEnd(event, true)}
          onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } finishReview(); }}>
          <span aria-hidden="true">✓</span><small>轻点完成 · 按住继续说话</small>
        </button>
        <button type="button" className="ios-voice-overlay-edit" disabled={phase !== "review"} onClick={() => finishReview()}>编辑</button>
      </div>
      {!showReviewControls ? <div className="ios-voice-overlay-arc" aria-hidden="true" /> : null}
    </div>, document.body) : null}
    <button type="button" className={"dashboard-compose-send dashboard-voice-send" + (!props.canSend && !busy ? " is-empty" : "")}
      disabled={props.disabled && !busy} aria-label={props.sendDisabled ? props.sendAriaLabel : "轻点发送消息，长按说话并松手发送"}
      title={props.sendDisabled ? "连接不可用，恢复后可发送" : "轻点发送消息。长按说话，松手发送，滑动可取消或编辑"}
      onContextMenu={(event) => event.preventDefault()}
      // A touch may synthesize mousedown after a synchronous final result.
      // Keep that compatibility event from moving focus back to Send.
      onMouseDown={(event) => { if (suppressClick.current) event.preventDefault(); }}
      onPointerDown={(event) => pointerDown(event, "sendButton")} onPointerMove={pointerMove} onPointerUp={(event) => pointerEnd(event)}
      onPointerCancel={(event) => pointerEnd(event, true)} onLostPointerCapture={(event) => pointerEnd(event, true)}
      onClick={() => {
        if (suppressClick.current) { suppressClick.current = false; return; }
        if (propsRef.current.disabled || !propsRef.current.canSend || !propsRef.current.pageActive || active.current) return;
        if (voiceDraftExceedsTerminalLimit(propsRef.current.getText())) { setNotice("草稿超过 32 KiB，请拆分后发送。"); return; }
        setNotice("");
        propsRef.current.onSend();
      }}>
      <span className="dashboard-send-label">{props.sendingLabel}</span><span aria-hidden="true">↑</span>
    </button>
    {notice && !busy ? <div className="dashboard-voice-notice" role="status"><span>{notice}</span>
      {hasReview && props.sessionId && props.sessionCreatedAt !== null ? <Link to="/system-management/voice" state={{ voiceTarget: { sessionId: props.sessionId, createdAt: props.sessionCreatedAt } }}>整理 / 翻译</Link> : null}
      <button type="button" aria-label="关闭语音提示" onClick={() => setNotice("")}>×</button></div> : null}
  </>;
}
