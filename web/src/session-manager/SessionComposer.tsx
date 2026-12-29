import { lazy, Suspense, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { ImageLightbox, ImagePreview } from "../ComposerImagePreview.js";
import { useComposerSkills } from "../ComposerSkillPicker.js";
import { createComposerImeGuard } from "../composer-ime.js";
import { useMobileBack } from "../use-mobile-back.js";
import { isSessionSubmitKey } from "./composer.js";
import { SessionComposerTools, type ReaderActions } from "./SessionComposerTools.js";
import { Icon } from "./SessionIcon.js";
import { useSessionComposer, type SessionComposerProps } from "./use-session-composer.js";

const PhoneReceiver = lazy(() => import("../ComposerTransferReceiver.js").then(module => ({ default: module.ComposerTransferReceiver })));
type Draft = ReturnType<typeof useSessionComposer>;

// Measuring by shrinking the visible textarea briefly enlarges the transcript
// and clamps its scrollTop. Measure off-flow at the actual wrapping width.
function draftHeight(node: HTMLTextAreaElement, value: string) {
  const probe = node.cloneNode(false) as HTMLTextAreaElement;
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:absolute;visibility:hidden;overflow:hidden;height:0;min-height:0;width:" + node.clientWidth + "px";
  probe.value = value;
  node.after(probe);
  const height = probe.scrollHeight;
  probe.remove();
  return height;
}

function resizeDraft(node: HTMLTextAreaElement) {
  node.style.height = draftHeight(node, node.value) + "px";
}

function revealCaret(node: HTMLTextAreaElement) {
  if (node !== document.activeElement || node.scrollHeight <= node.clientHeight) return;
  const caret = node.selectionDirection === "backward" ? node.selectionStart : node.selectionEnd;
  const bottom = caret === node.value.length ? node.scrollHeight : draftHeight(node, node.value.slice(0, caret));
  const style = getComputedStyle(node);
  const line = parseFloat(style.lineHeight) + parseFloat(style.paddingBlockStart) + parseFloat(style.paddingBlockEnd);
  node.scrollTop = Math.max(bottom - node.clientHeight, Math.min(bottom - line, node.scrollTop));
}

function Attachments({ draft }: { draft: Draft }) {
  const [previewId, setPreviewId] = useState<string>();
  const images = draft.files.filter(item => item.file?.type.startsWith("image/"));
  const position = images.findIndex(item => item.id === previewId);
  return <div className="sc-files" role="group" aria-label="待发送附件">
    {draft.files.map(({ id, name, file }) => <div className="sc-file" key={id}>
      {file?.type.startsWith("image/")
        ? <ImagePreview file={file} onOpen={() => setPreviewId(id)} />
        : <span className="sc-filename" title={name}>{name}</span>}
      <button type="button" aria-label={"移除 " + name} title={"移除 " + name}
        disabled={draft.busy || draft.adding} onClick={() => draft.remove(id)}><Icon name="close" /></button>
    </div>)}
    {position >= 0 && <ImageLightbox source={images[position]} sessionId={null}
      position={position} total={images.length}
      onNavigate={direction => setPreviewId(images[position + direction]?.id ?? previewId)}
      onClose={() => setPreviewId(undefined)} />}
  </div>;
}

export function SessionComposer(props: SessionComposerProps & ReaderActions) {
  const draft = useSessionComposer(props);
  // Only the current, verified prompt offers approval and question actions.
  // Unmount the editor and its shortcuts without dropping the draft.
  if (props.frame.prompt) return <div className="sc-editor">
    <div className="sc-question">
      <pre>{props.frame.prompt}</pre>
      <div>
        {([["previous", "上一项"], ["next", "下一项"], ["cancel", "取消"], ["confirm", "确认选项"]] as const)
          .map(([key, label]) => <button key={key} type="button" disabled={draft.controlDisabled}
            onClick={() => void draft.perform(key)}>{label}</button>)}
      </div>
      {draft.note && <small role="status">{draft.note}</small>}
    </div>
  </div>;
  return <Editor {...props} draft={draft} />;
}

function Editor({ session, frame, draft, onTop, onBottom, onFiles, filesOpen }: SessionComposerProps & ReaderActions & { draft: Draft }) {
  const { text, files, busy, adding, canSend, upload } = draft;
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [reservedHeight, setReservedHeight] = useState<number>();
  const expanded = reservedHeight !== undefined;
  const [phone, setPhone] = useState(false);
  const [drag, setDrag] = useState(false);
  const ime = useRef(createComposerImeGuard()).current;
  const skills = useComposerSkills({
    input: area, sessionId: session.id, sessionCreatedAt: session.createdAt,
    getText: () => text, setText: draft.setText,
  });
  const collapse = () => setReservedHeight(undefined);
  useMobileBack(expanded, collapse, 40, { restoreFocus: false });
  const running = frame.state === "running";
  const warning = frame.state === "draft" ? "终端已有输入，请在原 Tmux 中处理后再发送。"
    : frame.state === "unknown" ? "暂时无法确认输入框，请切到终端查看。" : "";

  function toggleEditor() {
    setReservedHeight(expanded ? undefined : host.current?.getBoundingClientRect().height);
    area.current?.focus({ preventScroll: true });
  }
  function jump(to: () => void) {
    collapse();
    to();
  }
  function send() {
    if (!canSend || phone) return;
    skills.close();
    void draft.perform("send").then(sent => { if (sent) collapse(); });
  }

  useLayoutEffect(() => {
    if (area.current && !expanded) resizeDraft(area.current);
  }, [text, expanded]);

  useLayoutEffect(() => {
    const node = area.current;
    if (!node) return;
    revealCaret(node);
    if (typeof ResizeObserver === "undefined") return;
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return;
      width = node.clientWidth;
      if (!expanded) resizeDraft(node);
      revealCaret(node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);

  function dragFiles(event: DragEvent) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? "none" : "copy";
    setDrag(!busy);
  }
  return <div ref={host} className="sc-editor" style={expanded ? { height: reservedHeight } : undefined}>
    <div className={"sc-box" + (expanded ? " sc-expanded" : "")}
      onKeyDown={event => {
        if (event.key === "Escape" && expanded && !event.defaultPrevented && !event.nativeEvent.isComposing
            && !skills.isOpen && event.currentTarget.contains(event.target as Node)) {
          event.preventDefault();
          toggleEditor();
        }
      }}
      onDragEnter={dragFiles} onDragOver={dragFiles}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrag(false); }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDrag(false);
        if (!busy) draft.addFiles([...event.dataTransfer.files]);
      }}>
      {drag && !busy && <span className="dashboard-composer-drop-hint" aria-hidden="true">松开以添加附件</span>}
      {draft.uncertain && <div className="sc-warning" role="alert">
        上一条消息送达情况未知，请先核对终端。
        <button type="button" onClick={draft.verify}>已核对</button>
      </div>}
      {(draft.problem || warning) && <small className="sc-problem" role="alert">{draft.problem || warning}</small>}
      {!!files.length && <Attachments draft={draft} />}
      <input ref={fileInput} type="file" hidden multiple disabled={busy} onChange={event => {
        draft.addFiles(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }} />
      <textarea ref={area} value={text} rows={1} aria-label="给 Codex 发消息" readOnly={busy}
        title={running ? "运行结束后可发送" : "Enter 发送 · Shift + Enter 换行 · $ 选择技能"}
        placeholder={running ? "可以先写下要追问的内容…" : "给 Codex 发消息，输入 $ 选择技能"}
        onInput={skills.onInput}
        onChange={event => draft.setText(event.currentTarget.value)}
        onPaste={event => {
          const pasted = Array.from(event.clipboardData.files);
          if (!pasted.length) return;
          event.preventDefault();
          if (!busy) draft.addFiles(pasted);
        }}
        onCompositionStart={() => ime.start()} onCompositionEnd={event => ime.end(event.timeStamp)}
        onBlur={() => { ime.reset(); skills.rememberSelection(); }}
        onKeyDown={event => {
          if (busy || ime.isImeEnter(event.nativeEvent)) return;
          skills.onKeyDown(event);
          if (!canSend || !isSessionSubmitKey(event, window.matchMedia("(pointer: coarse)").matches)) return;
          event.preventDefault();
          send();
        }} />
      {skills.picker}
      <div className="sc-actions">
        <SessionComposerTools disabled={busy || adding} expanded={expanded} toggleEditor={toggleEditor}
          skills={skills} attach={() => fileInput.current?.click()} importPhone={() => setPhone(true)}
          filesOpen={filesOpen} onFiles={onFiles} onTop={() => jump(onTop)} onBottom={() => jump(onBottom)} />
        {running ? <button className="sc-stop" type="button" aria-label="停止" title="停止当前轮次"
          disabled={draft.controlDisabled} onClick={() => void draft.perform("interrupt")}>
          <span>停止</span><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="2" fill="currentColor" /></svg>
        </button> : <button className="sc-send" type="button" aria-label="发送" title="发送" disabled={!canSend || phone}
          onClick={send}><span>发送</span><Icon name="send" /></button>}
      </div>
      <small className="sc-feedback" role="status">
        {upload ? <>
          <span>{upload.saving ? "保存中" : "正在上传"} {upload.index + 1}/{files.length} · {upload.name}</span>
          <progress max={upload.total || 1} value={upload.bytes} aria-label={upload.name + " 上传进度"} />
          {Math.floor(100 * upload.bytes / Math.max(1, upload.total))}%
        </> : draft.note}
      </small>
    </div>
    {phone && createPortal(<Suspense fallback={null}><PhoneReceiver sessionId={session.id} sessionCreatedAt={session.createdAt}
      onImportText={draft.importText} onImportFile={draft.importFile} onClose={() => setPhone(false)} /></Suspense>, document.body)}
  </div>;
}
