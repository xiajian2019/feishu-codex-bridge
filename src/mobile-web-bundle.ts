import { createHash, verify, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const webAppId = "dev.feishu.codex.bridge";
export const webNativeApi = 1;
export const maxWebBytes = 64 * 1024 * 1024;
export const maxManifestBytes = 256 * 1024;
export const revisionPattern = /^[0-9a-f]{64}$/;

export interface WebManifest {
  schema: 1;
  appId: string;
  build: number;
  nativeApi: number;
  minIosBuild: number;
  minAndroidBuild: number;
  minBridgeProtocol: number;
  features: string[];
  notes: string;
  files: Array<{ path: string; size: number; sha256: string }>;
}
export interface SignedWebManifest { manifest: string; signature: string }
export const digest = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

export function validWebAsset(path: string): boolean {
  return path === "index.html" || (path.length <= 240 && /^(assets|open-source-licenses)\/[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(path));
}

export function verifyWebRelease(envelope: SignedWebManifest, payload: Buffer, key: KeyObject): WebManifest {
  const bytes = Buffer.from(envelope.manifest, "base64");
  if (!bytes.length || bytes.length > maxManifestBytes || !verify("sha256", bytes, key, Buffer.from(envelope.signature, "base64"))) {
    throw new Error("资源清单签名无效。");
  }
  const m: WebManifest = JSON.parse(bytes.toString("utf8"));
  if (m.schema !== 1 || m.appId !== webAppId || ![m.nativeApi, m.minIosBuild, m.minAndroidBuild, m.minBridgeProtocol, m.build].every(n => Number.isSafeInteger(n) && n >= 1)
    || typeof m.notes !== "string" || m.notes.length > 2048 || !Array.isArray(m.features) || m.features.length > 100
    || !m.features.every(f => typeof f === "string" && /^[a-z0-9-]{1,80}$/.test(f))
    || !Array.isArray(m.files) || m.files.length > 2048 || payload.length > maxWebBytes) throw new Error("资源清单格式无效。");
  let offset = 0;
  const paths = new Set<string>();
  for (const file of m.files) {
    if (!validWebAsset(file.path) || paths.has(file.path.toLowerCase()) || !Number.isSafeInteger(file.size) || file.size < 0
      || offset + file.size > payload.length || digest(payload.subarray(offset, offset + file.size)) !== file.sha256) {
      throw new Error("资源文件路径、长度或摘要无效。");
    }
    paths.add(file.path.toLowerCase());
    offset += file.size;
  }
  if (!paths.has("index.html") || offset !== payload.length) throw new Error("资源包不完整。");
  return m;
}

// A pointer is published only after the entire immutable revision is on disk.
export async function latestWebRelease(root: string): Promise<SignedWebManifest | null> {
  let revision: string;
  try { revision = (await readFile(join(root, "current"), "utf8")).trim(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!revisionPattern.test(revision)) throw new Error("页面发布记录无效。");
  const envelope = JSON.parse(await readFile(join(root, revision, "release.json"), "utf8")) as SignedWebManifest;
  if (digest(Buffer.from(envelope.manifest, "base64")) !== revision) throw new Error("页面发布摘要不匹配。");
  return envelope;
}
