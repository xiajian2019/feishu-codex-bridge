import { getActionToken } from "./api.js";
import { BridgeResponseError, readBridgeJson } from "./bridge-json.js";
import { getLocalDraftScope } from "./local-draft-scope.js";
import { copyMobileImage, copyMobileText, getBridgeOrigin, isMobileApp } from "./mobile-runtime.js";

const API_ROOT = "/tmux-dashboard/api";
const PREVIEW_TEXT_LIMIT = 2 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(["apng", "avif", "bmp", "gif", "jpeg", "jpg", "png", "webp"]);

export type PreviewScope = { sessionId: string; createdAt?: number; root?: string };
export interface PreviewFile {
  name: string;
  path: string;
  relativePath: string | null;
  root: string;
  size: number;
  type: "image" | "markdown" | "pdf" | "binary" | "text";
  content?: string;
  inlineHtml?: boolean;
  blob?: Blob;
  mimeType: string;
  tooLarge?: boolean;
  downloadUrl: string;
}

export function sessionFilesUrl(sessionId: string, action: "list" | "upload" | "download", path: string): string {
  const suffix = action === "list" ? "" : `/${action}`;
  const url = new URL(`${API_ROOT}/sessions/${encodeURIComponent(sessionId)}/files${suffix}`, getBridgeOrigin());
  url.searchParams.set("path", path);
  return url.pathname + url.search;
}

export function shareFileType(name: string, receivedType: string): string {
  if (receivedType && receivedType !== "application/octet-stream") return receivedType;
  const types: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
    pdf: "application/pdf", txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv",
    zip: "application/zip", mp4: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg",
  };
  return types[fileExtension(name)] ?? "application/octet-stream";
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function formatFileSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export async function responseError(response: Response): Promise<string> {
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  return payload?.error || `Request failed (${response.status}).`;
}

export async function copyTextToClipboard(value: string): Promise<void> {
  if (isMobileApp()) return copyMobileText(value);
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "0";
  field.style.top = "0";
  field.style.width = "1px";
  field.style.height = "1px";
  field.style.padding = "0";
  field.style.border = "0";
  field.style.opacity = "0.01";
  field.style.fontSize = "16px";
  (document.querySelector("dialog[open].tmux-files-preview") ?? document.body).append(field);
  let copied = false;
  try {
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, field.value.length);
    copied = document.execCommand("copy");
  } finally {
    field.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  }

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // The synchronous fallback above keeps working on HTTP LAN pages and iOS Safari.
    }
  }
  if (!copied) throw new Error("此浏览器无法访问剪贴板。");
}

export async function copyImageToClipboard(blob: Blob): Promise<void> {
  if (isMobileApp()) return copyMobileImage(blob);
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined" || !blob.type.startsWith("image/")) {
    throw new Error("此浏览器不支持复制图片。");
  }
  await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
}

// Older Bridge listings have no creation time or preview endpoint. Preserve
// their existing relative-path reader, without granting any new path access.
async function legacyFile(scope: PreviewScope, input: string, signal: AbortSignal, imageOnly: boolean): Promise<PreviewFile> {
  const root = scope.root!;
  const prefix = root === "/" ? "/" : root + "/";
  const relativePath = input.startsWith(prefix) ? input.slice(prefix.length) : input;
  if (relativePath.startsWith("/") || relativePath.split("/").includes("..")) {
    throw new Error("当前 Bridge 仅支持 Session 内的文件，请升级服务端后再预览临时文件。");
  }
  const name = relativePath.split("/").pop()!;
  const ext = fileExtension(name);
  const image = IMAGE_EXTENSIONS.has(ext);
  if (imageOnly && !image) throw new Error("不支持此图片格式。");
  const downloadUrl = sessionFilesUrl(scope.sessionId, "download", relativePath) + "&expectedRoot=" + encodeURIComponent(root);
  const response = await fetch(downloadUrl, { signal });
  if (!response.ok) throw new Error(await responseError(response));
  const size = Number(response.headers.get("content-length"));
  const basic = { name, root, path: prefix + relativePath, relativePath, size, downloadUrl, mimeType: shareFileType(name, "") };
  if (image || ext === "pdf") {
    const data = await response.blob();
    const mimeType = image && !basic.mimeType.startsWith("image/") ? "image/" + ext : basic.mimeType;
    return { ...basic, mimeType, type: image ? "image" : "pdf", blob: data.slice(0, data.size, mimeType) };
  }
  if (size > PREVIEW_TEXT_LIMIT) {
    await response.body?.cancel();
    return { ...basic, type: "binary", tooLarge: true };
  }
  const content = await response.text();
  return { ...basic, content, type: ext === "md" || ext === "markdown" ? "markdown" : "text" };
}

export async function loadPreview(scope: PreviewScope, path: string, signal: AbortSignal, imageOnly = false): Promise<PreviewFile> {
  const identity = getLocalDraftScope();

  const endpoint = API_ROOT + "/sessions/" + encodeURIComponent(scope.sessionId) + "/file-preview";
  const checkScope = () => {
    if (signal.aborted || identity !== getLocalDraftScope()) throw new DOMException("预览已取消。", "AbortError");
  };
  if (scope.createdAt === undefined && scope.root) {
    const file = await legacyFile(scope, path, signal, imageOnly);
    checkScope();
    return file;
  }
  const token = await getActionToken(signal);
  checkScope();
  if (!imageOnly) console.info("[tmux-file-preview] request", { sessionId: scope.sessionId });
  const response = await fetch(endpoint, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", "X-Bridge-Action-Token": token, "X-Bridge-Session-Created-At": String(scope.createdAt) },
    body: JSON.stringify({ path, expectedRoot: scope.root, imageOnly }),
  });
  if (response.status === 404) throw new BridgeResponseError("文件或 Session 不存在，请检查路径和 Bridge 服务版本。", 404);
  if (!response.ok) throw new BridgeResponseError(await responseError(response), response.status);
  const file = await readBridgeJson<PreviewFile>(response);
  checkScope();
  if (!file.downloadUrl?.startsWith(endpoint + "/") || (imageOnly && file.type !== "image")) throw new Error("无效的文件预览响应。");
  if (file.type === "image" || (file.type === "pdf" && isMobileApp())) {
    const media = await fetch(file.downloadUrl, { signal });
    if (!media.ok) throw new BridgeResponseError(await responseError(media), media.status);
    const blob = await media.blob();
    checkScope();
    file.blob = blob.slice(0, blob.size, file.mimeType);
  }
  return file;
}
