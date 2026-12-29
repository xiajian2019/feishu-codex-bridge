import { getLocalDraftScope } from "./local-draft-scope.js";
import { readBridgeJson } from "./bridge-json.js";
import type { SharedSpaceOutboxItem } from "./shared-space-outbox.js";

export type SharedSpaceMessage = {
  seq: number; id: string; senderId: string; senderName: string; recipientId: string | null; text: string; createdAt: number;
  attachment: { id: string; name: string; mime: string; size: number; sha256: string } | null;
  delivery: { total: number; delivered: number }; deliveredAt: number | null;
  revision?: number; editedAt?: number | null; hidden?: boolean; visibilityRevision?: number;
};
export type SharedSpaceDevice = { id: string; name: string; type: string; online: boolean };
export type SharedSpaceState = { me: { id: string; name: string }; devices: SharedSpaceDevice[]; messages: SharedSpaceMessage[]; iceServers: RTCIceServer[]; turnConfigured: boolean };
type UploadStatus = { id: string; offset: number; size: number; status: "uploading" | "complete" };
class SpaceRequestError extends Error { constructor(public readonly status: number, message: string) { super(message); } }
let tokenCache: { scope: string; value: string } | null = null;

function checkScope(scope: string): void {
  if (!scope || getLocalDraftScope() !== scope) throw new DOMException("Bridge 或设备已变化，待发送内容仍保存在原环境。", "AbortError");
}

async function fetchWithTimeout(path: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const external = init.signal;
  const abort = (): void => controller.abort(external?.reason);
  if (external?.aborted) abort(); else external?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = globalThis.setTimeout(() => { timedOut = true; controller.abort(); }, 20_000);
  try { return await fetch(path, { ...init, signal: controller.signal }); }
  catch (error) { if (timedOut) throw new Error("连接 Bridge 超时，请检查网络后重试。"); throw error; }
  finally { globalThis.clearTimeout(timer); external?.removeEventListener("abort", abort); }
}

async function token(scope: string, refresh = false): Promise<string> {
  checkScope(scope);
  if (!refresh && tokenCache?.scope === scope) return tokenCache.value;
  const response = await fetchWithTimeout("/api/session", { cache: "no-store" });
  const result = await readBridgeJson<{ actionToken?: string; error?: string }>(response);
  checkScope(scope);
  if (!response.ok || !result.actionToken) throw new SpaceRequestError(response.status, result.error || "无法获取当前设备授权。");
  tokenCache = { scope, value: result.actionToken };
  return result.actionToken;
}

async function spaceFetch(scope: string, path: string, init: RequestInit = {}): Promise<Response> {
  checkScope(scope);
  const method = (init.method ?? "GET").toUpperCase();
  const mutating = method !== "GET" && method !== "HEAD";
  const issue = async (refresh: boolean): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (mutating) headers.set("X-Bridge-Action-Token", await token(scope, refresh));
    checkScope(scope);
    const response = await fetchWithTimeout(path, { ...init, headers, cache: "no-store" });
    checkScope(scope);
    return response;
  };
  let response = await issue(false);
  if (mutating && response.status === 403) { tokenCache = null; response = await issue(true); }
  if (!response.ok) {
    let message = `共享空间请求失败（${response.status}）。`;
    try { const result = await readBridgeJson<{ error?: string }>(response); if (result.error) message = result.error; } catch { /* Keep status message. */ }
    throw new SpaceRequestError(response.status, message);
  }
  return response;
}

async function json<T>(scope: string, path: string, init?: RequestInit): Promise<T> {
  return readBridgeJson<T>(await spaceFetch(scope, path, init));
}
const jsonPost = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function readSharedSpace(scope: string): Promise<SharedSpaceState> { return json(scope, "/api/shared-space/state"); }
export type SharedSpaceDirectMessage = { id: string; senderId: string; recipientId: string | null; text: string };
export async function verifySharedDirectMessage(scope: string, direct: SharedSpaceDirectMessage): Promise<SharedSpaceMessage> {
  const result = await json<{ message: Omit<SharedSpaceMessage, "text"> & { textSha256: string } }>(scope,
    `/api/shared-space/messages/${encodeURIComponent(direct.id)}/proof`);
  if (result.message.senderId !== direct.senderId || result.message.recipientId !== direct.recipientId) throw new Error("共享消息来源不匹配。");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(direct.text));
  checkScope(scope);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== result.message.textSha256) throw new Error("共享消息校验失败。");
  const { textSha256: _textSha256, ...metadata } = result.message;
  return { ...metadata, text: direct.text };
}
export async function readSharedMessage(scope: string, id: string): Promise<SharedSpaceMessage> {
  return (await json<{ message: SharedSpaceMessage }>(scope, `/api/shared-space/messages/${encodeURIComponent(id)}`)).message;
}
export async function editSharedMessage(scope: string, id: string, text: string, revision: number): Promise<SharedSpaceMessage> {
  const result = await json<{ message: SharedSpaceMessage }>(scope, `/api/shared-space/messages/${encodeURIComponent(id)}`, {
    ...jsonPost({ text, revision }), method: "PATCH",
  });
  return result.message;
}
export async function setSharedMessageHidden(scope: string, id: string, hidden: boolean): Promise<SharedSpaceMessage> {
  const result = await json<{ message: SharedSpaceMessage }>(scope, `/api/shared-space/messages/${encodeURIComponent(id)}/visibility`, {
    ...jsonPost({ hidden }), method: "PUT",
  });
  return result.message;
}
export function readOlderSharedMessages(scope: string, before: number): Promise<{ messages: SharedSpaceMessage[] }> {
  return json(scope, `/api/shared-space/messages?before=${before}`);
}
export function acknowledgeSharedMessages(scope: string, ids: string[]): Promise<{ ok: boolean }> {
  return json(scope, "/api/shared-space/receipts", jsonPost({ ids: ids.slice(0, 100) }));
}
export async function readSharedAttachment(scope: string, id: string, signal?: AbortSignal): Promise<Blob> {
  const blob = await (await spaceFetch(scope, `/api/shared-space/messages/${encodeURIComponent(id)}/content`, { signal })).blob();
  checkScope(scope);
  return blob;
}

export async function resolveSharedComposerAttachments(scope: string, sessionId: string, sessionCreatedAt: number, ids: string[], retainForSchedule = false): Promise<Array<{ messageId: string; path: string; name: string; contentType: string; sizeBytes: number }>> {
  const assets: Array<{ messageId: string; path: string; name: string; contentType: string; sizeBytes: number }> = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const result = await json<{ assets: typeof assets }>(scope, "/api/shared-space/composer/resolve", jsonPost({ sessionId, sessionCreatedAt, ids: batch, ...(retainForSchedule ? { retainForSchedule: true } : {}) }));
    if (!Array.isArray(result.assets) || result.assets.length !== batch.length
      || result.assets.some((item, index) => !item || item.messageId !== batch[index] || typeof item.path !== "string" || !item.path
        || typeof item.name !== "string" || typeof item.contentType !== "string" || !Number.isSafeInteger(item.sizeBytes))) {
      throw new Error("Bridge 返回的共享附件与草稿不匹配。");
    }
    assets.push(...result.assets);
  }
  return assets;
}

/** Probe the actual endpoint when capability metadata is absent or stale. */
export async function probeSharedComposerReferences(scope: string, sessionId: string, sessionCreatedAt: number, messageId: string): Promise<boolean> {
  try {
    await resolveSharedComposerAttachments(scope, sessionId, sessionCreatedAt, [messageId]);
    return true;
  } catch (error) {
    // Other 404s may mean the attachment is no longer accessible. Never treat
    // authorization, integrity, network, or Session failures as an old server.
    if (error instanceof SpaceRequestError && error.status === 404
      && ["共享空间接口不存在。", "共享空间请求失败（404）。", "Not Found"].includes(error.message)) return false;
    throw error;
  }
}

export async function sendSharedOutboxItem(item: SharedSpaceOutboxItem, onProgress?: (sent: number, total: number) => void): Promise<SharedSpaceMessage> {
  checkScope(item.scope);
  if (item.file) {
    const metadata = { id: item.id, name: item.fileName, mime: item.fileMime, size: item.file.size };
    let status = await json<UploadStatus>(item.scope, "/api/shared-space/uploads", jsonPost(metadata));
    const chunkSize = 1024 * 1024;
    while (status.status !== "complete" && status.offset < item.file.size) {
      checkScope(item.scope);
      const start = status.offset;
      try {
        status = await json<UploadStatus>(item.scope, `/api/shared-space/uploads/${item.id}?offset=${start}`, {
          method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: item.file.slice(start, start + chunkSize),
        });
      } catch (error) {
        if (error instanceof SpaceRequestError && error.status === 409) {
          status = await json<UploadStatus>(item.scope, `/api/shared-space/uploads/${item.id}`);
          if (status.offset === start) throw error;
        } else throw error;
      }
      onProgress?.(status.offset, item.file.size);
    }
    if (status.status !== "complete") await json(item.scope, `/api/shared-space/uploads/${item.id}/complete`, jsonPost({}));
  }
  const result = await json<{ message: SharedSpaceMessage }>(item.scope, "/api/shared-space/messages", jsonPost({
    id: item.id, recipientId: item.recipientId, text: item.text, attachmentId: item.file ? item.id : null,
  }));
  return result.message;
}
