import { Capacitor, registerPlugin } from "@capacitor/core";
import { getBridgeCapabilities, type BridgeCapabilities } from "./client-capabilities.js";
import { getMobileConnection } from "./mobile-runtime.js";

export interface WebBundleStatus {
  enabled: boolean;
  builtin: number;
  current: number;
  pending: number;
  rejected: number;
  rollbackTarget: number;
  rollbackPending: boolean;
  restoredFrom: number;
  minBridgeProtocol?: number;
  features?: string[];
}
interface Envelope { manifest: string; signature: string }
interface ReleaseInfo { build: number; revision: string; size: number; notes: string; available: boolean; minBridgeProtocol: number; features: string[] }
export interface Candidate extends ReleaseInfo { envelope: Envelope; server: string }
interface WebUpdatePlugin {
  status(): Promise<WebBundleStatus>;
  inspect(e: Envelope): Promise<ReleaseInfo>;
  begin(e: Envelope): Promise<{ id: string }>;
  append(chunk: { id: string; bytes: string }): Promise<void>;
  finish(session: { id: string }): Promise<WebBundleStatus>;
  abort(session: { id: string }): Promise<void>;
  ready(value: { build: number }): Promise<void>;
  apply(): Promise<void>;
  requestRollback(): Promise<WebBundleStatus>;
}
export const webUpdate = registerPlugin<WebUpdatePlugin>("BridgeWebUpdate");
export const webUpdateSupported = (): boolean => Capacitor.isPluginAvailable("BridgeWebUpdate");

export async function markWebReady(): Promise<void> {
  if (webUpdateSupported()) await webUpdate.ready({ build: Number(import.meta.env.VITE_BRIDGE_WEB_BUILD) });
}
export function compatibilityIssue(required: { minBridgeProtocol?: number; features?: string[] }, caps: BridgeCapabilities | null): string | null {
  if ((required.minBridgeProtocol ?? 0) > (caps?.protocolVersion ?? 0) ||
      required.features?.some(feature => !(caps?.features as string[] | undefined)?.includes(feature))) {
    return "此页面需要更新版本的 Bridge 后端。";
  }
  return null;
}

export async function checkWebRelease(signal: AbortSignal): Promise<Candidate | null> {
  const connection = getMobileConnection();
  if (!connection?.token || !getBridgeCapabilities()?.features.includes("mobile-web-updates")) throw new Error("当前 Bridge 尚未提供页面更新。");
  const response = await fetch("/api/mobile/web-updates/latest", { cache: "no-store", signal });
  if (!response.ok) throw new Error("页面更新检查失败（" + response.status + "）。");
  const { release } = await response.json() as { release: Envelope | null };
  if (release === null) return null;
  const info = await webUpdate.inspect(release);
  signal.throwIfAborted();
  if (!info.available) return null;
  const issue = compatibilityIssue(info, getBridgeCapabilities());
  if (issue) throw new Error(issue);
  return { ...info, envelope: release, server: connection.server };
}

function encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

// Only the selected, paired origin supplies bytes. The native store rechecks the
// signature and every file digest before committing the candidate for next launch.
export async function stageWebRelease(candidate: Candidate, signal: AbortSignal, progress: (percent: number) => void): Promise<WebBundleStatus> {
  const selected = getMobileConnection();
  const guard = (): void => {
    signal.throwIfAborted();
    if (!selected?.token || selected !== getMobileConnection() || selected.server !== candidate.server) throw new Error("Bridge 环境已变更，请重新检查更新。");
  };
  guard();
  const session = await webUpdate.begin(candidate.envelope);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    guard();
    const response = await fetch("/api/mobile/web-updates/" + candidate.revision, { cache: "no-store", signal });
    if (!response.ok || !response.body) throw new Error("页面包下载失败（" + response.status + "）。");
    reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > candidate.size) throw new Error("页面包长度与清单不符。");
      for (let i = 0; i < value.length; i += 256 * 1024) {
        guard();
        await webUpdate.append({ id: session.id, bytes: encode(value.subarray(i, i + 256 * 1024)) });
      }
      progress(Math.floor(100 * received / Math.max(candidate.size, 1)));
    }
    guard();
    if (received !== candidate.size) throw new Error("页面包下载不完整。");
    return await webUpdate.finish(session);
  } catch (error) {
    await reader?.cancel().catch(() => {});
    await webUpdate.abort(session).catch(() => {});
    throw error;
  }
}
