// Loaded only by the separate mobile build. Native libraries never enter the Web build.
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { FileTransfer } from "@capacitor/file-transfer";
import { Share } from "@capacitor/share";
import { Clipboard } from "@capacitor/clipboard";
import { CapacitorBarcodeScanner } from "@capacitor/barcode-scanner";
import { LocalNotifications } from "@capacitor/local-notifications";
import { queueMobileAppIntentRoute, queueMobileOpen, reportMobileOpenError, restoreMobileOpens, type MobileShare } from "./mobile-handoff.js";
import { MOBILE_BACK_EVENT, MOBILE_RESUME_EVENT, MOBILE_SHAKE_EVENT } from "./mobile-runtime.js";
import { createShakeDetector } from "./mobile-shake.js";
import type { MobileApkUpdate, ApkUpdatePhase } from "./mobile-apk-update.js";
import type { IosVpnProvider } from "./bridge-global-config.js";
import { setAppForeground } from "./foreground-polling.js";
import { MOBILE_SHAKE_PREFERENCE_EVENT, readMobileShakeEnabled, writeMobileShakeEnabled } from "./app-settings.js";
import {
  failMobileDownload, hasAndroidMobileDownloads, refreshAndroidMobileDownloads, startMobileDownload,
  trackAndroidMobileDownload, updateMobileDownload, subscribeMobileDownloads, getMobileDownloads, cancelAndroidMobileDownload, dismissMobileDownload, type NativeDownloadStatus,
} from "./mobile-download-manager.js";
import {
  classifyMobileVpnPlatform, mobileVpnUnavailableMessage, normalizeMobileVpnProfileSelection,
  type MobileVpnCapability, type MobileVpnProfileSelection,
} from "./mobile-vpn-contract.js";
import type {
  NearbyConnection, NearbyDiagnostic, NearbyError, NearbyFileOffer, NearbyFileProgress, NearbyFileSelection, NearbyListenerHandle,
  NearbyNetworkInfo, NearbyPeer, NearbyReceivedFile, NearbyServerInfo,
} from "./nearby-transfer-contract.js";

import type { IosVoiceEvent, IosVoiceListener, IosVoiceStatus } from "./ios-voice-contract.js";
import { createIosVoicePrivateChannel } from "./ios-voice-private-channel.js";

interface BridgeVoicePlugin {
  status(): Promise<IosVoiceStatus>;
  start(options: { id: string }): Promise<{ branch: string }>;
  stop(options: { id: string }): Promise<void>;
  cancel(options: { id: string }): Promise<void>;
  polish(options: { id: string }): Promise<void>;
  translate(options: { id: string }): Promise<void>;
}
const Voice = registerPlugin<BridgeVoicePlugin>("BridgeVoice");
const voicePrivateChannel = createIosVoicePrivateChannel(window);
export function iosVoiceAvailable(): boolean { return Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("BridgeVoice"); }
export function iosVoiceStatus(): Promise<IosVoiceStatus> { return Voice.status(); }
export function iosVoiceStart(id: string, terms: string[]): Promise<{ branch: string }> { return voicePrivateChannel.start(id, terms, (options) => Voice.start(options)); }
export function iosVoiceStop(id: string): Promise<void> { return Voice.stop({ id }); }
export function iosVoiceCancel(id: string): Promise<void> { return Voice.cancel({ id }); }
export function iosVoicePolish(text: string): Promise<{ text: string }> { return voicePrivateChannel.enhance(crypto.randomUUID(), text, (options) => Voice.polish(options)); }
export function iosVoiceTranslate(text: string): Promise<{ text: string }> { return voicePrivateChannel.enhance(crypto.randomUUID(), text, (options) => Voice.translate(options)); }
export async function iosVoiceListen(handler: (event: IosVoiceEvent) => void): Promise<IosVoiceListener> { return voicePrivateChannel.listen(handler); }

interface TransferProgress {
  type: "download" | "upload";
  url: string;
  bytes: number;
  contentLength: number;
  lengthComputable: boolean;
}
interface CredentialPlugin {
  get(options: { server: string }): Promise<{ token: string | null }>;
  set(options: { server: string; token: string }): Promise<void>;
  remove(options: { server: string }): Promise<void>;
}
interface BridgeAutoVpnPlugin {
  configure(options: { bypassWifiSsids: string[]; provider?: IosVpnProvider }): Promise<{ accepted: boolean }>;
  requestRecovery(options: { host: string; port: number; bypassWifiSsids?: string[] }): Promise<{ accepted: boolean }>;
  checkAndConnect(options: { bypassWifiSsids: string[] }): Promise<{ message: string }>;
  getCurrentWifi(): Promise<{ ssid?: string | null }>;
  /** Native keeps the selected profile URL and contents outside the WebView. */
  pickProfile?: () => Promise<MobileVpnProfileSelection | null>;
  importProfile?: (options: { selectionId: string }) => Promise<{ accepted: boolean; profileName?: string }>;
}
interface BridgeOpenVPNConnectPlugin {
  status(): Promise<{ installed: boolean; scheme?: string | null }>;
  open(): Promise<{ installed: boolean; launched: boolean; scheme?: string | null }>;
  startRecoveryMonitor(options: { server: string; bypassWifiSsids?: string[] }): Promise<{ accepted: boolean }>;
  stopRecoveryMonitor(): Promise<{ accepted: boolean }>;
}
interface BridgeAppOnlyVpnPlugin {
  getStatus(): Promise<Record<string, unknown>>;
  pickProfile(): Promise<{ selectionId: string; fileName?: string }>;
  importProfile(options: { selectionId: string }): Promise<Record<string, unknown>>;
  connect(): Promise<Record<string, unknown>>;
  disconnect(): Promise<Record<string, unknown>>;
  probeHttp(options: { address: string; port: number; path: string }): Promise<{
    ok: boolean;
    bytes?: number;
    bodyUtf8?: string;
  }>;
  openTmuxWebView(options: { address: string; port: number; path: string; credentialServer: string }): Promise<{
    opened: boolean;
    target?: string;
  }>;
  clearProfile(): Promise<{ accepted: boolean }>;
}
type ApkVerification = Pick<MobileApkUpdate, "sha256" | "size" | "packageName" | "versionCode" | "versionName"> & { uri: string };
interface UpdaterPlugin {
  verifyApk(options: ApkVerification): Promise<void>;
  saveApk(options: ApkVerification): Promise<{ fileName: string }>;
  install(options: ApkVerification): Promise<void>;
  getDownloads(options: { ids: number[] }): Promise<{ downloads: NativeDownloadStatus[] }>;
  openDownloads(): Promise<void>;
  cancelDownload(options: { id: number }): Promise<{ cancelled: boolean }>;
  openDownloadedFile(options: { id: number }): Promise<void>;
  download(options: { url: string; serverOrigin: string; token: string; fileName: string; mimeType?: string; userAgent: string }): Promise<{ id: number; fileName: string }>;
  save(options: { data: string; fileName: string; mimeType?: string }): Promise<{ fileName: string; size: number }>;
  saveFile(options: { uri: string; fileName: string; mimeType?: string }): Promise<{ fileName: string; size: number }>;
  copyImage(options: { uri: string }): Promise<void>;
}
const Credentials = registerPlugin<CredentialPlugin>("BridgeCredentials");
const Updater = registerPlugin<UpdaterPlugin>("BridgeUpdater");
const IOSOta = registerPlugin<{ open(options: { url: string }): Promise<void> }>("BridgeIOSOta");
const ShareInbox = registerPlugin<{
  listShares(): Promise<{ shares: MobileShare[] }>;
  getFile(options: { shareId: string; fileId: string }): Promise<{ uri: string }>;
  addListener(event: "shareReceived", handler: (event: { id?: string; error?: string; state?: string }) => void): Promise<PluginListenerHandle>;
}>("BridgeShareInbox");
const AppIntent = registerPlugin<{
  getPendingRoute(): Promise<{ route?: string | null }>;
  addListener(event: "routeRequested", handler: () => void): Promise<PluginListenerHandle>;
}>("BridgeAppIntent");
const OpenVPNConnect = registerPlugin<BridgeOpenVPNConnectPlugin>("BridgeOpenVPNConnect");
const AppOnlyVpn = registerPlugin<BridgeAppOnlyVpnPlugin>("BridgeAppOnlyVpn");
const CrashDiagnostics = registerPlugin<{
  getStatus(): Promise<import("./mobile-crash-diagnostics.js").MobileCrashReportStatus>;
  readReport(options: { id: string }): Promise<{ text: string }>;
  captureSnapshot(): Promise<{ id: string }>;
  shareReport(options: { id: string }): Promise<{ opened: boolean }>;
}>("BridgeCrashDiagnostics");
const Motion = registerPlugin<{
  setEnabled(options: { enabled: boolean }): Promise<{ available: boolean }>;
  addListener(event: "motion", handler: (sample: { x: number; y: number; z: number; timestampMs: number }) => void): Promise<PluginListenerHandle>;
}>("BridgeMotion");
interface BridgeRemoteDesktopPlugin {
  open(options: { url: string; title: string }): Promise<void>;
  close(): Promise<void>;
  addListener(event: "workspaceClosed", handler: () => void): Promise<PluginListenerHandle>;
  addListener(event: "reconnectRequested", handler: (event: { reason?: string }) => void): Promise<PluginListenerHandle>;
}
const RemoteDesktop = registerPlugin<BridgeRemoteDesktopPlugin>("BridgeRemoteDesktop");
const AutoVpn = registerPlugin<BridgeAutoVpnPlugin>("BridgeAutoVpn");
interface BridgeNearbyTransferPlugin {
  startServer(options: { displayName: string; port?: number }): Promise<NearbyServerInfo>;
  stopServer(): Promise<void>;
  startDiscovery(): Promise<void>;
  stopDiscovery(): Promise<void>;
  getNetworkInfo(): Promise<NearbyNetworkInfo>;
  connect(options: { peerId?: string; host?: string; port?: number; token?: string; deviceId?: string; name?: string; source?: "mdns" | "hotspot" | "qr" }): Promise<{ connectionId: string }>;
  disconnect(options: { connectionId: string }): Promise<void>;
  pickFile(): Promise<NearbyFileSelection>;
  acceptConnection(options: { connectionId: string }): Promise<void>;
  rejectConnection(options: { connectionId: string }): Promise<void>;
  beginFile(options: { connectionId: string; transferId: string; selectionId: string }): Promise<void>;
  sendFile(options: { connectionId: string; transferId: string; selectionId: string }): Promise<void>;
  sendChunk(options: { connectionId: string; transferId: string; dataBase64: string; final: boolean }): Promise<void>;
  acceptFile(options: { connectionId: string; transferId: string }): Promise<void>;
  rejectFile(options: { connectionId: string; transferId: string }): Promise<void>;
  listReceived(): Promise<{ files: NearbyReceivedFile[] }>;
  openReceived(options: { id: string }): Promise<void>;
  deleteReceived(options: { id: string }): Promise<void>;
  addListener(event: "peerFound", handler: (event: { peer: NearbyPeer }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "peerLost", handler: (event: { peer: NearbyPeer }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "connectionState", handler: (event: { connection: NearbyConnection }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "peerReady", handler: (event: { connectionId: string }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "networkChanged", handler: () => void): Promise<NearbyListenerHandle>;
  addListener(event: "fileOffer", handler: (event: { offer: NearbyFileOffer }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "fileAccepted", handler: (event: { connectionId: string; transferId: string }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "fileCompleted", handler: (event: { connectionId: string; transferId: string }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "fileProgress", handler: (event: { progress: NearbyFileProgress }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "fileReceived", handler: (event: { file: NearbyReceivedFile; connectionId: string; transferId: string }) => void): Promise<NearbyListenerHandle>;
  addListener(event: "diagnostic", handler: (event: NearbyDiagnostic) => void): Promise<NearbyListenerHandle>;
  addListener(event: "error", handler: (event: NearbyError) => void): Promise<NearbyListenerHandle>;
}
const NearbyTransfer = registerPlugin<BridgeNearbyTransferPlugin>("BridgeNearbyTransfer");
// Browser preview uses memory only; tokens are never persisted in browser storage.
const previewCredentials = new Map<string, string>();
let lifecycle: Promise<void> | null = null;
let shakeCleanup: (() => void) | null = null;
let nativeMotionAvailable = false;

export function appOnlyVpnPocAvailable(): boolean {
  return Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("BridgeAppOnlyVpn");
}

export async function getAppOnlyVpnPocStatus(): Promise<Record<string, unknown>> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.getStatus();
}

export async function pickAppOnlyVpnProfile(): Promise<{ selectionId: string; fileName?: string }> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.pickProfile();
}

export async function importAppOnlyVpnProfile(selectionId: string): Promise<Record<string, unknown>> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.importProfile({ selectionId });
}

export async function connectAppOnlyVpn(): Promise<Record<string, unknown>> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.connect();
}

export async function disconnectAppOnlyVpn(): Promise<Record<string, unknown>> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.disconnect();
}

export async function probeAppOnlyVpnHttp(options: { address: string; port: number; path: string }): Promise<{
  ok: boolean;
  bytes?: number;
  bodyUtf8?: string;
}> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.probeHttp(options);
}

export async function openAppOnlyTmuxWebView(options: { address: string; port: number; path: string; credentialServer: string }): Promise<{
  opened: boolean;
  target?: string;
}> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  return AppOnlyVpn.openTmuxWebView(options);
}

export async function clearAppOnlyVpnProfile(): Promise<void> {
  if (!appOnlyVpnPocAvailable()) throw new Error("当前构建未启用 App-only VPN 实验插件。");
  await AppOnlyVpn.clearProfile();
}

export async function getCredential(server: string): Promise<string | null> {
  return Capacitor.isNativePlatform() ? (await Credentials.get({ server })).token : previewCredentials.get(server) ?? null;
}
export async function setCredential(server: string, token: string): Promise<void> {
  if (Capacitor.isNativePlatform()) await Credentials.set({ server, token });
  else previewCredentials.set(server, token);
}
export async function removeCredential(server: string): Promise<void> {
  if (Capacitor.isNativePlatform()) await Credentials.remove({ server });
  else previewCredentials.delete(server);
}

export function isAndroidPlatform(): boolean {
  return Capacitor.getPlatform() === "android";
}

export function nearbyTransferAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("BridgeNearbyTransfer");
}

export async function nearbyPickFile(): Promise<NearbyFileSelection> {
  if (!nearbyTransferAvailable()) throw new Error("附近传文件仅支持手机 App。");
  return NearbyTransfer.pickFile();
}

export async function nearbyStartServer(displayName: string, port?: number): Promise<NearbyServerInfo> {
  if (!nearbyTransferAvailable()) throw new Error("附近传文件仅支持手机 App。");
  return NearbyTransfer.startServer({ displayName, ...(port ? { port } : {}) });
}

export async function nearbyStopServer(): Promise<void> {
  if (nearbyTransferAvailable()) await NearbyTransfer.stopServer();
}

export async function nearbyStartDiscovery(): Promise<void> {
  if (!nearbyTransferAvailable()) throw new Error("附近传文件仅支持手机 App。");
  await NearbyTransfer.startDiscovery();
}

export async function nearbyStopDiscovery(): Promise<void> {
  if (nearbyTransferAvailable()) await NearbyTransfer.stopDiscovery();
}

export async function nearbyGetNetworkInfo(): Promise<NearbyNetworkInfo> {
  if (!nearbyTransferAvailable()) throw new Error("附近传文件仅支持手机 App。");
  return NearbyTransfer.getNetworkInfo();
}

export async function nearbyConnect(options: Parameters<BridgeNearbyTransferPlugin["connect"]>[0]): Promise<{ connectionId: string }> {
  if (!nearbyTransferAvailable()) throw new Error("附近传文件仅支持手机 App。");
  return NearbyTransfer.connect(options);
}

export async function nearbyDisconnect(connectionId: string): Promise<void> {
  await NearbyTransfer.disconnect({ connectionId });
}

export async function nearbyAcceptConnection(connectionId: string): Promise<void> {
  await NearbyTransfer.acceptConnection({ connectionId });
}

export async function nearbyRejectConnection(connectionId: string): Promise<void> {
  await NearbyTransfer.rejectConnection({ connectionId });
}

export async function nearbyBeginFile(options: Parameters<BridgeNearbyTransferPlugin["beginFile"]>[0]): Promise<void> {
  await NearbyTransfer.beginFile(options);
}

export async function nearbySendFile(options: Parameters<BridgeNearbyTransferPlugin["sendFile"]>[0]): Promise<void> {
  await NearbyTransfer.sendFile(options);
}

export async function nearbySendChunk(options: Parameters<BridgeNearbyTransferPlugin["sendChunk"]>[0]): Promise<void> {
  await NearbyTransfer.sendChunk(options);
}

export async function nearbyAcceptFile(connectionId: string, transferId: string): Promise<void> {
  await NearbyTransfer.acceptFile({ connectionId, transferId });
}

export async function nearbyRejectFile(connectionId: string, transferId: string): Promise<void> {
  await NearbyTransfer.rejectFile({ connectionId, transferId });
}

export async function nearbyListReceived(): Promise<NearbyReceivedFile[]> {
  return (await NearbyTransfer.listReceived()).files;
}

export async function openNearbyReceived(file: import("./nearby-transfer-contract.js").NearbyReceivedFile): Promise<void> {
  if (!nearbyTransferAvailable()) throw new Error("接收文件查看仅支持手机 App。");
  await NearbyTransfer.openReceived({ id: file.id });
}

export async function nearbyDeleteReceived(id: string): Promise<void> {
  await NearbyTransfer.deleteReceived({ id });
}

export function nearbyAddListener(event: "peerFound", handler: (event: { peer: NearbyPeer }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "peerLost", handler: (event: { peer: NearbyPeer }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "connectionState", handler: (event: { connection: NearbyConnection }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "peerReady", handler: (event: { connectionId: string }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "networkChanged", handler: () => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "fileOffer", handler: (event: { offer: NearbyFileOffer }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "fileAccepted", handler: (event: { connectionId: string; transferId: string }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "fileCompleted", handler: (event: { connectionId: string; transferId: string }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "fileProgress", handler: (event: { progress: NearbyFileProgress }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "fileReceived", handler: (event: { file: NearbyReceivedFile; connectionId: string; transferId: string }) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "diagnostic", handler: (event: NearbyDiagnostic) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: "error", handler: (event: NearbyError) => void): Promise<NearbyListenerHandle>;
export function nearbyAddListener(event: string, handler: (event: never) => void): Promise<NearbyListenerHandle> {
  return NearbyTransfer.addListener(event as never, handler as never);
}

export function getMobileVpnCapability(): MobileVpnCapability {
  return classifyMobileVpnPlatform(
    Capacitor.getPlatform(),
    Capacitor.isPluginAvailable("BridgeAutoVpn"),
    Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("BridgeOpenVPNConnect"),
  );
}

/** Opens the App Store OpenVPN client; iOS does not expose a public API to select or connect a profile. */
export async function openExternalOpenVPNConnect(): Promise<boolean> {
  if (Capacitor.getPlatform() !== "ios" || !Capacitor.isPluginAvailable("BridgeOpenVPNConnect")) return false;
  try {
    return (await OpenVPNConnect.open()).launched === true;
  } catch {
    return false;
  }
}

/** Arm the native foreground-only Bridge reachability monitor. */
export async function startOpenVPNConnectRecoveryMonitor(server: string, bypassWifiSsids: string[] = []): Promise<boolean> {
  if (Capacitor.getPlatform() !== "ios" || !Capacitor.isPluginAvailable("BridgeOpenVPNConnect")) return false;
  try {
    return (await OpenVPNConnect.startRecoveryMonitor({ server, bypassWifiSsids })).accepted === true;
  } catch {
    return false;
  }
}

/** Disarm the native Bridge reachability monitor when the Bridge page closes. */
export async function stopOpenVPNConnectRecoveryMonitor(): Promise<boolean> {
  if (Capacitor.getPlatform() !== "ios" || !Capacitor.isPluginAvailable("BridgeOpenVPNConnect")) return false;
  try {
    return (await OpenVPNConnect.stopRecoveryMonitor()).accepted === true;
  } catch {
    return false;
  }
}

/** Sync the Wi-Fi exceptions even when no Bridge connection is paired. */
export async function configureMobileAutoVpn(bypassWifiSsids: string[], provider: IosVpnProvider = "external"): Promise<boolean> {
  const capability = getMobileVpnCapability();
  if (capability.platform !== "android" && capability.platform !== "ios") return true;
  if (capability.platform === "ios" && provider === "tunnelkit") await stopOpenVPNConnectRecoveryMonitor();
  if (!capability.enabled) return capability.platform === "ios" && provider === "external" && capability.externalOpenVPNConnect;
  try {
    const options = capability.platform === "ios" ? { bypassWifiSsids, provider } : { bypassWifiSsids };
    return (await AutoVpn.configure(options)).accepted === true;
  } catch {
    return false;
  }
}

export async function requestMobileVpnRecovery(target: { host: string; port: number; bypassWifiSsids?: string[] }): Promise<boolean> {
  if (!getMobileVpnCapability().enabled) return false;
  try {
    const result = await AutoVpn.requestRecovery(target);
    return result.accepted === true;
  } catch {
    // VPN installation, authorization and profile errors stay local to the native UI.
    return false;
  }
}

export async function checkAndConnectMobileVpn(bypassWifiSsids: string[], provider: IosVpnProvider = "external"): Promise<string> {
  const capability = getMobileVpnCapability();
  if (capability.platform === "ios" && provider === "external") {
    if (capability.externalOpenVPNConnect) {
      if (await openExternalOpenVPNConnect()) {
        return "已打开 OpenVPN Connect；请在其中选择已导入的配置并连接。";
      }
      throw new Error("未安装 OpenVPN Connect，请先从 App Store 安装。");
    }
    throw new Error("当前 iOS App 无法打开 OpenVPN Connect，请更新 App 后重试。");
  }
  if (!capability.enabled) throw new Error(mobileVpnUnavailableMessage(capability.platform, "connect"));
  const result = await AutoVpn.checkAndConnect({ bypassWifiSsids });
  return result.message || "VPN 检查已完成。";
}

export async function readCurrentWifiSsid(): Promise<string | null> {
  const capability = getMobileVpnCapability();
  if (!capability.enabled) {
    throw new Error(mobileVpnUnavailableMessage(capability.platform, "wifi"));
  }
  try {
    const result = await AutoVpn.getCurrentWifi();
    const ssid = result.ssid?.trim();
    return ssid || null;
  } catch {
    if (capability.platform === "android") {
      throw new Error("无法读取当前 Wi‑Fi 名称，请确认已连接 Wi‑Fi、开启系统位置服务，并允许应用使用精确位置。");
    }
    throw new Error(mobileVpnUnavailableMessage(capability.platform, "wifi"));
  }
}

/** Import an OpenVPN profile without exposing its contents to the WebView. */
export async function importMobileVpnProfile(): Promise<string> {
  const capability = getMobileVpnCapability();
  if (!capability.profileImport || capability.platform !== "ios") {
    throw new Error(mobileVpnUnavailableMessage(capability.platform, "import"));
  }
  if (typeof AutoVpn.pickProfile !== "function" || typeof AutoVpn.importProfile !== "function") {
    throw new Error(mobileVpnUnavailableMessage("ios", "import"));
  }
  const picked = await AutoVpn.pickProfile();
  if (!picked) throw new Error("未选择 .ovpn 配置，VPN 设置未改变。");
  const selection = normalizeMobileVpnProfileSelection(picked);
  const result = await AutoVpn.importProfile({ selectionId: selection.selectionId });
  if (result?.accepted !== true) throw new Error("VPN 配置未导入，当前配置未改变。");
  return "OpenVPN 配置已导入；配置内容和密钥不会显示在 Bridge 页面。";
}

export function isMobileCrashDiagnosticsAvailable(): boolean {
  return Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("BridgeCrashDiagnostics");
}
export async function getMobileCrashReportStatus(): Promise<import("./mobile-crash-diagnostics.js").MobileCrashReportStatus> {
  return CrashDiagnostics.getStatus();
}
export async function readMobileCrashReport(id: string): Promise<string> { return (await CrashDiagnostics.readReport({ id })).text; }
export async function captureMobileThreadSnapshot(): Promise<string> { return (await CrashDiagnostics.captureSnapshot()).id; }
export async function shareMobileCrashReport(id: string): Promise<void> { await CrashDiagnostics.shareReport({ id }); }

export async function nativeAppVersion(): Promise<string> {
  if (!Capacitor.isNativePlatform()) return "浏览器预览";
  const info = await App.getInfo();
  return `${info.version} (${info.build})`;
}
export async function nativeAppInfo(): Promise<{ id: string; build: string; version: string }> { return App.getInfo(); }

export function nativeRemoteDesktopAvailable(): boolean {
  return nativeRemoteDesktopPlatform() !== null;
}

export function nativeRemoteDesktopPlatform(): "ios" | "android" | null {
  const platform = Capacitor.getPlatform();
  return (platform === "ios" || platform === "android") && Capacitor.isPluginAvailable("BridgeRemoteDesktop")
    ? platform : null;
}

export async function openNativeRemoteDesktop(url: string, title = "远程桌面"): Promise<void> {
  if (!nativeRemoteDesktopAvailable()) throw new Error("当前 App 未启用原生远程桌面。");
  await RemoteDesktop.open({ url, title });
}

export async function closeNativeRemoteDesktop(): Promise<void> {
  if (nativeRemoteDesktopAvailable()) await RemoteDesktop.close();
}

export function onNativeRemoteDesktopClosed(listener: () => void): Promise<PluginListenerHandle> {
  return RemoteDesktop.addListener("workspaceClosed", listener);
}

export function onNativeRemoteDesktopReconnect(listener: (event: { reason?: string }) => void): Promise<PluginListenerHandle> {
  return RemoteDesktop.addListener("reconnectRequested", listener);
}

async function forwardPendingAppIntentRoute(): Promise<void> {
  if (!Capacitor.isPluginAvailable("BridgeAppIntent")) return;
  try {
    const result = await AppIntent.getPendingRoute();
    if (typeof result.route === "string") queueMobileAppIntentRoute(result.route);
  } catch {
    // Older installed App builds may not expose App Intents yet.
  }
}

export async function installNativeLifecycle(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  if (lifecycle) return lifecycle;
  lifecycle = (async () => {
    const handles: PluginListenerHandle[] = [];
    try {
      restoreMobileOpens();
      handles.push(await App.addListener("appStateChange", ({ isActive }) => {
        setAppForeground(isActive);
        shakeActive = isActive;
        shakeDetector.reset();
        if (isActive) window.dispatchEvent(new Event(MOBILE_RESUME_EVENT));
      }));
      handles.push(await App.addListener("appUrlOpen", ({ url }) => { if (url.startsWith("bridgecodex:")) queueMobileOpen(url); }));
      handles.push(await LocalNotifications.addListener("localNotificationActionPerformed", ({ notification }) => queueMobileOpen(notification.extra)));
      if (Capacitor.isPluginAvailable("BridgeAppIntent")) {
        handles.push(await AppIntent.addListener("routeRequested", () => { void forwardPendingAppIntentRoute(); }));
      }
      handles.push(await ShareInbox.addListener("shareReceived", (event) => {
        if (event.error) reportMobileOpenError(event.error);
        window.dispatchEvent(new CustomEvent("bridge:mobile-share", { detail: event }));
      }));
      if (Capacitor.getPlatform() === "android") handles.push(await App.addListener("backButton", ({ canGoBack }) => {
        if (!window.dispatchEvent(new Event(MOBILE_BACK_EVENT, { cancelable: true }))) return;
        if (canGoBack) window.history.back();
        else void App.minimizeApp();
      }));
    } catch (error) {
      await Promise.allSettled(handles.map((handle) => handle.remove()));
      lifecycle = null;
      throw error;
    }
    await installShakeDetector();
    if (typeof App.getLaunchUrl === "function") {
      const opened = await App.getLaunchUrl().catch(() => undefined);
      if (opened?.url?.startsWith("bridgecodex:")) {
        // getLaunchUrl repeats the original launch after a WebView reload. Store only
        // a digest in session memory, never the URL or a pairing code.
        let alreadyHandled = false;
        try {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(opened.url));
          const marker = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
          alreadyHandled = window.sessionStorage.getItem("bridge.mobile.launch-fingerprint") === marker;
          if (!alreadyHandled) window.sessionStorage.setItem("bridge.mobile.launch-fingerprint", marker);
        } catch { /* An unavailable session store cannot block explicit link opening. */ }
        if (!alreadyHandled) queueMobileOpen(opened.url);
      }
    }
    await forwardPendingAppIntentRoute();
    subscribeMobileDownloads(() => {
      if (isAndroidPlatform() && hasAndroidMobileDownloads() && !downloadPolling && downloadTimer === null) watchAndroidDownloads();
    });
    void cleanDownloadCache().catch(() => {});
  })();
  return lifecycle;
}

export async function listIncomingShares(): Promise<MobileShare[]> {
  const { shares } = await ShareInbox.listShares();
  return shares.sort((left, right) => right.createdAt - left.createdAt);
}

export async function incomingShareFiles(share: MobileShare): Promise<File[]> {
  const files: File[] = [];
  for (const file of share.files) {
    const { uri } = await ShareInbox.getFile({ shareId: share.id, fileId: file.id });
    if (!uri.startsWith("file://")) throw new Error("分享文件地址无效，请从本机收件箱重新读取。");
    const response = await fetch(Capacitor.convertFileSrc(uri));
    if (!response.ok) throw new Error("分享文件读取失败，请保留原文件并重试。");
    const blob = await response.blob();
    if (blob.size !== file.size) throw new Error("分享文件大小发生变化，请重新分享原文件。");
    files.push(new File([blob], file.name, { type: file.type, lastModified: share.createdAt }));
  }
  return files;
}

export async function nativeNotificationPermission(request = false): Promise<string> {
  return (await (request ? LocalNotifications.requestPermissions() : LocalNotifications.checkPermissions())).display;
}

export async function showNativeNotification(options: { id: number; title: string; category: string; server: string; scope: string; route: string }): Promise<boolean> {
  if (await nativeNotificationPermission() !== "granted") return false;
  const channelId = "bridge-" + options.category;
  if (isAndroidPlatform()) await LocalNotifications.createChannel({ id: channelId, name: options.category === "action" ? "待处理请求" : options.category === "failure" ? "任务失败" : "任务完成", importance: 4, visibility: 0 });
  await LocalNotifications.schedule({ notifications: [{ id: options.id, title: options.title, body: "点击打开 Bridge 查看。", channelId,
    smallIcon: "ic_stat_bridge", extra: { server: options.server, scope: options.scope, route: options.route } }] });
  return true;
}

let shakeActive = true;
const shakeDetector = createShakeDetector();

async function installShakeDetector(): Promise<void> {
  if (shakeCleanup || typeof window === "undefined") return;
  let motionEnabled = readMobileShakeEnabled();
  const sample = (acceleration: { x: number; y: number; z: number }, native: boolean, now = performance.now()): void => {
    if (!motionEnabled || !shakeActive || (!native && document.visibilityState === "hidden")) {
      shakeDetector.reset();
      return;
    }
    if (shakeDetector.sample(acceleration, now)) window.dispatchEvent(new Event(MOBILE_SHAKE_EVENT));
  };
  let nativeHandle: PluginListenerHandle | null = null;
  if (Capacitor.isPluginAvailable("BridgeMotion")) {
    try {
      nativeHandle = await Motion.addListener("motion", (reading) => sample(reading, true, reading.timestampMs));
      nativeMotionAvailable = (await Motion.setEnabled({ enabled: motionEnabled })).available;
      if (!nativeMotionAvailable) { await nativeHandle.remove(); nativeHandle = null; }
    } catch {
      await nativeHandle?.remove().catch(() => {});
      void Motion.setEnabled({ enabled: false }).catch(() => {});
      nativeHandle = null;
      nativeMotionAvailable = false;
    }
  }
  const onMotion = (event: DeviceMotionEvent): void => {
    const acceleration = [event.acceleration, event.accelerationIncludingGravity]
      .find((value) => value?.x != null && value.y != null && value.z != null);
    if (!acceleration || acceleration.x === null || acceleration.y === null || acceleration.z === null) {
      shakeDetector.reset();
      return;
    }
    sample({ x: acceleration.x, y: acceleration.y, z: acceleration.z }, false);
  };
  const resetMotion = (): void => {
    motionEnabled = readMobileShakeEnabled();
    shakeDetector.reset();
    if (nativeMotionAvailable) void Motion.setEnabled({ enabled: motionEnabled }).catch(() => {});
  };
  if (!nativeMotionAvailable && "DeviceMotionEvent" in window) window.addEventListener("devicemotion", onMotion, { passive: true });
  document.addEventListener("visibilitychange", resetMotion);
  window.addEventListener(MOBILE_SHAKE_PREFERENCE_EVENT, resetMotion);
  shakeCleanup = () => {
    window.removeEventListener("devicemotion", onMotion);
    document.removeEventListener("visibilitychange", resetMotion);
    window.removeEventListener(MOBILE_SHAKE_PREFERENCE_EVENT, resetMotion);
    if (nativeHandle) void nativeHandle.remove();
    if (nativeMotionAvailable) void Motion.setEnabled({ enabled: false }).catch(() => {});
    nativeMotionAvailable = false;
  };
}

export async function copyText(value: string): Promise<void> {
  if (Capacitor.isNativePlatform()) await Clipboard.write({ string: value });
  else await navigator.clipboard.writeText(value);
}

export async function copyImage(blob: Blob): Promise<void> {
  if (!Capacitor.isNativePlatform() || !blob.type.startsWith("image/")) throw new Error("无法复制此图片，请使用保存或分享。");
  if (!isAndroidPlatform()) {
    await Clipboard.write({ image: `data:${blob.type};base64,${await blobAsBase64(blob)}` });
    return;
  }
  const parent = "bridge-downloads/" + Date.now() + "-" + crypto.randomUUID();
  const extension = blob.type === "image/jpeg" ? "jpg" : blob.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
  try {
    const uri = await writeBlobToCache(blob, parent, "clipboard." + extension);
    await Updater.copyImage({ uri });
    // Keep the URI available to the receiving app; normal cache expiry releases it later.
  } catch (cause) {
    await Filesystem.rmdir({ path: parent, directory: Directory.Cache, recursive: true }).catch(() => {});
    throw cause;
  }
}

export async function scanPairingQr(instructions = "扫描 Mac 上的 Bridge 配对二维码"): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) throw new Error("原生扫码仅支持手机 App。");
  try {
    const result = await CapacitorBarcodeScanner.scanBarcode({ hint: 0, scanInstructions: instructions,
      scanButton: false, scanText: "扫码", cameraDirection: 1, scanOrientation: 3,
      cancelButtonAccessibilityLabel: "取消扫码", torchButtonOnAccessibilityLabel: "关闭闪光灯", torchButtonOffAccessibilityLabel: "打开闪光灯" });
    return result.ScanResult?.trim() || null;
  } catch (cause) {
    const error = cause as { code?: unknown; message?: unknown };
    if (/cancel/i.test(`${String(error.code ?? "")} ${String(error.message ?? cause)}`)) return null;
    throw cause;
  }
}

export async function setShakeEnabled(enabled: boolean): Promise<void> {
  if (nativeMotionAvailable) {
    const result = await Motion.setEnabled({ enabled });
    if (enabled && !result.available) throw new Error("此设备未提供摇一摇能力，可从系统管理手动切换环境。");
  } else if (enabled) {
    const motion = (window as typeof window & { DeviceMotionEvent?: { requestPermission?: () => Promise<string> } }).DeviceMotionEvent;
    if (!motion) throw new Error("此设备未提供摇一摇能力，可从系统管理手动切换环境。");
    if (motion.requestPermission && await motion.requestPermission() !== "granted") throw new Error("未获得运动传感器权限，可从系统管理手动切换环境。");
  }
  writeMobileShakeEnabled(enabled);
}

export async function prepareApkUpdate(update: MobileApkUpdate, token: string, install: boolean, existingUri?: string,
  onPhase?: (phase: ApkUpdatePhase, uri?: string) => void): Promise<string> {
  if (!isAndroidPlatform()) throw new Error("APK 更新仅支持 Android App。");
  const task = startMobileDownload("bridge-update.apk", install ? "installer" : "downloads");
  const parent = "bridge-downloads/" + Date.now() + "-" + crypto.randomUUID();
  const path = parent + "/bridge-update.apk";
  let verified = false;
  let uri = existingUri;
  try {
    if (!uri) {
      onPhase?.("downloading");
      await cleanDownloadCache().catch(() => {});
      await Filesystem.mkdir({ path: parent, directory: Directory.Cache, recursive: true });
      uri = (await Filesystem.getUri({ path, directory: Directory.Cache })).uri;
      await transferWithProgress(update.downloadUrl, uri, token, task);
    }
    updateMobileDownload(task, { state: "saving", message: "正在校验更新包" });
    const options: ApkVerification = { uri, sha256: update.sha256, size: update.size, packageName: update.packageName,
      versionCode: update.versionCode, versionName: update.versionName };
    await Updater.verifyApk(options);
    verified = true;
    onPhase?.("downloaded", uri);
    if (install) {
      await Updater.install(options);
      onPhase?.("installer-opened", uri);
      // The system installer now owns the flow. Keeping this row would show a
      // misleading 100% download panel after the user has installed the App.
      updateMobileDownload(task, { state: "done", message: "已校验并打开 Android 安装器；请按系统提示完成安装。" });
      dismissMobileDownload(task);
    } else {
      const saved = await Updater.saveApk(options);
      updateMobileDownload(task, { state: "done", savedName: saved.fileName, message: "更新包已校验并保存到 Downloads，可手动安装。" });
    }
    return uri;
  } catch (cause) {
    onPhase?.("error", verified ? uri : undefined);
    failMobileDownload(task, cause);
    throw cause;
  } finally {
    if (!verified && !existingUri) await Filesystem.rmdir({ path: parent, directory: Directory.Cache, recursive: true }).catch(() => {});
  }
}

export async function downloadFile(url: string, fileName: string, token: string, serverOrigin = new URL(url).origin): Promise<void> {
  if (!isAndroidPlatform()) throw new Error("系统下载仅支持 Android App。");
  const task = startMobileDownload(fileName, "downloads");
  try {
    const result = await Updater.download({ url, serverOrigin, token, fileName, mimeType: mimeTypeForFileName(fileName), userAgent: navigator.userAgent });
    if (!Number.isSafeInteger(result.id) || result.id <= 0) throw new Error("系统未返回有效的下载任务，请重试。");
    trackAndroidMobileDownload(task, result.id, result.fileName);
    watchAndroidDownloads();
  } catch (cause) {
    failMobileDownload(task, cause);
    throw cause;
  }
}

let downloadTimer: ReturnType<typeof setTimeout> | null = null;
let downloadPolling = false;
let downloadWatching = false;

function watchAndroidDownloads(): void {
  if (!downloadWatching) {
    downloadWatching = true;
    window.addEventListener(MOBILE_RESUME_EVENT, refreshSystemDownloads);
    document.addEventListener("visibilitychange", refreshSystemDownloads);
  }
  void refreshSystemDownloads();
}

async function refreshSystemDownloads(): Promise<void> {
  if (downloadTimer !== null) clearTimeout(downloadTimer);
  downloadTimer = null;
  if (downloadPolling || !hasAndroidMobileDownloads() || !shakeActive || document.visibilityState === "hidden") return;
  downloadPolling = true;
  try {
    await refreshAndroidMobileDownloads(async (ids) => {
      const downloads: NativeDownloadStatus[] = [];
      for (let offset = 0; offset < ids.length; offset += 100) {
        downloads.push(...(await Updater.getDownloads({ ids: ids.slice(offset, offset + 100) })).downloads);
      }
      return { downloads };
    });
  } finally {
    downloadPolling = false;
    if (hasAndroidMobileDownloads() && shakeActive && !document.hidden) {
      downloadTimer = setTimeout(() => { void refreshSystemDownloads(); }, 1_000);
    }
  }
}

export async function openMobileDownloads(): Promise<void> {
  if (!isAndroidPlatform()) throw new Error("系统下载目录仅支持 Android App。");
  await Updater.openDownloads();
}

export async function cancelMobileDownload(id: string): Promise<void> {
  const task = getMobileDownloads().find((item) => item.id === id);
  if (!task?.nativeId) throw new Error("此传输只能从原页面重试。");
  const result = await Updater.cancelDownload({ id: task.nativeId });
  if (result.cancelled) cancelAndroidMobileDownload(id);
  else { await refreshSystemDownloads(); throw new Error("下载已完成，请打开文件或到系统下载查看。"); }
}
export async function openDownloadedFile(id: string): Promise<void> {
  const task = getMobileDownloads().find((item) => item.id === id);
  if (!task?.nativeId || task.state !== "done") throw new Error("请在系统下载中查看此文件。");
  await Updater.openDownloadedFile({ id: task.nativeId });
}

export async function openIosOtaPage(url: string): Promise<void> {
  if (Capacitor.getPlatform() !== "ios" || !Capacitor.isPluginAvailable("BridgeIOSOta")) throw new Error("当前 iOS App 版本不支持直接打开安装页，请使用 Safari。");
  await IOSOta.open({ url });
}

export async function openExternal(url: string): Promise<void> {
  if (Capacitor.isNativePlatform()) await Browser.open({ url });
  else window.open(url, "_blank", "noopener,noreferrer");
}

// Progress events identify a URL rather than an individual transfer. Serializing
// transfers prevents two downloads of the same URL from sharing progress.
let transferQueue: Promise<void> = Promise.resolve();
async function transferWithProgress(url: string, path: string, token: string, task: string, assertCurrent?: () => void): Promise<void> {
  updateMobileDownload(task, { state: "queued", message: "等待下载" });
  const transfer = transferQueue.then(async () => {
    assertCurrent?.();
    updateMobileDownload(task, { state: "downloading", message: undefined });
    const listener = await FileTransfer.addListener("progress", (progress: TransferProgress) => {
      if (progress.type !== "download" || progress.url !== url) return;
      updateMobileDownload(task, {
        downloadedBytes: progress.bytes,
        totalBytes: progress.lengthComputable ? progress.contentLength : null,
      });
    });
    try {
      await FileTransfer.downloadFile({ url, path, headers: { Authorization: "Bearer " + token, "User-Agent": navigator.userAgent }, disableRedirects: true, progress: true });
    } finally { await listener.remove().catch(() => {}); }
    // Progress notifications can be throttled or arrive before the final write.
    // The successful native transfer and saved file size confirm the final bytes.
    const saved = await Filesystem.stat({ path }).catch(() => null);
    if (saved && Number.isFinite(saved.size) && saved.size >= 0) {
      updateMobileDownload(task, { downloadedBytes: saved.size, totalBytes: saved.size });
    }
  });
  transferQueue = transfer.catch(() => {});
  await transfer;
}

function downloadName(suppliedName: string): string {
  return suppliedName.replace(/[/\\\u0000-\u001f\u007f]/g, "_").slice(0, 160) || "bridge-file";
}

export async function shareFile(url: string, suppliedName: string, token: string | null, serverOrigin = new URL(url).origin): Promise<void> {
  const name = downloadName(suppliedName);
  if (Capacitor.isNativePlatform() && isAndroidPlatform()) {
    if (!token) throw new Error("请先配对 Bridge。");
    await downloadFile(url, name, token, serverOrigin);
    return;
  }
  const native = Capacitor.isNativePlatform();
  const task = startMobileDownload(name, native ? "share" : "browser");
  const parent = "bridge-downloads/" + Date.now() + "-" + crypto.randomUUID();
  let downloaded = false;
  try {
    if (!native) {
      updateMobileDownload(task, { state: "downloading" });
      const response = await fetch(url);
      if (!response.ok) throw new Error("文件下载失败（" + response.status + "）。");
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl; link.download = name; link.click();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
      updateMobileDownload(task, { state: "done", downloadedBytes: blob.size, totalBytes: blob.size, message: "文件已下载并交给浏览器保存。" });
      return;
    }
    if (!token) throw new Error("请先配对 Bridge。");
    await cleanDownloadCache().catch(() => {});
    await Filesystem.mkdir({ path: parent, directory: Directory.Cache, recursive: true });
    const { uri } = await Filesystem.getUri({ path: parent + "/" + name, directory: Directory.Cache });
    await transferWithProgress(url, uri, token, task);
    downloaded = true;
    updateMobileDownload(task, { state: "sharing", message: "文件已下载，请在系统面板选择保存或分享。" });
    try {
      await Share.share({ title: name, files: [uri], dialogTitle: "保存或分享文件" });
      updateMobileDownload(task, { state: "done", message: "文件已下载，已交给系统保存／分享；保存结果请在所选应用中查看。" });
    } catch (cause) {
      if (!isShareCancelled(cause)) throw cause;
      updateMobileDownload(task, { state: "done", message: "文件已下载；你已取消保存／分享，可重新点击下载。" });
    }
  } catch (cause) {
    failMobileDownload(task, cause);
    throw cause;
  } finally {
    // Keep shared files until bounded cache cleanup; recipients may read later.
    if (native && !downloaded) await Filesystem.rmdir({ path: parent, directory: Directory.Cache, recursive: true }).catch(() => {});
  }
}

/** Download directly to the private share cache, then expose its file URI to the OS. */
export async function shareBridgeFileToApps(url: string, suppliedName: string, token: string, assertCurrent: () => void = () => {}): Promise<void> {
  if (!Capacitor.isNativePlatform()) throw new Error("系统文件分享仅支持手机 App。");
  if (!token) throw new Error("请先配对 Bridge。");
  // This is a real Session file name; keep its extension even for long names.
  const name = suppliedName.replace(/[/\\\u0000-\u001f\u007f]/g, "_") || "bridge-file";
  const task = startMobileDownload(name, "share");
  const parent = "bridge-downloads/" + Date.now() + "-" + crypto.randomUUID();
  let handedToSystem = false;
  try {
    assertCurrent();
    await cleanDownloadCache().catch(() => {});
    await Filesystem.mkdir({ path: parent, directory: Directory.Cache, recursive: true });
    const { uri } = await Filesystem.getUri({ path: parent + "/" + name, directory: Directory.Cache });
    assertCurrent();
    await transferWithProgress(url, uri, token, task, assertCurrent);
    assertCurrent();
    updateMobileDownload(task, { state: "sharing", message: "请选择接收文件的 App。" });
    // The receiving app may open the URI after the chooser returns.
    handedToSystem = true;
    try {
      await Share.share({ title: name, files: [uri], dialogTitle: "转发文件到其他 App" });
      updateMobileDownload(task, { state: "done", message: "文件已交给系统分享；接收结果请在所选 App 中查看。" });
    } catch (cause) {
      if (!isShareCancelled(cause)) throw cause;
      updateMobileDownload(task, { state: "cancelled", message: "已取消分享。" });
    }
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") {
      updateMobileDownload(task, { state: "cancelled", message: "已取消分享。" });
    } else failMobileDownload(task, cause);
    throw cause;
  } finally {
    if (!handedToSystem) await Filesystem.rmdir({ path: parent, directory: Directory.Cache, recursive: true }).catch(() => {});
  }
}

// Every authenticated download from the App uses the same global status store.
export async function downloadBridgeFile(url: string, suppliedName: string, token: string | null, serverOrigin = new URL(url).origin): Promise<void> {
  await shareFile(url, suppliedName, token, serverOrigin);
}

function mimeTypeForFileName(fileName: string): string {
  const extension = fileName.split(".").pop()?.toLowerCase();
  if (extension === "apk") return "application/vnd.android.package-archive";
  if (extension === "json") return "application/json";
  if (extension === "pdf") return "application/pdf";
  return "application/octet-stream";
}

function isShareCancelled(cause: unknown): boolean {
  return cause instanceof Error && /share\s+canceled|share\s+cancelled/i.test(cause.message);
}

export async function shareBlob(blob: Blob, suppliedName: string): Promise<void> {
  const name = downloadName(suppliedName);
  const native = Capacitor.isNativePlatform();
  const android = isAndroidPlatform();
  const task = startMobileDownload(name, !native ? "browser" : android ? "downloads" : "share");
  const parent = "bridge-downloads/" + Date.now() + "-" + crypto.randomUUID();
  let written = false;
  try {
    updateMobileDownload(task, { state: "saving", totalBytes: blob.size, message: "正在保存文件" });
    if (!native) {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url; link.download = name; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      updateMobileDownload(task, { state: "done", downloadedBytes: blob.size, message: "已交给浏览器保存。" });
      return;
    }
    await cleanDownloadCache().catch(() => {});
    const uri = await writeBlobToCache(blob, parent, name, (bytes) => updateMobileDownload(task, { downloadedBytes: bytes }));
    written = true;
    if (android) {
      const result = await Updater.saveFile({ uri, fileName: name, mimeType: blob.type || mimeTypeForFileName(name) });
      updateMobileDownload(task, { state: "done", downloadedBytes: result.size, savedName: result.fileName, message: "已保存到系统 Downloads" });
      return;
    }
    updateMobileDownload(task, { state: "sharing", downloadedBytes: blob.size, message: "请在系统面板选择保存或分享。" });
    try {
      await Share.share({ title: name, files: [uri], dialogTitle: "保存或分享文件" });
      updateMobileDownload(task, { state: "done", message: "已交给系统保存／分享；保存结果请在所选应用中查看。" });
    } catch (cause) {
      if (!isShareCancelled(cause)) throw cause;
      updateMobileDownload(task, { state: "done", message: "你已取消保存／分享，可重新导出。" });
    }
  } catch (cause) {
    failMobileDownload(task, cause);
    throw cause;
  } finally {
    if (native && (android || !written)) await Filesystem.rmdir({ path: parent, directory: Directory.Cache, recursive: true }).catch(() => {});
  }
}

export async function shareNearbyReceived(file: import("./nearby-transfer-contract.js").NearbyReceivedFile): Promise<void> {
  if (!Capacitor.isNativePlatform()) throw new Error("接收文件分享仅支持手机 App。");
  const { uri } = await Filesystem.getUri({ path: file.path, directory: Directory.Cache });
  await Share.share({ title: file.fileName, files: [uri], dialogTitle: "保存或分享接收文件" });
}

async function writeBlobToCache(blob: Blob, parent: string, name: string, progress?: (bytes: number) => void): Promise<string> {
  await Filesystem.mkdir({ path: parent, directory: Directory.Cache, recursive: true });
  const path = parent + "/" + name;
  // Bound bridge memory per message, not the total size of the user's export.
  const chunkSize = 512 * 1024;
  for (let offset = 0; offset < blob.size || offset === 0; offset += chunkSize) {
    const data = await blobAsBase64(blob.slice(offset, offset + chunkSize));
    if (offset === 0) await Filesystem.writeFile({ path, directory: Directory.Cache, data });
    else await Filesystem.appendFile({ path, directory: Directory.Cache, data });
    progress?.(Math.min(offset + chunkSize, blob.size));
  }
  return (await Filesystem.getUri({ path, directory: Directory.Cache })).uri;
}

async function blobAsBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

async function cleanDownloadCache(): Promise<void> {
  const { files } = await Filesystem.readdir({ path: "bridge-downloads", directory: Directory.Cache });
  const cutoff = Date.now() - 24 * 60 * 60 * 1_000;
  for (const file of files) {
    const match = /^(\d{13})-[a-f0-9-]{36}$/.exec(file.name);
    if (file.type !== "directory" || !match || Number(match[1]) >= cutoff) continue;
    await Filesystem.rmdir({ path: "bridge-downloads/" + file.name, directory: Directory.Cache, recursive: true }).catch(() => {});
  }
}
