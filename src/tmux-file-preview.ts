import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const TEXT_LIMIT = 2 * 1024 * 1024;
const HOST_PATH = /^\/(?:Users|home|private|etc|var|opt|Volumes|System|Library|usr|dev|proc|sys|root)(?:\/|$)/i;
const imageTypes = new Map([
  [".png", "image/png"], [".apng", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".webp", "image/webp"], [".gif", "image/gif"], [".bmp", "image/bmp"], [".avif", "image/avif"],
]);

export class FilePreviewError extends Error {
  constructor(public readonly statusCode: number, message: string) { super(message); }
}

export function isPathInside(rootPath: string, candidatePath: string): boolean {
  const path = relative(rootPath, candidatePath);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

// Only this reader accepts an absolute path. It never returns a directory to the
// file browser or changes the root used by listing, uploads and normal downloads.
export async function openPreviewFile(root: string, input: string) {
  if (!input.trim() || /[\u0000-\u001f\u007f\\]/.test(input) || input.endsWith("/")
    || input.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(input) || input.split("/").includes("..")) {
    throw new FilePreviewError(400, "请输入单个文件路径，不能包含上级目录或协议。");
  }
  let path = resolve(root, input);
  // /tmp is an alias for /private/tmp on macOS. Do not infer a root from TMPDIR.
  if (process.platform === "darwin" && isPathInside("/tmp", path)) {
    path = resolve("/private/tmp", relative("/tmp", path));
  }
  const tempRoot = process.platform === "darwin" ? "/private/tmp" : "/tmp";
  // Treat a leading slash in e.g. /web/src/app.ts as Session-relative only.
  // Explicit host paths and existing absolute scopes retain their meaning.
  if (isAbsolute(input) && !isPathInside(root, path) && !isPathInside(tempRoot, path) && !HOST_PATH.test(path)) {
    path = resolve(root, path.slice(1));
  }
  const inSession = isPathInside(root, path);
  const outside = new FilePreviewError(403, "仅允许预览当前 Session 或临时目录中的普通文件。");
  if (!inSession) {
    if (!isAbsolute(input) || !isPathInside(tempRoot, path)) throw outside;
    // The shared temp directory must never be used to follow an alias, even
    // one that currently points back into the same tree.
    let current = tempRoot;
    for (const part of relative(tempRoot, path).split(sep)) {
      if (/^(?:\.ssh|\.codex|\.gnupg|\.aws|\.env(?:\..*)?|id_rsa|id_ed25519)$/i.test(part)) throw outside;
      current = join(current, part);
      if ((await lstat(current)).isSymbolicLink()) throw outside;
    }
  }
  const resolved = await realpath(path);
  if (!isPathInside(inSession ? root : tempRoot, resolved)) throw outside;
  const before = await lstat(resolved);
  if (!before.isFile()) throw new FilePreviewError(400, "请选择普通文件，不能预览目录或设备。");
  if (!inSession && (before.uid !== process.getuid?.() || before.nlink !== 1)) throw outside;
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // Bind all reads to the verified descriptor, including the later stream.
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino
      || (!inSession && (info.uid !== process.getuid?.() || info.nlink !== 1))
      || await realpath(path) !== resolved) throw outside;
    return {
      handle, path, name: basename(path), size: info.size, modifiedAt: info.mtimeMs,
      relativePath: inSession ? relative(root, path) : null,
      version: [info.dev, info.ino, info.ctimeMs, info.size].join(":"),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function describePreview(file: Awaited<ReturnType<typeof openPreviewFile>>, imageOnly: boolean) {
  const ext = extname(file.name).toLowerCase();
  const image = imageTypes.get(ext);
  if (image) return { type: "image", mimeType: image };
  if (imageOnly) throw new FilePreviewError(415, "Markdown 图片须为支持的图片格式。");
  if (ext === ".pdf") {
    const header = Buffer.alloc(5);
    await file.handle.read(header, 0, header.length, 0);
    if (header.toString("latin1") === "%PDF-") return { type: "pdf", mimeType: "application/pdf" };
  }
  const binary = { type: "binary", mimeType: "application/octet-stream" };
  if (file.size > TEXT_LIMIT) return { ...binary, tooLarge: true };
  // A log may grow while open. Bound the actual read to the observed size.
  const data = Buffer.alloc(file.size);
  let offset = 0;
  while (offset < data.length) {
    const { bytesRead } = await file.handle.read(data, offset, data.length - offset, offset);
    if (!bytesRead) throw new FilePreviewError(409, "文件已变化，请刷新预览。");
    offset += bytesRead;
  }
  if (data.includes(0)) return binary;
  let content: string;
  try { content = new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { return binary; }
  if (ext === ".md" || ext === ".markdown") return { type: "markdown", mimeType: "text/markdown", content };
  return { type: "text", mimeType: ext === ".json" ? "application/json" : "text/plain", content };
}
