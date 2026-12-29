import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionChatAction, SessionLiveFrame } from "../../../src/session-chat-types.js";
import { appendComposerTransferText } from "../composer-transfer-text.js";
import { createPasteAttachmentQueue } from "../composer-paste-attachments.js";
import { uploadFileInChunks } from "../download-upload.js";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, scopedStorageKey } from "../local-draft-scope.js";
import {
  clearDraftAttachments, clearDraftMetadata, loadDraftAttachment, loadDraftMetadata,
  saveDraftAttachment, saveDraftMetadata, type DraftAttachment,
} from "../tmux-draft-store.js";
import { actOnSession, DeliveryError } from "./live.js";
import { sessionMessageError } from "./composer.js";
import { sessionKey, type Session } from "./model.js";

type Attachment = DraftAttachment & { file?: File };
type UploadProgress = { index: number; name: string; bytes: number; total: number; saving: boolean };
export type SessionComposerProps = {
  session: Session;
  frame: SessionLiveFrame;
  disabled: boolean;
  historyContext?: string;
  refresh: () => void;
  sent: (message: string) => void;
};

function uniqueId() {
  return crypto.randomUUID?.() ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

function pending(key: string | null) {
  try { return !!key && !!localStorage.getItem(key); } catch { return false; }
}

export function useSessionComposer({ session, frame, disabled, historyContext, refresh, sent }: SessionComposerProps) {
  const scope = getLocalDraftScope();
  // Reuse storage and logout cleanup without sharing any draft keys with Tmux.
  const draftId = "session-chat:" + sessionKey(session) + ":" + frame.target;
  const mark = scopedStorageKey("session-chat-pending", draftId);
  const [initial] = useState(() => loadDraftMetadata(draftId));
  const [text, setText] = useState(initial?.text ?? "");
  const [files, setFiles] = useState<Attachment[]>(initial?.attachments ?? []);
  const [restoring, setRestoring] = useState(!!initial?.attachments.length);
  const [uncertain, setUncertain] = useState(() => pending(mark));
  const [adding, setAdding] = useState(0);
  const [sending, setSending] = useState(false);
  const [upload, setUpload] = useState<UploadProgress>();
  const [note, setNote] = useState("");
  const [submittedKey, setSubmittedKey] = useState("");
  const controlPending = submittedKey === frame.controlId;
  useEffect(() => {
    if (!submittedKey) return;
    if (!controlPending) { setSubmittedKey(""); setNote(""); return; }
    const timer = window.setTimeout(() => setSubmittedKey(""), 2500);
    return () => clearTimeout(timer);
  }, [controlPending, submittedKey]);
  const controller = useRef<AbortController | null>(null);
  const active = useRef(true);
  const current = useRef({ text, files });
  const latest = useRef({ frame, disabled, historyContext });
  useLayoutEffect(() => { latest.current = { frame, disabled, historyContext }; }, [frame, disabled, historyContext]);

  useLayoutEffect(() => {
    active.current = true;
    const cancel = () => {
      active.current = false;
      controller.current?.abort();
    };
    window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, cancel);
    return () => {
      cancel();
      window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, cancel);
    };
  }, []);
  useEffect(() => {
    if (!initial?.attachments.length) return;
    let cancelled = false;
    void Promise.all(initial.attachments.map(async item => ({
      ...item, file: await loadDraftAttachment(draftId, item.id).catch(() => null) ?? undefined,
    }))).then(restored => {
      if (cancelled || !active.current || scope !== getLocalDraftScope()) return;
      current.current.files = restored;
      setFiles(restored);
      setRestoring(false);
    });
    return () => { cancelled = true; };
  }, [initial, draftId, scope]);

  function change(value: string, items: Attachment[]) {
    if (!active.current || scope !== getLocalDraftScope()) return;
    const hadFiles = !!current.current.files.length;
    current.current = { text: value, files: items };
    setText(value);
    setFiles(items);
    if (value || items.length) {
      saveDraftMetadata(draftId, { text: value, attachments: items.map(({ id, name, size, contentType, lastModified }) =>
        ({ id, name, size, contentType, lastModified })) }, scope);
    } else clearDraftMetadata(draftId, scope);
    if (!items.length && hadFiles) void clearDraftAttachments(draftId);
  }

  const queue = useMemo(() => createPasteAttachmentQueue({
    getState: () => ({ attachments: current.current.files }),
    async addAttachment(file) {
      const id = uniqueId();
      await saveDraftAttachment(draftId, id, file);
      if (!active.current || getLocalDraftScope() !== scope) return;
      change(current.current.text, [...current.current.files, {
        id, name: file.name, contentType: file.type, size: file.size, lastModified: file.lastModified, file,
      }]);
    },
  }, () => active.current && getLocalDraftScope() === scope), [draftId, scope]);

  const busy = sending || restoring;
  const missing = !restoring && files.some(item => !item.file);
  const validation = useMemo(() => sessionMessageError(text, files.length), [text, files.length]);
  const problem = missing ? "有附件未恢复，请移除后重新选择。" : validation;
  const canSend = !disabled && !busy && !adding && !problem && !uncertain
    && frame.state === "ready" && (!!text.trim() || !!files.length);

  // A phone transfer must not be acknowledged after switching the target or
  // losing an attachment. Local picker, drop and paste use the same queue.
  function assertCurrent() {
    if (!active.current || getLocalDraftScope() !== scope) throw new Error("会话已切换。");
    if (controller.current || restoring) throw new Error("请等待当前操作完成。");
  }
  async function add(items: File[]) {
    assertCurrent();
    setAdding(n => n + 1);
    setNote("");
    try {
      const result = await queue(items);
      assertCurrent();
      if (result.errors.length) throw new Error("部分附件无法读取，请重新添加。");
      if (result.duplicates) setNote("图片已在附件中，无需重复添加。");
    } finally { setAdding(n => n - 1); }
  }

  function markPending(key?: string) {
    if (scope !== getLocalDraftScope()) return;
    setUncertain(!!key);
    if (!mark) return;
    try {
      if (key) localStorage.setItem(mark, key);
      else localStorage.removeItem(mark);
    } catch { /* Keep the in-memory warning when storage is unavailable. */ }
  }

  async function perform(action: SessionChatAction) {
    if (controller.current || !active.current || disabled || busy || controlPending || scope !== getLocalDraftScope()
        || (action === "send" && !canSend)) return;
    const request = new AbortController();
    controller.current = request;
    const signal = request.signal;
    const valid = () => !signal.aborted && active.current && scope === getLocalDraftScope();
    setNote("");
    setSending(true);
    try {
      if (action !== "send") {
        await actOnSession(session, frame, action, signal);
        if (valid() && latest.current.frame.controlId === frame.controlId) {
          setSubmittedKey(frame.controlId);
          setNote(action === "interrupt" ? "已发送停止请求，正在核对终端。" : "已提交，正在等待更新。");
        }
        return;
      }

      const attachments = [];
      for (const [index, { file }] of files.entries()) {
        if (!file || !valid()) return;
        let uploadId = "";
        const report = (bytes: number, saving: boolean) => {
          if (valid()) setUpload({ index, name: file.name, bytes, total: file.size, saving });
        };
        report(0, false);
        await uploadFileInChunks(file, {
          endpoint: "/tmux-dashboard/api/attachments/uploads", signal, parallel: true,
          onProgress: report,
          onMetric: metric => { if (metric.type === "created") uploadId = metric.uploadId; },
        });
        if (!uploadId) throw new Error("未取得附件标识，请检查上传结果。");
        attachments.push({ uploadId, name: file.name, contentType: file.type });
      }
      if (!valid()) return;
      setUpload(undefined);
      if (latest.current.disabled || latest.current.frame.controlId !== frame.controlId
          || latest.current.historyContext !== historyContext) {
        throw new Error("会话状态已变化，请核对后再发送。");
      }
      const idempotencyKey = uniqueId();
      markPending(idempotencyKey);
      await actOnSession(session, frame, action, signal, { idempotencyKey, text,
        ...(historyContext ? { historyContext } : {}), ...(attachments.length ? { attachments } : {}) });
      if (!valid()) return;
      markPending();
      change("", []);
      sent([text.trim(), files.length ? "（含附件）" : ""].filter(Boolean).join("\n"));
      return true;
    } catch (error) {
      if (!valid()) return;
      if (action === "send" && !(error instanceof DeliveryError && error.uncertain)) markPending();
      setNote(error instanceof Error ? error.message : "发送失败，请检查终端。");
    } finally {
      controller.current = null;
      if (valid()) { setUpload(undefined); setSending(false); refresh(); }
    }
  }

  return {
    text, files, busy, upload, problem, canSend, adding: !!adding,
    note: restoring ? "正在恢复附件…" : adding ? "正在添加附件…" : sending ? "正在发送…" : note,
    uncertain: uncertain && !sending,
    verify() { markPending(); setNote(""); },
    setText(value: string) { setNote(""); change(value, current.current.files); },
    remove(id: string) { setNote(""); change(text, files.filter(item => item.id !== id)); },
    addFiles(items: File[]) { void add(items).catch(error => setNote(error.message)); },
    importText(incoming: string) {
      assertCurrent();
      change(appendComposerTransferText(current.current.text, incoming), current.current.files);
    },
    importFile: (file: File) => add([file]),
    controlDisabled: disabled || busy || controlPending,
    perform,
  };
}
