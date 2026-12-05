import type { Attachment, CreateAttachment } from "@assistant-ui/react";
import { readBridgeJson } from "./bridge-json.js";
import { getLocalDraftScope } from "./local-draft-scope.js";
import { readSharedAttachment, readSharedMessage } from "./shared-space-api.js";
import { getBridgeCapabilities } from "./client-capabilities.js";

const PREFIX = "bridge-shared-space:";
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SharedSpaceComposerReference = {
  messageId: string; sessionCreatedAt: number; name: string; contentType: string; sizeBytes: number;
};
export function isSharedSpaceComposerReference(value: unknown): value is SharedSpaceComposerReference {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<SharedSpaceComposerReference>;
  return typeof item.messageId === "string" && MESSAGE_ID.test(item.messageId)
    && Number.isSafeInteger(item.sessionCreatedAt) && Number(item.sessionCreatedAt) >= 0
    && typeof item.name === "string" && item.name.length > 0 && item.name.length <= 1024
    && typeof item.contentType === "string" && item.contentType.length <= 256
    && Number.isSafeInteger(item.sizeBytes) && Number(item.sizeBytes) >= 0;
}
export function sharedSpaceComposerAttachment(item: SharedSpaceComposerReference): CreateAttachment {
  if (!isSharedSpaceComposerReference(item)) throw new Error("共享附件引用无效。");
  return { id: PREFIX + item.messageId, type: item.contentType.startsWith("image/") ? "image" : "file", name: item.name,
    contentType: item.contentType, content: [{ type: "text", text: PREFIX + JSON.stringify(item) }] };
}
export function sharedSpaceComposerFromAttachment(attachment: Pick<Attachment, "id" | "content">): SharedSpaceComposerReference | null {
  if (!attachment.id.startsWith(PREFIX) || attachment.content?.length !== 1) return null;
  const part = attachment.content[0];
  if (!part || part.type !== "text" || !part.text.startsWith(PREFIX)) return null;
  try {
    const item: unknown = JSON.parse(part.text.slice(PREFIX.length));
    return isSharedSpaceComposerReference(item) && attachment.id === PREFIX + item.messageId ? item : null;
  } catch { return null; }
}

/** Read authorized message metadata, retaining Bridge-owned attachments as references. */
export async function prepareSharedSpaceComposerImport(scope: string, messageIds: string[], sessionId: string, sessionCreatedAt: number): Promise<{ text: string; attachments: SharedSpaceComposerReference[]; legacyFiles: File[] }> {
  const checkScope = (): void => { if (!scope || scope !== getLocalDraftScope()) throw new Error("Bridge 或设备已变化，请重新选择目标。"); };
  const checkSession = async (): Promise<void> => {
    checkScope();
    const response = await fetch("/tmux-dashboard/api/sessions?includeHomes=0", { cache: "no-store" });
    const result = await readBridgeJson<{ sessions?: Array<{ id: string; createdAt: number; windows: number; endedAt?: string | null; suspendedAt?: string | null }>; error?: string }>(response);
    checkScope();
    if (!response.ok || !result.sessions?.some((session) => session.id === sessionId && session.createdAt === sessionCreatedAt
      && session.windows > 0 && !session.endedAt && !session.suspendedAt)) throw new Error(result.error || "目标 Session 已结束或重建，请重新选择。");
  };
  if (!messageIds.length || new Set(messageIds).size !== messageIds.length || messageIds.some((id) => !MESSAGE_ID.test(id))) throw new Error("共享消息编号无效。");
  await checkSession();
  const messages = [];
  for (const id of messageIds) {
    messages.push(await readSharedMessage(scope, id));
    checkScope();
  }
  const canReuse = getBridgeCapabilities()?.features.includes("shared-space-composer-references") === true;
  const legacyFiles: File[] = [];
  if (!canReuse) {
    // Older Bridge versions have no reference resolver; retain their existing import path.
    for (const message of messages) if (message.attachment) {
      const blob = await readSharedAttachment(scope, message.id);
      checkScope();
      legacyFiles.push(new File([blob], message.attachment.name, { type: message.attachment.mime, lastModified: message.createdAt }));
    }
  }
  await checkSession();
  return { text: messages.map((message) => message.text).filter(Boolean).join("\n\n"), attachments: canReuse ? messages.flatMap((message) => message.attachment ? [{
    messageId: message.id, sessionCreatedAt, name: message.attachment.name, contentType: message.attachment.mime, sizeBytes: message.attachment.size,
  }] : []) : [], legacyFiles };
}
