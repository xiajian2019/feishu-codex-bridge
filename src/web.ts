import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";

import { StateDatabase } from "./db.js";
import { DeskError, PersonalService, personalPath } from "./personal-service.js";
import { personalAgent } from "./personal-codex.js";
import { mailConnector } from "./personal-connector.js";
import { SharedSpaceHub, SHARED_SPACE_CHUNK_BYTES, sharedSpaceIceServers, validSharedSpaceId } from "./shared-space-hub.js";
import { SharedSpaceError } from "./shared-space-store.js";
import { MobileIosOta } from "./mobile-ios-ota.js";
import { MobileIosTestflight } from "./mobile-ios-testflight.js";
import { WorkbenchError, WorkbenchService } from "./workbench.js";
import { ResetCreditError, ResetCreditService } from "./codex-reset-credits.js";
import {
  checkBridgeBackupUpgradeCompatibility,
  createBridgeBackup,
  inspectBridgeBackupMetadata,
  listBridgeBackups,
  restoreBridgeBackup,
  verifyBridgeBackup,
  type BridgeBackupMetadata,
  type BridgeBackupVerification,
  type BridgeAttachmentRoots,
} from "./bridge-backup.js";
import {
  CODEX_HISTORY_DEFAULT_SOURCE_KINDS,
  CODEX_HISTORY_MAX_ATTACHMENT_BYTES,
  isCodexHistoryReasoningEffort,
  CODEX_HISTORY_SOURCE_KINDS,
  CODEX_HISTORY_STATUS_TYPES,
  CodexHistoryService,
  type CodexHistoryArchivedFilter,
} from "./codex-history.js";
import { writeProjectRegistrySnapshot } from "./project-registry.js";
import type { TmuxDashboardApi } from "./tmux-dashboard-api.js";
import { latestWebRelease, revisionPattern } from "./mobile-web-bundle.js";
import { resolveBridgeDataRoot, resolveBridgeProjectRoot } from "./portable-runtime.js";
import { GitWorkspaceError, inspectTaskWorkspace, inspectUnmanagedWorktree, listGitWorktrees, removeTaskWorkspaceDirectory, resolveGitRoot, verifyTaskWorkspace } from "./git-workspaces.js";
import { readBridgeVersion, readSystemHealth } from "./system-health.js";
import { HostProcessError, HostProcessMonitor } from "./host-processes.js";
import { HostDiskError, HostDiskManager } from "./host-disk.js";
import { bridgeBackupSchedule } from "./backup-scheduler.js";
import { parseTaskInput } from "./fingerprint.js";
import { LinkToolError, LinkToolsService, type LinkToolProxySettings } from "./link-tools.js";
import { JjToolError, JjToolsService } from "./jj-tools.js";
import { DownloadUploadError, DownloadUploadsService, DOWNLOAD_UPLOAD_CHUNK_BYTES } from "./download-uploads.js";
import { PairingRateLimitError, WebPairingAuth } from "./web-auth.js";
import { isNativeAppOrigin, MobileStreamTickets, type MobileStreamAuthorization } from "./mobile-auth.js";
import { RemoteDesktopProxy, type RemoteDesktopConnector } from "./remote-desktop-proxy.js";
import { listRemoteDesktopDisplays, type RemoteDesktopDisplay } from "./remote-desktop-displays.js";
import { MobileApkStore, type MobileApkMetadata } from "./mobile-apk.js";
import { MobileAndroidBuild } from "./mobile-android-build.js";
import { MobileWebBuild } from "./mobile-web-build.js";
import { MobileIosDeviceInstall } from "./mobile-ios-device-install.js";
import { DemoBrowserAccess } from "./demo-browser-access.js";
import { LladaLiveDemo, lladaDemo, lladaStreamPath } from "./llada-demo.js";
import { godspenReady, godspenRequestCookies, godspenResponseCookies, godspenRoute, rewriteGodspenEntry } from "./godspen-demo.js";
import {
  WebTaskSubmissionConflictError,
  DIRECT_TASK_STATUSES,
  type DirectTaskStatus,
  type StoredBridgeTask,
  AAMP_TASK_STATUSES,
  PROJECT_STATUSES,
  SHORTCUT_DISPLAY_MODES,
  SHORTCUT_GROUP_LAYOUTS,
  SHORTCUT_KINDS,
  SHORTCUT_SURFACES,
  TASK_STATES,
  type AampTaskStatus,
  type DatabaseChange,
  type Logger,
  type ProjectStatus,
  type ShortcutDisplayMode,
  type ShortcutGroupLayout,
  type ShortcutKind,
  type ShortcutSurface,
  type StoredShortcut,
  type StoredShortcutGroup,
  type TaskState,
  type StoredProject,
  type StoredWebTaskAttachment,
  type StoredTask,
  type StoredAampTask,
  type StoredMobileApp,
  type StoredMobileAppInput,
  type StoredMobileIosConfig,
  type StoredIosTestflightApp,
  type WebTaskSubmission,
} from "./types.js";

const MAX_TASK_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_STAGED_TASK_ATTACHMENTS = 100;
const MAX_STAGED_TASK_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_TASK_ATTACHMENTS = 10;
const TASK_FILE_TEXT_EXTENSIONS = new Set([
  "c", "cc", "conf", "cpp", "css", "csv", "go", "h", "hpp", "html", "ini", "java", "js", "json", "jsx",
  "log", "lua", "md", "markdown", "mjs", "py", "rb", "rs", "sh", "sql", "svg", "toml", "ts", "tsx", "txt", "xml", "yaml", "yml",
]);

interface LocalDemoProxyTarget {
  id: string;
  prefix: string;
  title: string;
  category: string;
  description: string;
  steps: readonly string[];
  pinned?: boolean;
  sortOrder: number;
  openPath: string;
  healthPath: string;
  hostname: string;
  port: number;
  workingDirectory: string;
  startScript: string | null;
  startArgs: readonly string[];
  manualStartHint?: string;
  godspenApiPort?: number;
  startEnv?: Readonly<Record<string, string>>;
  /** Forward the public demo prefix upstream instead of stripping it. */
  preservePrefix?: boolean;
  /** Scope root-relative /static/ and /api/ URLs in standalone Demo pages to the public prefix. */
  rewriteRootUrls?: boolean;
}

const LOCAL_DEMO_PROXY_TARGETS: readonly LocalDemoProxyTarget[] = [
  lladaDemo,
  {
    id: "meal-planner",
    prefix: "/api/local-demos/meal-planner",
    title: "三餐有谱",
    category: "食谱生成 · HiGHS",
    description: "按地域、时间和忌口生成一周食谱，支持锁定、换菜、营养复算与采购清单。",
    steps: ["设置用餐条件", "安排三餐", "换菜与备料"],
    pinned: true,
    sortOrder: 12,
    openPath: "/api/local-demos/meal-planner/",
    healthPath: "/api/local-demos/meal-planner/api/health",
    hostname: "127.0.0.1",
    port: 43131,
    workingDirectory: "meal-planner",
    startScript: "start.sh",
    startArgs: ["--host", "127.0.0.1", "--port", "43131"],
  },
  {
    id: "food-photo",
    prefix: "/api/local-demos/food-photo",
    title: "食物拍照识别",
    category: "视觉识别 · FAST PATH",
    description: "YOLOE/Core ML 在本机分割一桌菜，按区域裁剪并输出可视化结果。",
    steps: ["上传图片", "识别分区", "检索确认"],
    pinned: true,
    sortOrder: 20,
    openPath: "/api/local-demos/food-photo/?scene=multidish",
    healthPath: "/api/local-demos/food-photo/api/multidish/health",
    hostname: "127.0.0.1",
    port: 43127,
    workingDirectory: "food-photo-fast-path",
    startScript: "start_real.sh",
    startArgs: ["--host", "127.0.0.1", "--port", "43127"],
  },
  {
    id: "food-photo-flywheel",
    prefix: "/api/local-demos/food-photo-flywheel",
    title: "食量实验室",
    category: "拍照估重 · CLIP",
    description: "拍照识别食物，记录菜名和实称重量，复核样本并比较不同版本的估重误差。",
    steps: ["拍照采集", "样本复核", "模型评测"],
    sortOrder: 25,
    openPath: "/api/local-demos/food-photo-flywheel/",
    healthPath: "/api/local-demos/food-photo-flywheel/api/health",
    hostname: "127.0.0.1",
    port: 43130,
    workingDirectory: "food-photo-flywheel",
    startScript: "start.sh",
    startArgs: [],
    startEnv: { FLYWHEEL_HOST: "127.0.0.1", FLYWHEEL_PORT: "43130" },
    rewriteRootUrls: true,
  },
  {
    id: "openai-clip",
    prefix: "/api/local-demos/openai-clip",
    title: "OpenAI CLIP 食物检索",
    category: "视觉检索 · CLIP",
    description: "本地 OpenAI CLIP 编码图片，使用 SQLite-vec 检索食物文本向量并返回 Top-K 候选。",
    steps: ["上传图片", "SQLite 向量", "Top-K 候选"],
    sortOrder: 30,
    openPath: "/api/local-demos/openai-clip/",
    healthPath: "/api/local-demos/openai-clip/api/health",
    hostname: "127.0.0.1",
    port: 43128,
    workingDirectory: "openai-clip-sqlite-vec",
    startScript: "start.sh",
    startArgs: ["--host", "127.0.0.1", "--port", "43128"],
  },
  {
    id: "sqlite-vec-admin",
    prefix: "/api/local-demos/sqlite-vec-admin",
    title: "SQLite-vec 索引管理",
    category: "数据管理 · DATASET",
    description: "通过 Datasette 浏览同一个 SQLite-vec 数据库、vec0 表和 SQL 查询；图片关联样本仍可从 CLIP Demo 查看。",
    steps: ["SQLite 表", "vec0 SQL", "关联图片"],
    sortOrder: 40,
    openPath: "/api/local-demos/sqlite-vec-admin/",
    healthPath: "/api/local-demos/sqlite-vec-admin/.json",
    hostname: "127.0.0.1",
    port: 8001,
    workingDirectory: "openai-clip-sqlite-vec",
    startScript: "start_datasette.sh",
    startArgs: [],
  },
  {
    id: "food-semantic-search",
    prefix: "/api/local-demos/food-semantic-search",
    title: "食物实体与语义搜索",
    category: "文本检索 · QWEN EMBEDDING",
    description: "本地规则和 DeepSeek 可选解析，结合 Meilisearch 中文文本检索、千问 Embedding 与 SQLite-vec。",
    steps: ["输入食物描述", "Meilisearch 文本召回", "主体校验与混合检索"],
    pinned: true,
    sortOrder: 10,
    openPath: "/api/local-demos/food-semantic-search/",
    healthPath: "/api/local-demos/food-semantic-search/api/health",
    hostname: "127.0.0.1",
    port: 43129,
    workingDirectory: "food-semantic-search",
    startScript: "start_food_search.sh",
    startArgs: ["--host", "127.0.0.1", "--port", "43129"],
  },
  {
    id: "godspen-go",
    prefix: "/api/local-demos/godspen-go",
    title: "码良管理后台",
    category: "Godspen Go · 127.0.0.1:8567",
    description: "使用码良账号登录，管理项目和编辑 H5 页面。",
    steps: ["登录后台", "选择项目", "编辑页面"],
    sortOrder: 35,
    openPath: "/api/local-demos/godspen-go/",
    healthPath: "/api/local-demos/godspen-go/health",
    hostname: "127.0.0.1",
    port: 8567,
    godspenApiPort: 7051,
    workingDirectory: resolve(process.cwd(), "..", "boohee", "godspen-go"),
    // make dev reclaims occupied ports, even from unrelated processes.
    startScript: null,
    startArgs: [],
    manualStartHint: "在 godspen-go 目录运行 make dev 后检查状态。该命令会停止占用开发端口的进程。",
  },
  {
    id: "ai-infra",
    prefix: "/api/local-demos/ai-infra",
    title: "AI Infra 学习台",
    category: "学习工作台 · AI INFRA",
    description: "按故障任务推进推理延迟、GPU 平台与模型服务学习，记录关卡证据、模拟实验和每周复盘。",
    steps: ["选择故障关卡", "运行模拟实验", "保存证据与复盘"],
    pinned: true,
    sortOrder: 5,
    openPath: "/api/local-demos/ai-infra/",
    healthPath: "/api/local-demos/ai-infra/api/v1/health",
    hostname: "127.0.0.1",
    port: 3303,
    workingDirectory: process.env.FEISHU_CODEX_AI_INFRA_ROOT?.trim()
      || resolve(process.cwd(), "..", "ai-infra-learning-app"),
    startScript: "scripts/start-demo.sh",
    startArgs: [],
  },
];

const LOCAL_DEMO_RESERVED_ROUTES = new Set(["start", "logs", "browser-ticket", "browser-open"]);

function localDemoOpenPath(target: LocalDemoProxyTarget, value: string): URL | null {
  if (!value || value.includes("\\") || value.includes("#")) return null;
  const url = new URL(value, "http://bridge.invalid");
  if (url.origin !== "http://bridge.invalid" || url.username || url.password) return null;
  if (url.pathname !== target.prefix && !url.pathname.startsWith(`${target.prefix}/`)) return null;
  const suffix = url.pathname.slice(target.prefix.length).replace(/^\/+/, "");
  const firstSegment = suffix.split("/", 1)[0] ?? "";
  if (LOCAL_DEMO_RESERVED_ROUTES.has(firstSegment)) return null;
  let decodedPath: string;
  try { decodedPath = decodeURIComponent(url.pathname); } catch { return null; }
  if (decodedPath.split("/").some((segment) => segment === "." || segment === "..")) return null;
  return url;
}

function localDemoRoot(): string {
  return resolve(
    process.env.FEISHU_CODEX_DEMO_ROOT?.trim()
      || join(process.cwd(), "..", "ai_work", "demo"),
  );
}

interface TaskFileContext {
  rootPath: string;
  absolutePath: string;
  path: string;
}

class TaskFileRequestError extends Error {
  public constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

export interface DashboardServerOptions {
  db: StateDatabase;
  databasePath?: string;
  personal?: PersonalService;
  /** Optional isolated shared-space attachment directory, primarily for tests. */
  sharedSpaceDirectory?: string;
  backupRoot?: string;
  backupAttachmentRoots?: BridgeAttachmentRoots;
  executionMode?: string;
  codexCliPath?: string;
  host: string;
  port: number;
  modes: string[];
  projectRegistrySnapshotPath?: string;
  taskAttachmentsDirectory?: string;
  linkToolProxy?: LinkToolProxySettings;
  downloadsDirectory?: string;
  /** Local debug APK exposed only to authenticated native App clients. */
  mobileApkPath?: string;
  mobileWebReleaseDirectory?: string;
  iosOtaDirectory?: string;
  iosOtaSource?: string;
  jjTools?: JjToolsService;
  webRoot?: string;
  auth?: WebPairingAuth;
  /** Injectable for isolated host-monitor tests. */
  hostProcessMonitor?: Pick<HostProcessMonitor, "snapshot" | "detail"> & Partial<Pick<HostProcessMonitor, "terminate">>;
  /** Injectable for isolated system-volume tests. */
  hostDiskManager?: HostDiskManager;
  /** Only the managed development watcher may request an idle rotation. */
  developmentRotationEnabled?: boolean;
  tmuxDashboard?: TmuxDashboardApi;
  /** Injectable only by in-process tests; the default target is local Screen Sharing. */
  remoteDesktopConnector?: RemoteDesktopConnector;
  /** Isolated speech server for HTTP and WebSocket integration tests. */
  lladaDemoPort?: number;
  /** Injectable only by tests; production reads the local host display layout. */
  remoteDesktopDisplays?: () => Promise<RemoteDesktopDisplay[]>;
  codexHistory?: CodexHistoryService;
  cleanupExpiredStagedAttachments?: boolean;
  actions?: DashboardActions;
  logger?: Logger;
}

export interface DashboardActions {
  createTask?(input: WebTaskSubmission): Promise<StoredTask>;
  retryWebTask?(taskGuid: string, idempotencyKey: string): Promise<StoredTask>;
  interruptTask(taskGuid: string, reason?: string): Promise<{ ok: boolean; message?: string }>;
  appendFeedback(taskGuid: string, details: string): Promise<{ ok: boolean; state: string }>;
  appendWebFollowup?(taskGuid: string, details: string, idempotencyKey: string): Promise<StoredTask>;
  appendDirectFollowup?(taskId: string, details: string, idempotencyKey: string): Promise<StoredBridgeTask>;
}

export class DashboardServer {
  private readonly options: DashboardServerOptions;
  private readonly actionToken = randomUUID();
  private readonly auth: WebPairingAuth;
  private readonly hostProcesses: Pick<HostProcessMonitor, "snapshot" | "detail"> & Partial<Pick<HostProcessMonitor, "terminate">>;
  private readonly hostDisk: HostDiskManager;
  private readonly webRoot: string;
  private readonly taskAttachmentsDirectory: string;
  private readonly mobileApks: MobileApkStore;
  private readonly managedMobileApkCache = new Map<string, { key: string; latest: MobileApkMetadata | null; error: string | null }>();
  private readonly mobileAndroidBuild = new MobileAndroidBuild();
  private readonly mobileWebBuild: MobileWebBuild;
  private readonly mobileIosOta: MobileIosOta;
  private readonly mobileIosTestflight: MobileIosTestflight;
  private readonly mobileIosDeviceInstall: MobileIosDeviceInstall;
  private readonly linkTools: LinkToolsService;
  private readonly downloadUploads: DownloadUploadsService;
  private readonly jjTools: JjToolsService;
  private readonly workbench: WorkbenchService;
  private personal: PersonalService | undefined;
  private readonly resetCredits: ResetCreditService;
  private readonly eventClients = new Map<ServerResponse, () => boolean>();
  private readonly mobileStreamTickets = new MobileStreamTickets();
  private readonly remoteDesktop: RemoteDesktopProxy;
  private sharedSpaceHub: SharedSpaceHub | null = null;
  private readonly demoBrowserAccess = new DemoBrowserAccess();
  private readonly llada: LladaLiveDemo;
  private server: Server | null = null;
  private unsubscribeFromDatabase: (() => void) | null = null;
  private unsubscribeFromAuth: (() => void) | null = null;
  private authorizationCheckTimer: ReturnType<typeof setInterval> | null = null;
  private eventSequence = 0;
  private readonly localDemoProcesses = new Map<string, ChildProcess>();
  private readonly localDemoLogs = new Map<string, string[]>();
  private readonly localDemoErrors = new Map<string, string>();
  private developmentDraining = false;
  private readonly developmentRequests = new Set<ServerResponse>();
  private readonly developmentSockets = new Set<Duplex>();

  constructor(options: DashboardServerOptions) {
    this.options = options;
    this.hostProcesses = options.hostProcessMonitor ?? new HostProcessMonitor();
    let dataDirectory = join(resolveBridgeDataRoot(import.meta.url), "runtime");
    if (options.databasePath && options.databasePath !== ":memory:") {
      try { dataDirectory = dirname(realpathSync(options.databasePath)); }
      catch { dataDirectory = dirname(resolve(options.databasePath)); }
    }
    this.hostDisk = options.hostDiskManager ?? new HostDiskManager(join(dataDirectory, "host-disk"));
    this.remoteDesktop = new RemoteDesktopProxy(options.remoteDesktopConnector);
    this.auth = options.auth
      ?? new WebPairingAuth({ db: options.db, allowLocalRequests: true });
    this.webRoot = options.webRoot ?? findWebRoot();
    this.llada = new LladaLiveDemo(this.webRoot, options.lladaDemoPort);
    this.taskAttachmentsDirectory = resolve(
      options.taskAttachmentsDirectory ?? join(process.cwd(), "runtime", "task-attachments"),
    );
    const mobileApkPath = resolve(
      options.mobileApkPath
        ?? process.env.FEISHU_CODEX_BRIDGE_ANDROID_APK?.trim()
        ?? join(process.cwd(), "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    );
    this.mobileApks = new MobileApkStore(mobileApkPath, join(dirname(mobileApkPath), ".bridge-updates"));
    this.mobileWebBuild = new MobileWebBuild(this.mobileWebReleaseDirectory());
    this.mobileIosOta = new MobileIosOta({ directory: options.iosOtaDirectory, source: options.iosOtaSource });
    this.mobileIosTestflight = new MobileIosTestflight();
    this.mobileIosDeviceInstall = new MobileIosDeviceInstall();
    this.linkTools = new LinkToolsService({ proxy: options.linkToolProxy });
    this.downloadUploads = new DownloadUploadsService({ directory: options.downloadsDirectory });
    this.jjTools = options.jjTools ?? new JjToolsService();
    this.resetCredits = new ResetCreditService(options.db.resetCredits, options.codexHistory);
    this.workbench = new WorkbenchService({ db: options.db, history: options.codexHistory,
      tmuxAvailable: Boolean(options.tmuxDashboard), requirementsTmux: options.tmuxDashboard?.requirementTmux(),
      actions: options.actions, logger: options.logger });
  }

  public async start(): Promise<string> {
    if (this.server) {
      return Promise.reject(new Error("dashboard server is already running"));
    }
    if (this.options.cleanupExpiredStagedAttachments !== false) {
      await this.cleanupExpiredStagedAttachments().catch((error) => {
        this.options.logger?.warn("failed to clean expired staged task attachments", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    const server = createServer((request, response) => {
      const isHealth = request.method === "GET" && (request.url ?? "").split("?", 1)[0] === "/healthz";
      if (this.developmentDraining && !isHealth) {
        response.setHeader("Retry-After", "1");
        sendJson(response, 503, { error: "开发服务正在短暂重启，请稍后重试。" });
        return;
      }
      if (this.options.developmentRotationEnabled && !isHealth) {
        this.developmentRequests.add(response);
        const remove = (): void => { this.developmentRequests.delete(response); };
        response.once("finish", remove);
        response.once("close", remove);
      }
      void this.handle(request, response).catch((error: unknown) => {
        this.options.logger?.error("dashboard request failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!response.headersSent) sendJson(response, 500, { error: "internal server error" });
        else response.destroy();
      });
    });
    server.on("upgrade", (request, socket, head) => {
      if (this.developmentDraining) { socket.destroy(); return; }
      if (this.options.developmentRotationEnabled && (request.url ?? "").split("?", 1)[0] !== "/tmux-dashboard/terminal") {
        this.developmentSockets.add(socket);
        socket.once("close", () => this.developmentSockets.delete(socket));
      }
      try { this.handleUpgrade(request, socket, head); }
      catch (error) {
        this.options.logger?.warn("websocket upgrade failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        socket.destroy();
      }
    });
    this.server = server;
    this.unsubscribeFromDatabase = this.options.db.subscribe((change) => {
      this.publishChange(change);
      try { this.workbench.onDatabaseChange(change); }
      catch (error) { this.options.logger?.warn("workbench notification failed", {
        error: error instanceof Error ? error.message : String(error),
      }); }
    });
    this.unsubscribeFromAuth = this.auth.subscribeToRevocations(() => this.revalidateConnections());
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server = null;
        this.unsubscribeFromDatabase?.();
        this.unsubscribeFromDatabase = null;
        this.unsubscribeFromAuth?.();
        this.unsubscribeFromAuth = null;
        reject(error);
      };
      server.once("error", onError);
      server.listen(this.options.port, this.options.host, () => {
        server.off("error", onError);
        // Also observe revocations/expiry written by another process sharing this DB.
        this.authorizationCheckTimer = setInterval(() => this.revalidateConnections(), 1_000);
        this.authorizationCheckTimer.unref?.();
        this.workbench.start();
        const path = this.options.databasePath;
        if (this.options.personal || (path && existsSync(path) && existsSync(personalPath(path)))) {
          try { this.personalDesk(); } catch { this.options.logger?.warn("工作台暂不可用。"); }
        }
        this.resetCredits.start();
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : this.options.port;
        resolve(`http://${this.options.host}:${port}`);
      });
    });
  }

  /** Freeze new requests briefly only after all owned and shared work appears idle. */
  public async prepareDevelopmentRotation(isDispatcherIdle: () => boolean, noUnsafeChildren: () => Promise<boolean>): Promise<boolean> {
    if (!this.options.developmentRotationEnabled || this.developmentDraining || !this.server) return false;
    const blocked = (): boolean => {
      try {
        return !isDispatcherIdle() || this.options.db.hasActiveDevelopmentRecovery()
          || !this.workbench.isIdleForDevelopmentRotation || !this.resetCredits.isIdleForDevelopmentRotation
          || this.downloadUploads.hasIncompleteUploads || Boolean(this.options.tmuxDashboard?.hasIncompleteUploads)
          || Boolean(this.options.tmuxDashboard?.hasActiveDevelopmentOperations)
          || this.hostDisk.hasActiveOperations
          || this.mobileAndroidBuild.hasActiveOperations || this.mobileWebBuild.hasActiveOperations
          || this.mobileIosOta.hasActiveOperations || this.mobileIosTestflight.hasActiveOperations
          || this.mobileIosDeviceInstall.hasActiveOperations || this.jjTools.hasActiveOperations
          || Boolean(this.personal && !this.personal.isIdleForDevelopmentRotation)
          || [...this.localDemoProcesses.values()].some((child) => child.exitCode === null && child.signalCode === null)
          || Boolean(this.options.codexHistory?.listWorkbenchRuns().some((run) => run.state === "running" || run.state === "cancelling"))
          || this.developmentSockets.size > 0
          || [...this.developmentRequests].some((response) => !String(response.getHeader("content-type") ?? "").toLowerCase().startsWith("text/event-stream"));
      } catch { return true; }
    };
    if (blocked()) return false;
    this.developmentDraining = true;
    let prepared = false;
    try {
      if (this.personal && !this.personal.pauseForDevelopmentRotation()) return false;
      // Both stop methods prevent new scheduled work before awaiting in-flight work.
      await Promise.all([this.workbench.stop(), this.resetCredits.stop()]);
      if (blocked() || !await noUnsafeChildren() || blocked()) return false;
      prepared = true;
      return true;
    } finally {
      if (!prepared) this.cancelDevelopmentRotation();
    }
  }

  public cancelDevelopmentRotation(): void {
    if (!this.developmentDraining) return;
    this.developmentDraining = false;
    if (this.server) { this.workbench.start(); this.resetCredits.start(); this.personal?.start(); }
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.unsubscribeFromDatabase?.();
    this.unsubscribeFromDatabase = null;
    this.unsubscribeFromAuth?.();
    this.unsubscribeFromAuth = null;
    if (this.authorizationCheckTimer) clearInterval(this.authorizationCheckTimer);
    this.authorizationCheckTimer = null;
    await this.personal?.close();
    this.personal = undefined;
    await this.resetCredits.stop();
    await this.workbench.stop();
    await this.hostDisk.stop();
    for (const client of this.eventClients.keys()) client.end();
    this.eventClients.clear();
    this.mobileStreamTickets.clear();
    this.mobileIosTestflight.stop();
    this.mobileIosDeviceInstall.stop();
    this.remoteDesktop.stop();
    this.llada.stop();
    await this.sharedSpaceHub?.stop();
    this.sharedSpaceHub = null;
    await this.options.tmuxDashboard?.stop();
    for (const [id, child] of this.localDemoProcesses) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      this.localDemoProcesses.delete(id);
    }
    await this.jjTools.dispose();
    await this.linkTools.dispose();
    await this.downloadUploads.dispose();
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeIdleConnections();
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    this.trackNativeSshApiRequest(request, response, url.pathname);
    if (!this.allowMobileRequest(request, response, url)) return;
    // EventSource cannot set Authorization. Exchange a credential for a short-lived,
    // path-bound ticket instead of putting the device token in the URL.
    if (request.method === "GET" && url.pathname === "/api/events" && url.searchParams.has("bridgeTicket")) {
      const authorization = this.mobileStreamTickets.consume(request.url ?? "/");
      if (!authorization) {
        sendJson(response, 401, { error: "invalid stream ticket" });
        return;
      }
      this.openEventStream(request, response, authorization.isAuthorized);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/mobile/pair") {
      await this.claimPairing(request, response, true);
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/mobile/web-updates/")) {
      if (!this.auth.isBearerAuthorized(request)) { sendJson(response, 401, { error: "bearer token required" }); return; }
      const directory = this.mobileWebReleaseDirectory();
      const resource = url.pathname.slice("/api/mobile/web-updates/".length);
      response.setHeader("Cache-Control", "private, no-store");
      if (resource === "latest") {
        sendJson(response, 200, { release: await latestWebRelease(directory) });
      } else if (revisionPattern.test(resource)) {
        const path = join(directory, resource, "payload.bin");
        const info = await stat(path).catch(() => null);
        if (!info?.isFile()) { sendJson(response, 404, { error: "页面包不存在。" }); return; }
        response.setHeader("Content-Type", "application/octet-stream");
        response.setHeader("Content-Length", info.size);
        const file = createReadStream(path);
        response.once("close", () => file.destroy());
        file.once("error", error => response.destroy(error));
        file.pipe(response);
      } else sendJson(response, 404, { error: "页面包不存在。" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/mobile/update") {
      if (!this.auth.isBearerAuthorized(request)) {
        sendJson(response, 401, { error: "bearer token required" });
        return;
      }
      try { sendJson(response, 200, await this.mobileApks.latest() ?? { available: false }); }
      catch { sendJson(response, 409, { error: "更新包正在生成或缺少构建元数据，请完成 APK 构建后重试。" }); }
      return;
    }
    if (request.method === "GET" && url.pathname.startsWith("/api/mobile/update/download")) {
      if (!this.auth.isBearerAuthorized(request)) {
        sendJson(response, 401, { error: "bearer token required" });
        return;
      }
      const revision = url.pathname === "/api/mobile/update/download"
        ? url.searchParams.get("revision") ?? "" : url.pathname.slice("/api/mobile/update/download/".length);
      await this.downloadMobileApk(revision, response);
      return;
    }
    const demoOpen = /^\/api\/local-demos\/([^/]+)\/browser-open$/.exec(url.pathname);
    if (request.method === "GET" && demoOpen) {
      const target = LOCAL_DEMO_PROXY_TARGETS.find((demo) => demo.id === demoOpen[1]);
      const grant = target && this.demoBrowserAccess.consume(target.id, url.searchParams.get("ticket") ?? "");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      if (!target || !grant) { sendJson(response, 401, { error: "Demo 打开链接已过期，请返回 App 重新打开。" }); return; }
      const secure = firstHeaderValue(request.headers["x-forwarded-proto"]) === "https"
        || Boolean((request.socket as typeof request.socket & { encrypted?: boolean }).encrypted);
      response.setHeader("Set-Cookie", `bridge_demo_${target.id}=${grant.token}; Path=${target.prefix}/; HttpOnly; SameSite=Lax; Max-Age=28800${secure ? "; Secure" : ""}`);
      response.writeHead(303, { Location: grant.target }); response.end(); return;
    }
    const mutating = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    if (mutating && url.pathname.startsWith("/api/auth/") && url.pathname !== "/api/auth/pairing/claim") {
      if (!this.requireAuthorization(request, response) || !this.requireActionAuthorization(request, response)) return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/mobile/stream-ticket") {
      if (!this.auth.isBearerAuthorized(request)) {
        sendJson(response, 401, { error: "bearer token required" });
        return;
      }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(request); }
      catch {
        sendJson(response, 400, { error: "invalid request" });
        return;
      }
      const deviceId = this.auth.currentDeviceId(request);
      if (typeof body.path !== "string" || !deviceId) {
        sendJson(response, 400, { error: "stream path is required" });
        return;
      }
      try {
        sendJson(response, 200, this.mobileStreamTickets.issue(body.path, {
          deviceId, isAuthorized: this.auth.connectionAuthorization(request),
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : "invalid stream path";
        sendJson(response, message === "too many pending stream tickets" ? 429 : 400, { error: message });
      }
      return;
    }
    if (url.pathname.startsWith("/api/composer-transfers") && this.options.tmuxDashboard) {
      await this.options.tmuxDashboard.handlePublicComposerTransferRequest(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/remote-desktop/ticket") {
      if (!this.requireAuthorization(request, response) || !this.requireActionAuthorization(request, response)) return;
      try {
        const authorization = { deviceId: this.auth.currentDeviceId(request) ?? "local", isAuthorized: this.auth.connectionAuthorization(request) };
        response.setHeader("Cache-Control", "no-store");
        sendJson(response, 200, this.mobileStreamTickets.issue("/remote-desktop/stream", authorization));
      } catch (error) {
        const message = error instanceof Error ? error.message : "could not create stream ticket";
        sendJson(response, message === "too many pending stream tickets" ? 429 : 400, { error: message });
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/auth/status") {
      const status = this.auth.status(request);
      // A valid browser visit extends the authorization and refreshes its Cookie.
      if (status.authenticated) {
        const expiresAt = this.auth.refreshSessionCookie(request, response);
        if (expiresAt) status.diagnostics.sessionExpiresAt = expiresAt;
      }
      response.setHeader("Cache-Control", "no-store");
      sendJson(response, 200, {
        ...status,
        ...(status.authenticated ? { client: {
          schemaVersion: 1, protocolVersion: 1, minimumClientProtocol: 1,
          version: await readBridgeVersion(),
          features: ["mobile-web-updates", "download-uploads", "mobile-apk-update", "mobile-ios-ota", "mobile-ios-testflight", "mobile-app-management", "backups", "remote-desktop", "shared-space",
            ...(this.options.tmuxDashboard ? ["tmux", "composer-transfer-assets", "shared-space-composer-references"] : []),
            ...(this.options.codexHistory ? ["codex-history"] : [])],
        } } : {}),
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/auth/devices") {
      const devices = this.auth.listDevices(request, url.searchParams.get("includeInactive") === "1");
      if (!devices) {
        sendJson(response, 401, { error: "pairing required" });
        return;
      }
      sendJson(response, 200, { devices });
      return;
    }
    const deviceUpdateMatch = /^\/api\/auth\/devices\/([^/]+)$/.exec(url.pathname);
    if (request.method === "PATCH" && deviceUpdateMatch) {
      if (!this.auth.isAuthorized(request)) {
        sendJson(response, 401, { error: "pairing required" });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request" });
        return;
      }
      if (typeof body.deviceName !== "string" || !body.deviceName.trim()) {
        sendJson(response, 400, { error: "device name is required" });
        return;
      }
      const sessionId = decodeURIComponent(deviceUpdateMatch[1]);
      if (!this.auth.renameDevice(request, sessionId, body.deviceName)) {
        sendJson(response, 404, { error: "device not found or name is invalid" });
        return;
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    const deviceExtendMatch = /^\/api\/auth\/devices\/([^/]+)\/extend$/.exec(url.pathname);
    if (request.method === "POST" && deviceExtendMatch) {
      const sessionId = decodeURIComponent(deviceExtendMatch[1]);
      const expiresAt = this.auth.extendDevice(request, sessionId);
      if (!expiresAt) {
        sendJson(response, 404, { error: "device not found or already expired" });
        return;
      }
      this.auth.refreshSessionCookie(request, response);
      sendJson(response, 200, { ok: true, expiresAt });
      return;
    }
    const devicePairingMatch = /^\/api\/auth\/devices\/([^/]+)\/pairing\/start$/.exec(url.pathname);
    if (request.method === "POST" && devicePairingMatch) {
      const pairing = this.auth.startDevicePairing(request, decodeURIComponent(devicePairingMatch[1]));
      if (!pairing) {
        sendJson(response, 404, { error: "device not found or revoked" });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      sendJson(response, 200, { pairingUrl: buildPairingUrl(request, pairing.code), expiresAt: pairing.expiresAt });
      return;
    }
    const deviceRevokeMatch = /^\/api\/auth\/devices\/([^/]+)\/revoke$/.exec(url.pathname);
    if (request.method === "POST" && deviceRevokeMatch) {
      const sessionId = decodeURIComponent(deviceRevokeMatch[1]);
      if (!this.auth.revokeDevice(request, sessionId)) {
        sendJson(response, 404, { error: "device not found" });
        return;
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/pairing/start") {
      if (!this.auth.isAuthorized(request)) {
        sendJson(response, 401, { error: "pairing required" });
        return;
      }
      const pairing = this.auth.startPairing();
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      sendJson(response, 200, {
        pairingUrl: buildPairingUrl(request, pairing.code),
        expiresAt: pairing.expiresAt,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/pairing/claim") {
      await this.claimPairing(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/logout") {
      this.auth.clearSession(request, response);
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/revoke-all") {
      if (!this.auth.isAuthorized(request)) {
        sendJson(response, 401, { error: "pairing required" });
        return;
      }
      this.auth.revokeAll();
      sendJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith("/tmux-dashboard/api/") && this.options.tmuxDashboard) {
      if (!this.requireAuthorization(request, response)) return;
      // Diagnostic export only echoes the caller's payload as a download; it
      // is a form POST without custom headers and does not mutate server state.
      const diagnosticExport = request.method === "POST" && url.pathname === "/tmux-dashboard/api/scroll-diagnostics/export";
      if (mutating && !diagnosticExport && !this.requireActionAuthorization(request, response)) return;
      if (diagnosticExport && request.headers.origin && !this.isAllowedActionOrigin(request)) {
        sendJson(response, 403, { error: "cross-origin action rejected" });
        return;
      }
      await this.options.tmuxDashboard.handleRequest(
        request,
        response,
        this.auth.currentDeviceId(request),
        () => this.auth.isAuthorized(request),
        this.auth.connectionAuthorization(request),
        this.options.codexHistory,
      );
      return;
    }
    if (request.method === "GET" && isSpaRoute(url.pathname)) {
      if (
        !this.auth.isAuthorized(request)
        && url.pathname !== "/"
        && url.pathname !== "/index.html"
        && url.pathname !== "/pair-admin"
        && url.pathname !== "/system-management"
        && url.pathname !== "/system-management/devices"
        && url.pathname !== "/system-management/shortcuts"
        && url.pathname !== "/system-management/backups"
        && url.pathname !== "/composer-transfer"
      ) {
        sendJson(response, 401, { error: "pairing required" });
        return;
      }
      await this.serveIndex(request, response);
      return;
    }
    const demoTarget = LOCAL_DEMO_PROXY_TARGETS.find((demo) => url.pathname.startsWith(demo.prefix + "/"));
    const scopedDemoAccess = demoTarget && !["start", "logs", "browser-ticket", "browser-open"].includes(url.pathname.slice(demoTarget.prefix.length + 1))
      && this.demoBrowserAccess.allows(demoTarget.id, request.headers.cookie);
    const publicWebRequest = request.method === "GET" && !url.pathname.startsWith("/api/");
    if (!this.requireAuthorization(
      request,
      response,
      publicWebRequest || url.pathname === "/healthz" || Boolean(scopedDemoAccess),
    )) return;
    if (url.pathname.startsWith("/api/shared-space/")) {
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      await this.handleSharedSpaceRequest(request, response, url);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/remote-desktop/displays") {
      response.setHeader("Cache-Control", "no-store");
      const displays = await (this.options.remoteDesktopDisplays ?? listRemoteDesktopDisplays)();
      if (!this.requireAuthorization(request, response)) return;
      sendJson(response, 200, { displays });
      return;
    }
    if (url.pathname === "/api/mobile/ios-ota" || url.pathname.startsWith("/api/mobile/ios-ota/")) {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      try {
        if (request.method === "GET" && url.pathname === "/api/mobile/ios-ota") {
          sendJson(response, 200, await this.mobileIosOta.status());
        } else if (request.method === "POST" && url.pathname === "/api/mobile/ios-ota/link") {
          sendJson(response, 200, await this.mobileIosOta.createLink());
        } else if (request.method === "POST" && url.pathname === "/api/mobile/ios-ota/publish") {
          sendJson(response, 202, this.mobileIosOta.startPublish());
        } else sendJson(response, 404, { error: "iOS OTA 接口不存在。" });
      } catch (error) {
        sendJson(response, 409, { error: error instanceof Error ? error.message : "iOS OTA 操作失败。" });
      }
      return;
    }
    if (url.pathname === "/api/mobile/apps" || url.pathname.startsWith("/api/mobile/apps/")) {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      const appMatch = /^\/api\/mobile\/apps\/([^/]+)$/.exec(url.pathname);
      const androidDownloadMatch = /^\/api\/mobile\/apps\/([^/]+)\/android\/download$/.exec(url.pathname);
      const appActionMatch = /^\/api\/mobile\/apps\/([^/]+)\/(?:ios\/(?:testflight\/upload|install)|android\/build|web\/build)$/.exec(url.pathname);
      if (request.method === "GET" && androidDownloadMatch) {
        const app = this.options.db.getMobileApp(decodeURIComponent(androidDownloadMatch[1]!));
        if (!app?.android) { sendJson(response, 404, { error: "Android App 不存在或未配置 APK。" }); return; }
        await this.downloadManagedMobileApk(app, url.searchParams.get("revision") ?? "", response);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/mobile/apps") {
        const apps = this.options.db.listMobileApps();
        if (url.searchParams.get("view") === "web") {
          const supported = apps.filter(app => this.mobileWebBuild.supports(app));
          sendJson(response, 200, { apps: await Promise.all(supported.map(app => this.mobileWebAppPayload(app))) });
        } else {
          sendJson(response, 200, { apps: await Promise.all(apps.map(app => this.mobileAppPayload(app))) });
        }
        return;
      }
      if (request.method === "GET" && appMatch) {
        const app = this.options.db.getMobileApp(decodeURIComponent(appMatch[1]!));
        if (!app) sendJson(response, 404, { error: "App 不存在。" });
        else sendJson(response, 200, await this.mobileAppPayload(app));
        return;
      }
      if (!this.requireActionAuthorization(request, response)) return;
      try {
        if (request.method === "POST" && url.pathname === "/api/mobile/apps") {
          const app = this.options.db.createMobileApp(parseMobileAppInput(await readJsonBody(request)));
          sendJson(response, 201, await this.mobileAppPayload(app));
          return;
        }
        if (!appMatch && !appActionMatch) { sendJson(response, 404, { error: "App 管理接口不存在。" }); return; }
        const app = this.options.db.getMobileApp(decodeURIComponent((appMatch ?? appActionMatch)![1]!));
        if (!app) { sendJson(response, 404, { error: "App 不存在。" }); return; }
        if (request.method === "GET") {
          sendJson(response, 200, await this.mobileAppPayload(app));
        } else if (request.method === "PATCH" && appMatch) {
          if (app.android && this.mobileAndroidBuild.status(app).state === "running") {
            sendJson(response, 409, { error: "Android 构建正在进行中，请完成后再编辑配置。" }); return;
          }
          if ((await this.mobileWebBuild.status(app))?.state === "running") {
            sendJson(response, 409, { error: "页面资源构建正在进行中，请完成后再编辑配置。" }); return;
          }
          const updated = this.options.db.updateMobileApp(app.id, parseMobileAppPatch(await readJsonBody(request), app));
          if (!updated) sendJson(response, 404, { error: "App 不存在。" });
          else sendJson(response, 200, await this.mobileAppPayload(updated));
        } else if (request.method === "POST" && url.pathname.endsWith("/android/build")) {
          this.mobileAndroidBuild.start(app);
          sendJson(response, 202, await this.mobileAppPayload(this.options.db.getMobileApp(app.id)!));
        } else if (request.method === "POST" && url.pathname.endsWith("/web/build")) {
          const body = await readJsonBody(request);
          await this.mobileWebBuild.start(app, body.notes);
          sendJson(response, 202, url.searchParams.get("view") === "web"
            ? await this.mobileWebAppPayload(app)
            : await this.mobileAppPayload(this.options.db.getMobileApp(app.id)!));
        } else if (request.method === "POST" && url.pathname.endsWith("/ios/testflight/upload")) {
          if (!app.ios) { sendJson(response, 409, { error: "该 App 未配置 iOS。" }); return; }
          this.mobileIosTestflight.startUpload(toIosTestflightApp(app));
          sendJson(response, 202, await this.mobileAppPayload(this.options.db.getMobileApp(app.id)!));
        } else if (request.method === "POST" && url.pathname.endsWith("/ios/install")) {
          if (!app.ios) { sendJson(response, 409, { error: "该 App 未配置 iOS。" }); return; }
          const body = await readJsonBody(request);
          this.mobileIosDeviceInstall.startInstall(app, body.device);
          sendJson(response, 202, await this.mobileAppPayload(this.options.db.getMobileApp(app.id)!));
        } else sendJson(response, 404, { error: "App 管理接口不存在。" });
      } catch (error) {
        const message = error instanceof Error ? error.message : "App 管理操作失败。";
        sendJson(response, /正在进行中|等待内部群组|USB|安装正在|上传正在/.test(message) ? 409 : 422, { error: message });
      }
      return;
    }
    if (url.pathname === "/api/mobile/testflight/apps" || url.pathname.startsWith("/api/mobile/testflight/apps/")) {
      response.setHeader("Cache-Control", "no-store");
      if (request.method === "GET" && url.pathname === "/api/mobile/testflight/apps") {
        sendJson(response, 200, { apps: this.options.db.listIosTestflightApps() });
        return;
      }
      if (!this.requireActionAuthorization(request, response)) return;
      try {
        const body = await readJsonBody(request);
        if (request.method === "POST" && url.pathname === "/api/mobile/testflight/apps") {
          const app = this.options.db.createIosTestflightApp(parseIosTestflightAppInput(body));
          sendJson(response, 201, { app });
          return;
        }
        const match = /^\/api\/mobile\/testflight\/apps\/([^/]+)$/.exec(url.pathname);
        if (request.method === "PATCH" && match) {
          const app = this.options.db.updateIosTestflightApp(decodeURIComponent(match[1]), parseIosTestflightAppSettings(body));
          if (!app) sendJson(response, 404, { error: "TestFlight App 不存在。" });
          else sendJson(response, 200, { app });
          return;
        }
        sendJson(response, 404, { error: "TestFlight App 接口不存在。" });
      } catch (error) {
        sendJson(response, 422, { error: error instanceof Error ? error.message : "TestFlight App 保存失败。" });
      }
      return;
    }
    if (url.pathname === "/api/mobile/testflight" || url.pathname.startsWith("/api/mobile/testflight/")) {
      response.setHeader("Cache-Control", "no-store");
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      try {
        if (request.method === "GET" && url.pathname === "/api/mobile/testflight") {
          const app = this.options.db.getIosTestflightApp(url.searchParams.get("appId")?.trim() ?? "");
          if (!app) { sendJson(response, 404, { error: "请先选择一个 TestFlight App。" }); return; }
          sendJson(response, 200, { appId: app.id, status: this.mobileIosTestflight.status(app) });
        } else if (request.method === "POST" && url.pathname === "/api/mobile/testflight/upload") {
          const body = await readJsonBody(request);
          const appId = typeof body.appId === "string" ? body.appId.trim() : "";
          const app = this.options.db.getIosTestflightApp(appId);
          if (!app) { sendJson(response, 404, { error: "TestFlight App 不存在。" }); return; }
          sendJson(response, 202, { appId: app.id, status: this.mobileIosTestflight.startUpload(app) });
        } else sendJson(response, 404, { error: "TestFlight 接口不存在。" });
      } catch (error) {
        const message = error instanceof Error ? error.message : "TestFlight 操作失败。";
        sendJson(response, /正在进行中|等待内部群组|已有/.test(message) ? 409 : 400, { error: message });
      }
      return;
    }
    if (url.pathname === "/api/personal" || (url.pathname === "/api/personal/due" && request.method === "GET")) {
      if (request.method !== "GET" && request.method !== "POST") {
        sendJson(response, 405, { error: "不支持的请求方式。" });
        return;
      }
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      await this.handlePersonal(request, response, url);
      return;
    }
    if (url.pathname === "/api/workbench" || url.pathname.startsWith("/api/workbench/")) {
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      try {
        const isAuthorized = this.auth.connectionAuthorization(request);
        const body = mutating ? await readJsonBody(request) : {};
        if (mutating && !isAuthorized()) throw new WorkbenchError(401, "设备授权已失效，请重新连接。");
        const result = await this.workbench.request(request.method ?? "GET", url, body, isAuthorized);
        sendJson(response, result.status, result.body);
      } catch (error) {
        const message = error instanceof Error ? error.message : "workbench request failed";
        const status = error instanceof WorkbenchError ? error.status
          : /already|Only queued|领取|resolved|expired|正在|conflict/i.test(message) ? 409
          : /not found|不存在/i.test(message) ? 404 : 400;
        sendJson(response, status, { error: message });
      }
      return;
    }
    if (url.pathname === "/api/download-uploads" || url.pathname.startsWith("/api/download-uploads/")) {
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      await this.handleDownloadUploads(request, response, url);
      return;
    }
    if (url.pathname === "/api/jj" || url.pathname.startsWith("/api/jj/")) {
      if (mutating && !this.requireActionAuthorization(request, response)) return;
      await this.handleJj(request, response, url);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/local-demos") {
      response.setHeader("Cache-Control", "no-store");
      const demos = [...LOCAL_DEMO_PROXY_TARGETS]
        .sort((left, right) => Number(right.pinned === true) - Number(left.pinned === true)
          || left.sortOrder - right.sortOrder || left.id.localeCompare(right.id))
        .map((demo) => ({
          id: demo.id,
          title: demo.title,
          category: demo.category,
          description: demo.description,
          steps: demo.steps,
          pinned: demo.pinned,
          openPath: demo.openPath,
          healthPath: demo.healthPath,
          startPath: `${demo.prefix}/start`,
          logsPath: `${demo.prefix}/logs`,
          manualStartHint: demo.manualStartHint,
        }));
      sendJson(response, 200, { demos });
      return;
    }
    const demoTicket = /^\/api\/local-demos\/([^/]+)\/browser-ticket$/.exec(url.pathname);
    if (request.method === "POST" && demoTicket) {
      if (!this.auth.isBearerAuthorized(request) || !this.requireActionAuthorization(request, response)) {
        if (!response.writableEnded) sendJson(response, 401, { error: "bearer token required" });
        return;
      }
      const target = LOCAL_DEMO_PROXY_TARGETS.find((demo) => demo.id === demoTicket[1]);
      const body = await readJsonBody(request);
      const path = typeof body.path === "string" ? body.path : "";
      if (!target || !localDemoOpenPath(target, path)) {
        sendJson(response, 400, { error: "Demo 打开地址无效。" }); return;
      }
      const ticket = this.demoBrowserAccess.issue(target.id, path, this.auth.connectionAuthorization(request));
      sendJson(response, 200, { url: `${target.prefix}/browser-open?ticket=${ticket}` }); return;
    }
    const localDemoStartMatch = /^\/api\/local-demos\/([^/]+)\/start$/.exec(url.pathname);
    if (request.method === "POST" && localDemoStartMatch) {
      if (!this.requireActionAuthorization(request, response)) return;
      const id = decodeURIComponent(localDemoStartMatch[1]);
      // A pre-existing model may outlive a development API reload. Reuse it
      // even when it is busy and no longer in our child-process map.
      if (id === lladaDemo.id && await this.llada.status()) {
        sendJson(response, 200, { ok: true, id, status: "running", port: lladaDemo.port });
        return;
      }
      this.startLocalDemo(id, response);
      return;
    }
    const localDemoLogsMatch = /^\/api\/local-demos\/([^/]+)\/logs$/.exec(url.pathname);
    if (request.method === "GET" && localDemoLogsMatch) {
      this.localDemoLog(decodeURIComponent(localDemoLogsMatch[1]), response);
      return;
    }
    const localDemoTarget = LOCAL_DEMO_PROXY_TARGETS.find(({ prefix }) =>
      url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
    if (localDemoTarget === lladaDemo) {
      await this.llada.serve(request, response, url.pathname.slice(lladaDemo.prefix.length));
      return;
    }
    if (localDemoTarget) {
      await this.proxyLocalDemo(request, response, url, localDemoTarget);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/link-tools/preview") {
      await this.previewLinkTool(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/link-tools/download") {
      await this.downloadLinkTool(request, response);
      return;
    }
    const linkToolPreviewMatch = /^\/api\/link-tools\/previews\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && linkToolPreviewMatch) {
      await this.serveLinkToolPreview(decodeURIComponent(linkToolPreviewMatch[1]!), response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/session") {
      sendJson(response, 200, { actionToken: this.actionToken });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/shortcut-config") {
      this.sendShortcutConfig(response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/shortcut-config/revision") {
      sendJson(response, 200, { revision: this.shortcutConfigRevision() });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/shortcut-groups") {
      await this.createShortcutGroup(request, response);
      return;
    }
    const shortcutGroupMatch = /^\/api\/shortcut-groups\/([^/]+)$/.exec(url.pathname);
    if (shortcutGroupMatch) {
      const groupId = decodeURIComponent(shortcutGroupMatch[1]!);
      if (request.method === "PATCH") {
        await this.updateShortcutGroup(groupId, request, response);
        return;
      }
      if (request.method === "DELETE") {
        if (!this.requireActionAuthorization(request, response)) return;
        try {
          if (!this.options.db.deleteShortcutGroup(groupId)) {
            sendJson(response, 404, { error: "shortcut group not found or cannot be deleted" });
            return;
          }
          sendJson(response, 200, { ok: true });
        } catch (error) {
          sendJson(response, 409, { error: error instanceof Error ? error.message : "shortcut group cannot be deleted" });
        }
        return;
      }
    }
    if (request.method === "POST" && url.pathname === "/api/shortcuts") {
      await this.createShortcut(request, response);
      return;
    }
    const shortcutMatch = /^\/api\/shortcuts\/([^/]+)$/.exec(url.pathname);
    if (shortcutMatch) {
      const shortcutId = decodeURIComponent(shortcutMatch[1]!);
      if (request.method === "PATCH") {
        await this.updateShortcut(shortcutId, request, response);
        return;
      }
      if (request.method === "DELETE") {
        if (!this.requireActionAuthorization(request, response)) return;
        if (!this.options.db.deleteShortcut(shortcutId)) {
          sendJson(response, 404, { error: "shortcut not found or cannot be deleted" });
          return;
        }
        sendJson(response, 200, { ok: true });
        return;
      }
    }
    const shortcutMoveMatch = /^\/api\/shortcuts\/([^/]+)\/move$/.exec(url.pathname);
    if (request.method === "POST" && shortcutMoveMatch) {
      await this.moveShortcutToEdge(decodeURIComponent(shortcutMoveMatch[1]!), request, response);
      return;
    }
    const shortcutUseMatch = /^\/api\/shortcuts\/([^/]+)\/use$/.exec(url.pathname);
    if (request.method === "POST" && shortcutUseMatch) {
      if (!this.requireActionAuthorization(request, response)) return;
      const shortcut = this.options.db.recordShortcutUse(decodeURIComponent(shortcutUseMatch[1]!));
      if (!shortcut) {
        sendJson(response, 404, { error: "shortcut not found" });
        return;
      }
      sendJson(response, 200, { shortcut: publicShortcut(shortcut) });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/projects") {
      sendJson(response, 200, { projects: this.listProjects() });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/skills") {
      const scopePriority: Record<string, number> = {
        project: 0,
        codex_home: 1,
        user: 2,
        plugin: 3,
        system: 4,
      };
      const byName = new Map<string, ReturnType<StateDatabase["listCodexSkills"]>[number]>();
      for (const skill of this.options.db.listCodexSkills().sort((left, right) =>
        (scopePriority[left.scope] ?? 9) - (scopePriority[right.scope] ?? 9)
          || left.skillName.localeCompare(right.skillName),
      )) {
        const key = skill.skillName.toLocaleLowerCase("en-US");
        if (!byName.has(key)) byName.set(key, skill);
      }
      const skills = [...byName.values()].sort((left, right) =>
        Number(right.pinned) - Number(left.pinned)
          || left.sortOrder - right.sortOrder
          || left.skillName.localeCompare(right.skillName),
      );
      sendJson(response, 200, { skills });
      return;
    }
    if (request.method === "PATCH" && url.pathname === "/api/skills/preferences") {
      if (!this.requireActionAuthorization(request, response)) return;
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
        return;
      }
      if (!Array.isArray(body.skills) || body.skills.length > 1_000) {
        sendJson(response, 400, { error: "skills must be an array of at most 1000 items" });
        return;
      }
      const knownNames = new Set(this.options.db.listCodexSkills().map((skill) => skill.skillName.toLocaleLowerCase("en-US")));
      const seenNames = new Set<string>();
      const preferences: Array<{ skillName: string; pinned: boolean; sortOrder: number }> = [];
      for (const value of body.skills) {
        if (typeof value !== "object" || value === null) {
          sendJson(response, 400, { error: "each skill preference must be an object" });
          return;
        }
        const item = value as Record<string, unknown>;
        const skillName = typeof item.skillName === "string" ? item.skillName.trim() : "";
        const key = skillName.toLocaleLowerCase("en-US");
        if (!skillName || skillName.length > 160 || !knownNames.has(key) || seenNames.has(key)
          || typeof item.pinned !== "boolean" || !Number.isInteger(item.sortOrder)
          || Number(item.sortOrder) < 0 || Number(item.sortOrder) > 1_000_000) {
          sendJson(response, 400, { error: "invalid or duplicate skill preference" });
          return;
        }
        seenNames.add(key);
        preferences.push({ skillName, pinned: item.pinned, sortOrder: Number(item.sortOrder) });
      }
      try {
        this.options.db.saveCodexSkillPreferences(preferences);
        sendJson(response, 200, { ok: true });
      } catch (error) {
        sendJson(response, 422, { error: error instanceof Error ? error.message : "skill preference update failed" });
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/codex/usage-summary") {
      const summary = this.options.codexHistory?.usageSummary;
      if (!summary) {
        sendJson(response, 501, { error: "当前环境未配置会话用量汇总。" });
        return;
      }
      if (url.searchParams.get("progress") === "1") {
        sendJson(response, 200, { progress: summary.progress() });
        return;
      }
      const controller = new AbortController();
      const onClose = (): void => { if (!response.writableEnded) controller.abort(); };
      response.once("close", onClose);
      try {
        const result = await summary.read(controller.signal);
        if (!response.destroyed && this.requireAuthorization(request, response)) sendJson(response, 200, result);
      } catch {
        if (!response.destroyed && !controller.signal.aborted && this.requireAuthorization(request, response)) {
          sendJson(response, 503, { error: "暂时无法汇总会话用量，请稍后重试。" });
        }
      } finally {
        response.removeListener("close", onClose);
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/codex/usage") {
      if (!this.options.codexHistory) {
        sendJson(response, 501, { error: "Codex usage is not configured" });
        return;
      }
      try {
        const homeId = url.searchParams.get("home")?.trim();
        const usage = await this.options.codexHistory.readUsage(homeId || undefined);
        const renewals = new Map(this.options.db.listCodexAccountSubscriptionRenewals()
          .map((renewal) => [renewal.homeId, renewal.renewalAt]));
        sendJson(response, 200, {
          ...usage,
          accounts: usage.accounts.map((account) => ({
            ...this.resetCredits.decorate(account),
            renewalAt: renewals.get(account.homeId) ?? null,
          })),
        });
      } catch {
        sendJson(response, 502, { error: "Codex usage could not be loaded" });
      }
      return;
    }
    if (request.method === "PATCH" && url.pathname === "/api/codex/usage/renewal") {
      const history = this.options.codexHistory;
      if (!history) {
        sendJson(response, 501, { error: "Codex usage is not configured" });
        return;
      }
      if (!this.requireActionAuthorization(request, response)) return;
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
        return;
      }
      const homeId = typeof body.homeId === "string" ? body.homeId.trim() : "";
      if (!homeId || homeId.length > 200) {
        sendJson(response, 400, { error: "homeId is required" });
        return;
      }
      if (!history.listHomes().some((home) => home.id === homeId)) {
        sendJson(response, 404, { error: "Codex account not found" });
        return;
      }

      const renewalAtInput = body.renewalAt;
      let renewalAt: string | null;
      if (renewalAtInput === null) {
        renewalAt = null;
      } else if (typeof renewalAtInput === "string") {
        const parsed = new Date(renewalAtInput);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(renewalAtInput)
          || Number.isNaN(parsed.getTime())
          || parsed.toISOString() !== renewalAtInput) {
          sendJson(response, 400, { error: "renewalAt must be a valid UTC date and time with minute precision" });
          return;
        }
        renewalAt = renewalAtInput;
      } else {
        sendJson(response, 400, { error: "renewalAt must be a UTC date and time or null" });
        return;
      }

      try {
        this.options.db.setCodexAccountSubscriptionRenewal(homeId, renewalAt);
        sendJson(response, 200, { homeId, renewalAt });
      } catch {
        sendJson(response, 500, { error: "续订时间保存失败。" });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/codex/usage/reset-credit/schedule") {
      if (!this.requireActionAuthorization(request, response)) return;
      try {
        const body = await readJsonBody(request);
        const homeId = typeof body.homeId === "string" ? body.homeId.trim() : "";
        const creditId = typeof body.creditId === "string" ? body.creditId.trim() : "";
        const scheduledAt = typeof body.scheduledAt === "number" ? body.scheduledAt : NaN;
        const schedule = await this.resetCredits.schedule(homeId, creditId, scheduledAt, this.auth.connectionAuthorization(request));
        sendJson(response, 201, { schedule });
      } catch (error) {
        sendJson(response, error instanceof ResetCreditError ? error.status : 502, {
          error: error instanceof ResetCreditError ? error.message : "无法读取重置卡状态，请刷新后重试。",
        });
      }
      return;
    }
    const resetScheduleCancel = /^\/api\/codex\/usage\/reset-credit\/schedules\/([^/]+)\/cancel$/.exec(url.pathname);
    if (request.method === "POST" && resetScheduleCancel) {
      if (!this.requireActionAuthorization(request, response)) return;
      try {
        const body = await readJsonBody(request);
        const homeId = typeof body.homeId === "string" ? body.homeId.trim() : "";
        const schedule = this.resetCredits.cancel(decodeURIComponent(resetScheduleCancel[1]!), homeId);
        sendJson(response, 200, { schedule });
      } catch (error) {
        sendJson(response, error instanceof ResetCreditError ? error.status : 400, {
          error: error instanceof Error ? error.message : "取消计划失败。",
        });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/codex/usage/reset-credit/consume") {
      const history = this.options.codexHistory;
      if (!history) {
        sendJson(response, 501, { error: "Codex usage is not configured" });
        return;
      }
      if (!this.requireActionAuthorization(request, response)) return;
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
        return;
      }
      const homeId = typeof body.homeId === "string" ? body.homeId.trim() : "";
      const creditId = typeof body.creditId === "string" ? body.creditId.trim() : "";
      const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
      if (!homeId || !creditId || !idempotencyKey || idempotencyKey.length > 200) {
        sendJson(response, 400, { error: "homeId, creditId and idempotencyKey are required" });
        return;
      }
      try {
        const result = await this.resetCredits.consumeNow(homeId, creditId, idempotencyKey, this.auth.connectionAuthorization(request));
        sendJson(response, 200, result);
      } catch (error) {
        sendJson(response, error instanceof ResetCreditError ? error.status : 502, {
          error: error instanceof ResetCreditError ? error.message : "重置卡读取失败，请刷新账户后重试。",
        });
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/codex/homes") {
      if (!this.options.codexHistory) {
        sendJson(response, 501, { error: "Codex history is not configured" });
        return;
      }
      sendJson(response, 200, { homes: this.options.codexHistory.listHomes() });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/codex/attachments") {
      await this.uploadCodexHistoryAttachment(request, response);
      return;
    }
    const codexForkMatch = /^\/api\/codex\/(?:threads|history)\/([^/]+)\/([^/]+)\/fork$/.exec(url.pathname);
    const codexSteerMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/runs\/([^/]+)\/steer$/.exec(url.pathname);
    if (request.method === "POST" && (codexForkMatch || codexSteerMatch)) {
      if (!this.requireActionAuthorization(request, response)) return;
      const history = this.options.codexHistory;
      if (!history) { sendJson(response, 501, { error: "Codex history is not configured" }); return; }
      try {
        const match = (codexForkMatch ?? codexSteerMatch)!;
        const selectors = match.slice(1).map((value) => decodeURIComponent(value));
        const body = await readJsonBody(request);
        if (codexForkMatch) {
          if (body.lastTurnId !== undefined && typeof body.lastTurnId !== "string") {
            sendJson(response, 400, { error: "lastTurnId must be a string" }); return;
          }
          const result = await history.forkThread(selectors[0]!, selectors[1]!, {
            ...(typeof body.lastTurnId === "string" ? { lastTurnId: body.lastTurnId } : {}),
          });
          sendJson(response, 201, result);
        } else {
          if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 8_000) {
            sendJson(response, 400, { error: "steer text must contain 1 to 8000 characters" }); return;
          }
          sendJson(response, 202, await history.steerMessage(selectors[0]!, selectors[1]!, selectors[2]!, body.text));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(response, error instanceof URIError ? 400 : /找不到 Codex home/.test(message) ? 404
          : /已过期|已结束|只能|正在/.test(message) ? 409 : 422, { error: message });
      }
      return;
    }
    const codexThreadHomePreferenceMatch = /^\/api\/codex\/threads\/([^/]+)\/home$/.exec(url.pathname);
    if (request.method === "PATCH" && codexThreadHomePreferenceMatch) {
      await this.updateCodexThreadHomePreference(codexThreadHomePreferenceMatch[1]!, request, response);
      return;
    }
    const codexAttachmentMatch = /^\/api\/codex\/attachments\/([^/]+)$/.exec(url.pathname);
    if (request.method === "DELETE" && codexAttachmentMatch) {
      let attachmentId: string;
      try {
        attachmentId = decodeURIComponent(codexAttachmentMatch[1]);
      } catch {
        sendJson(response, 400, { error: "invalid Codex attachment id" });
        return;
      }
      await this.deleteCodexHistoryAttachment(attachmentId, request, response);
      return;
    }
    const codexWriterStatusMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/writer-status$/.exec(url.pathname);
    if (request.method === "GET" && codexWriterStatusMatch) {
      let homeId: string;
      let threadId: string;
      try {
        homeId = decodeURIComponent(codexWriterStatusMatch[1]);
        threadId = decodeURIComponent(codexWriterStatusMatch[2]);
      } catch {
        sendJson(response, 400, { error: "invalid Codex thread selector" });
        return;
      }
      await this.getCodexThreadWriterStatus(homeId, threadId, response);
      return;
    }
    const codexRunInterruptMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/runs\/([^/]+)\/interrupt$/.exec(url.pathname);
    if (request.method === "POST" && codexRunInterruptMatch) {
      let selectors: string[];
      try {
        selectors = codexRunInterruptMatch.slice(1).map((value) => decodeURIComponent(value));
      } catch {
        sendJson(response, 400, { error: "invalid Codex run selector" });
        return;
      }
      await this.interruptCodexThreadMessage(selectors[0]!, selectors[1]!, selectors[2]!, request, response);
      return;
    }
    const codexRunAttachmentMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/runs\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && codexRunAttachmentMatch) {
      let selectors: string[];
      try {
        selectors = codexRunAttachmentMatch.slice(1).map((value) => decodeURIComponent(value));
      } catch {
        sendJson(response, 400, { error: "invalid Codex attachment selector" });
        return;
      }
      await this.getCodexThreadAttachment(selectors[0]!, selectors[1]!, selectors[2]!, selectors[3]!, response);
      return;
    }
    const codexThreadFilePreviewMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/files\/preview$/.exec(url.pathname);
    if (request.method === "GET" && codexThreadFilePreviewMatch) {
      let selectors: string[];
      try {
        selectors = codexThreadFilePreviewMatch.slice(1).map((value) => decodeURIComponent(value));
      } catch {
        sendJson(response, 400, { error: "invalid Codex file selector" });
        return;
      }
      await this.getCodexThreadFilePreview(
        selectors[0]!,
        selectors[1]!,
        url.searchParams.get("path") ?? "",
        response,
      );
      return;
    }
    const codexThreadMessagesMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/messages$/.exec(url.pathname);
    if (request.method === "POST" && codexThreadMessagesMatch) {
      let homeId: string;
      let threadId: string;
      try {
        homeId = decodeURIComponent(codexThreadMessagesMatch[1]);
        threadId = decodeURIComponent(codexThreadMessagesMatch[2]);
      } catch {
        sendJson(response, 400, { error: "invalid Codex thread selector" });
        return;
      }
      await this.sendCodexThreadMessage(
        homeId,
        threadId,
        request,
        response,
      );
      return;
    }
    const codexThreadUpdatesMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)\/updates$/.exec(url.pathname);
    if (request.method === "GET" && codexThreadUpdatesMatch) {
      let homeId: string;
      let threadId: string;
      try {
        homeId = decodeURIComponent(codexThreadUpdatesMatch[1]);
        threadId = decodeURIComponent(codexThreadUpdatesMatch[2]);
      } catch {
        sendJson(response, 400, { error: "invalid Codex thread selector" });
        return;
      }
      await this.getCodexThreadUpdates(
        homeId,
        threadId,
        url,
        response,
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/codex/threads") {
      await this.listCodexThreads(url, response);
      return;
    }
    const codexThreadMatch = /^\/api\/codex\/threads\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && codexThreadMatch) {
      let homeId: string;
      let threadId: string;
      try {
        homeId = decodeURIComponent(codexThreadMatch[1]);
        threadId = decodeURIComponent(codexThreadMatch[2]);
      } catch {
        sendJson(response, 400, { error: "invalid Codex thread selector" });
        return;
      }
      await this.getCodexThread(homeId, threadId, url, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/projects") {
      await this.createProject(request, response);
      return;
    }
    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(url.pathname);
    if (projectMatch && request.method === "PATCH") {
      let name: string;
      try {
        name = decodeURIComponent(projectMatch[1]);
      } catch {
        sendJson(response, 400, { error: "invalid project name" });
        return;
      }
      await this.updateProject(name, request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/events") {
      this.openEventStream(request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/healthz") {
      if (this.options.developmentRotationEnabled) response.setHeader("X-Bridge-Dev-Watcher-Pid", String(process.pid));
      sendJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/system/host-disk" && request.method === "GET") {
      response.setHeader("Cache-Control", "no-store");
      try {
        const result = await this.hostDisk.status();
        if (this.requireAuthorization(request, response)) sendJson(response, 200, result);
      } catch (error) {
        if (this.requireAuthorization(request, response)) sendJson(response, error instanceof HostDiskError ? error.statusCode : 503, {
          error: error instanceof HostDiskError ? error.message : "磁盘管理暂不可用。",
        });
      }
      return;
    }
    if (request.method === "POST" && (url.pathname === "/api/system/host-disk/scan" || url.pathname === "/api/system/host-disk/cancel")) {
      if (!this.requireActionAuthorization(request, response)) return;
      response.setHeader("Cache-Control", "no-store");
      try {
        if (url.pathname.endsWith("/cancel")) this.hostDisk.cancel();
        else {
          let body: Record<string, unknown>;
          try { body = await readJsonBody(request); }
          catch { throw new HostDiskError("请求内容无效。"); }
          if (typeof body.minimumBytes !== "number") throw new HostDiskError("文件大小阈值无效。");
          this.hostDisk.start(body.minimumBytes, this.auth.connectionAuthorization(request));
        }
        sendJson(response, 202, { ok: true });
      } catch (error) {
        sendJson(response, error instanceof HostDiskError ? error.statusCode : 503, {
          error: error instanceof HostDiskError ? error.message : "磁盘扫描暂不可用。",
        });
      }
      return;
    }
    if (request.method === "POST" && (url.pathname === "/api/system/host-disk/files/prepare-delete" || url.pathname === "/api/system/host-disk/files/delete")) {
      if (!this.requireActionAuthorization(request, response)) return;
      response.setHeader("Cache-Control", "no-store");
      try {
        let body: Record<string, unknown>;
        try { body = await readJsonBody(request); }
        catch { throw new HostDiskError("请求内容无效。"); }
        const authorized = this.auth.connectionAuthorization(request);
        if (url.pathname.endsWith("/prepare-delete")) {
          if (typeof body.path !== "string" || typeof body.resultAt !== "string" || (body.source !== "current" && body.source !== "previous")) {
            throw new HostDiskError("文件选择无效，请刷新结果。");
          }
          const result = await this.hostDisk.prepareDelete({ path: body.path, source: body.source, resultAt: body.resultAt }, authorized);
          if (this.requireAuthorization(request, response)) sendJson(response, 200, result);
        } else {
          if (typeof body.token !== "string") throw new HostDiskError("删除确认无效，请重新选择文件。");
          const result = await this.hostDisk.deleteFile(body.token, authorized);
          // The file may already be gone even if the device was revoked during rm.
          if (this.requireAuthorization(request, response)) sendJson(response, 200, result);
        }
      } catch (error) {
        if (response.destroyed) return;
        sendJson(response, error instanceof HostDiskError ? error.statusCode : 503, {
          error: error instanceof HostDiskError ? error.message : "文件删除暂不可用，请刷新后重试。",
        });
      }
      return;
    }
    const hostProcessTerminate = /^\/api\/system\/host-processes\/(\d+)\/terminate$/.exec(url.pathname);
    if (request.method === "POST" && hostProcessTerminate) {
      if (!this.requireActionAuthorization(request, response)) return;
      response.setHeader("Cache-Control", "no-store");
      let body: Record<string, unknown>;
      try { body = await readJsonBody(request); }
      catch { sendJson(response, 400, { error: "请求内容无效。" }); return; }
      if (typeof body.identity !== "string") { sendJson(response, 400, { error: "进程标识无效，请刷新后重试。" }); return; }
      if (!this.hostProcesses.terminate) { sendJson(response, 503, { error: "结束进程暂不可用。" }); return; }
      try {
        const result = await this.hostProcesses.terminate(Number(hostProcessTerminate[1]), body.identity, this.auth.connectionAuthorization(request));
        sendJson(response, 200, result);
      } catch (error) {
        sendJson(response, error instanceof HostProcessError ? error.statusCode : 503, {
          error: error instanceof HostProcessError ? error.message : "结束进程失败，请刷新后重试。",
        });
      }
      return;
    }
    const hostProcessDetail = /^\/api\/system\/host-processes\/(\d+)$/.exec(url.pathname);
    if (request.method === "GET" && (url.pathname === "/api/system/host-processes" || hostProcessDetail)) {
      response.setHeader("Cache-Control", "no-store");
      const controller = new AbortController();
      const onClose = (): void => { if (!response.writableEnded) controller.abort(); };
      response.once("close", onClose);
      try {
        const result = hostProcessDetail
          ? await this.hostProcesses.detail(Number(hostProcessDetail[1]), url.searchParams.get("started") ?? "", controller.signal)
          : await this.hostProcesses.snapshot(controller.signal);
        if (controller.signal.aborted || response.destroyed) return;
        if (!this.requireAuthorization(request, response)) return;
        sendJson(response, 200, result);
      } catch (error) {
        if (controller.signal.aborted || response.destroyed) return;
        if (!this.requireAuthorization(request, response)) return;
        sendJson(response, error instanceof HostProcessError ? error.statusCode : 503, {
          error: error instanceof HostProcessError ? error.message : "主机进程暂不可用，请检查主机权限。",
        });
      } finally {
        response.removeListener("close", onClose);
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/system/health") {
      if (!this.options.databasePath) {
        sendJson(response, 503, { error: "运行状态暂不可用" });
        return;
      }
      try {
        sendJson(response, 200, await readSystemHealth({
          databasePath: this.options.databasePath,
          tmuxAttachmentRoots: this.options.backupAttachmentRoots?.tmux,
          mode: this.options.executionMode ?? "unknown",
          codexCliPath: this.options.codexCliPath,
        }));
      } catch (error) {
        this.options.logger?.warn("could not read system health", { error: error instanceof Error ? error.message : String(error) });
        sendJson(response, 503, { error: "运行状态暂不可用" });
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/system/backups") {
      await this.listSystemBackups(response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/system/backups/create") {
      await this.createSystemBackup(request, response);
      return;
    }
    const systemBackupMatch = /^\/api\/system\/backups\/([^/]+)\/(verify|check-upgrade|restore)$/.exec(url.pathname);
    if (systemBackupMatch && request.method === "POST") {
      let backupId: string;
      try { backupId = decodeURIComponent(systemBackupMatch[1]!); }
      catch { sendJson(response, 400, { error: "无效的备份标识" }); return; }
      await this.runSystemBackupAction(
        backupId,
        systemBackupMatch[2] as "verify" | "check-upgrade" | "restore",
        request,
        response,
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/tasks") {
      this.listTasks(url, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/task-workspaces") {
      await this.listTaskWorkspaces(response);
      return;
    }
    const workspaceArchiveMatch = /^\/api\/task-workspaces\/([^/]+)\/archive$/.exec(url.pathname);
    if (request.method === "POST" && workspaceArchiveMatch) {
      let workspaceId: string;
      try { workspaceId = decodeURIComponent(workspaceArchiveMatch[1]!); }
      catch { sendJson(response, 400, { error: "invalid workspace selector" }); return; }
      await this.archiveTaskWorkspace(workspaceId, request, response);
      return;
    }
    const workspaceDeleteMatch = /^\/api\/task-workspaces\/([^/]+)$/.exec(url.pathname);
    if (request.method === "DELETE" && workspaceDeleteMatch) {
      let workspaceId: string;
      try { workspaceId = decodeURIComponent(workspaceDeleteMatch[1]!); }
      catch { sendJson(response, 400, { error: "invalid workspace selector" }); return; }
      await this.removeTaskWorkspace(workspaceId, request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/task-panel") {
      this.listTaskPanel(url, response);
      return;
    }
    const taskPanelAampMatch = /^\/api\/task-panel\/aamp\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && taskPanelAampMatch) {
      let taskId: string;
      try { taskId = decodeURIComponent(taskPanelAampMatch[1]!); }
      catch { sendJson(response, 400, { error: "invalid AAMP task selector" }); return; }
      this.getTaskPanelAampTask(taskId, response);
      return;
    }
    const taskPanelFollowupMatch = /^\/api\/task-panel\/(desk|direct)\/([^/]+)\/followups$/.exec(url.pathname);
    if (request.method === "POST" && taskPanelFollowupMatch) {
      let taskId: string;
      try { taskId = decodeURIComponent(taskPanelFollowupMatch[2]!); }
      catch { sendJson(response, 400, { error: "invalid task selector" }); return; }
      await this.appendTaskPanelFollowup(taskPanelFollowupMatch[1] as "desk" | "direct", taskId, request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/tasks") {
      await this.createTask(request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/tasks/attachments") {
      await this.uploadTaskAttachment(request, response);
      return;
    }
    const stagedAttachmentMatch = /^\/api\/tasks\/attachments\/([^/]+)$/.exec(url.pathname);
    if (request.method === "DELETE" && stagedAttachmentMatch) {
      await this.deleteStagedTaskAttachment(decodeURIComponent(stagedAttachmentMatch[1]), request, response);
      return;
    }
    const taskAttachmentMatch = /^\/api\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && taskAttachmentMatch) {
      await this.getTaskAttachment(
        decodeURIComponent(taskAttachmentMatch[1]),
        decodeURIComponent(taskAttachmentMatch[2]),
        response,
      );
      return;
    }
    const taskFilesMatch = /^\/api\/tasks\/([^/]+)\/files$/.exec(url.pathname);
    if (request.method === "GET" && taskFilesMatch) {
      let taskGuid: string;
      try {
        taskGuid = decodeURIComponent(taskFilesMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "invalid task selector" });
        return;
      }
      await this.listTaskFiles(
        taskGuid,
        url.searchParams.get("path") ?? "",
        response,
      );
      return;
    }
    const taskFileMatch = /^\/api\/tasks\/([^/]+)\/files\/(content|download)$/.exec(url.pathname);
    if (request.method === "GET" && taskFileMatch) {
      let taskGuid: string;
      try {
        taskGuid = decodeURIComponent(taskFileMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "invalid task selector" });
        return;
      }
      const path = url.searchParams.get("path") ?? "";
      if (taskFileMatch[2] === "content") {
        await this.previewTaskFile(taskGuid, path, response);
      } else {
        await this.downloadTaskFile(taskGuid, path, response);
      }
      return;
    }
    const runReviewMatch = /^\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/review$/.exec(url.pathname);
    if (request.method === "PUT" && runReviewMatch) {
      let taskGuid: string;
      let runId: string;
      try {
        taskGuid = decodeURIComponent(runReviewMatch[1]!);
        runId = decodeURIComponent(runReviewMatch[2]!);
      } catch {
        sendJson(response, 400, { error: "invalid run selector" });
        return;
      }
      await this.saveWebRunReview(taskGuid, runId, request, response);
      return;
    }
    const webRetryMatch = /^\/api\/tasks\/([^/]+)\/retry$/.exec(url.pathname);
    if (request.method === "POST" && webRetryMatch) {
      let taskGuid: string;
      try { taskGuid = decodeURIComponent(webRetryMatch[1]!); }
      catch { sendJson(response, 400, { error: "invalid task selector" }); return; }
      await this.retryWebTask(taskGuid, request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/direct/tasks") {
      this.listDirectTasks(url, response);
      return;
    }
    const directTaskMatch = /^\/api\/direct\/tasks\/([^/]+)$/.exec(url.pathname);
    if (directTaskMatch && request.method === "GET") {
      let taskId: string;
      try { taskId = decodeURIComponent(directTaskMatch[1]!); }
      catch { sendJson(response, 400, { error: "invalid Direct task id" }); return; }
      this.getDirectTask(taskId, url, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/aamp/tasks") {
      this.listAampTasks(url, response);
      return;
    }
    const aampTaskMatch = /^\/api\/aamp\/tasks\/([^/]+)$/.exec(url.pathname);
    if (aampTaskMatch && request.method === "GET") {
      this.getAampTask(decodeURIComponent(aampTaskMatch[1]), response);
      return;
    }
    const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname);
    if (taskMatch) {
      const taskGuid = decodeURIComponent(taskMatch[1]);
      if (request.method === "GET") {
        this.getTask(taskGuid, response);
        return;
      }
      if (request.method === "POST") {
        await this.mutateTask(taskGuid, request, response);
        return;
      }
    }
    if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
      await this.serveAsset(url.pathname, response);
      return;
    }
    if (request.method !== "GET" && request.method !== "POST" && request.method !== "PUT" && request.method !== "PATCH" && request.method !== "DELETE") {
      response.setHeader("Allow", "GET, POST, PUT, PATCH, DELETE");
      sendJson(response, 405, { error: "method not allowed" });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  }

  private trackNativeSshApiRequest(request: IncomingMessage, response: ServerResponse, pathname: string): void {
    const logger = this.options.logger;
    if (!logger || !["android-native-ssh", "ios-native-ssh"].includes(String(request.headers["x-bridge-client"] ?? ""))) return;
    const route = nativeSshLogRoute(pathname);
    if (!route) return;
    const started = Date.now();
    let logged = false;
    const log = (completed: boolean) => {
      if (logged) return;
      logged = true;
      try {
        logger.info("android native ssh api", {
          ...route,
          method: ["GET", "POST", "PUT", "DELETE"].includes(request.method ?? "") ? request.method : "OTHER",
          status: response.headersSent ? response.statusCode : null,
          completed,
          durationMs: Date.now() - started,
        });
      } catch { /* Diagnostics must not disrupt a request. */ }
    };
    response.once("finish", () => log(true));
    response.once("close", () => log(response.writableFinished));
  }

  private async claimPairing(request: IncomingMessage, response: ServerResponse, mobile = false): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    // The initial claim cannot have an Action Token yet; the one-time code is
    // its credential, but a browser must still claim it from the same origin.
    if (request.headers.origin && !(mobile && isNativeAppOrigin(request.headers.origin)) && !this.isSameOriginAction(request.headers.origin, request)) {
      sendJson(response, 403, { error: "cross-origin action rejected" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request" });
      return;
    }
    if (typeof body.code !== "string" || !body.code.trim()) {
      sendJson(response, 400, { error: "pairing code is required" });
      return;
    }
    try {
      if (mobile) {
        sendJson(response, 200, this.auth.claimMobilePairing(request, body.code));
        return;
      }
      const token = this.auth.claimPairing(request, body.code);
      this.auth.setSessionCookie(request, response, token);
      sendJson(response, 200, { ok: true });
    } catch (error) {
      if (error instanceof PairingRateLimitError) {
        response.setHeader("Retry-After", String(error.retryAfterSeconds));
        sendJson(response, 429, { error: "too many pairing attempts" });
        return;
      }
      sendJson(response, 403, { error: error instanceof Error ? error.message : "pairing failed" });
    }
  }

  private async downloadMobileApk(revision: string, response: ServerResponse): Promise<void> {
    const artifact = await this.mobileApks.revision(revision);
    if (!artifact) {
      sendJson(response, 404, { error: "Android APK is not available." });
      return;
    }
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Type", "application/vnd.android.package-archive");
    response.setHeader("Content-Length", String(artifact.metadata.size));
    response.setHeader("Content-Disposition", 'attachment; filename="bridge-update.apk"');
    response.statusCode = 200;
    const stream = createReadStream(artifact.path);
    stream.once("error", (error) => response.destroy(error));
    stream.pipe(response);
  }

  private mobileWebReleaseDirectory(): string {
    return resolve(this.options.mobileWebReleaseDirectory ?? process.env.BRIDGE_WEB_RELEASE_DIR
      ?? join(resolveBridgeDataRoot(import.meta.url), "runtime/mobile-web-updates"));
  }

  private managedMobileApkStore(app: StoredMobileApp): MobileApkStore {
    if (!app.android) throw new Error("该 App 未配置 Android APK。");
    return new MobileApkStore(app.android.apk_path, app.android.snapshot_directory, {
      expectedPackageName: app.android.package_name,
      downloadPath: `/api/mobile/apps/${encodeURIComponent(app.id)}/android/download`,
    });
  }

  // Settings polls only the Web job. Do not snapshot APKs or enumerate USB devices here.
  private async mobileWebAppPayload(app: StoredMobileApp) {
    const web = await this.mobileWebBuild.status(app);
    const { id, name, enabled } = app;
    return { app: { id, name, enabled }, web: web && {
      available: web.available, state: web.state, unavailableReason: web.unavailableReason,
      message: web.message, startedAt: web.startedAt, latest: web.latest,
    } };
  }

  private async mobileAppPayload(app: StoredMobileApp): Promise<Record<string, unknown>> {
    const ios = app.ios ? {
      config: app.ios,
      testflight: this.mobileIosTestflight.status(toIosTestflightApp(app)),
      deviceInstall: this.mobileIosDeviceInstall.status(app),
    } : null;
    let android: Record<string, unknown> | null = null;
    if (app.android) {
      const build = this.mobileAndroidBuild.status(app);
      const key = JSON.stringify([app.android.package_name, app.android.apk_path, app.android.snapshot_directory]);
      const cached = this.managedMobileApkCache.get(app.id);
      let artifact: { key: string; latest: MobileApkMetadata | null; error: string | null };
      if (build.state === "running" && cached?.key === key) {
        // Gradle may remove or replace the output while building. Keep the last
        // immutable snapshot available and avoid copying the APK on every poll.
        artifact = cached;
      } else {
        try {
          artifact = { key, latest: await this.managedMobileApkStore(app).latest(), error: null };
        } catch (error) {
          this.options.logger?.warn("managed Android APK metadata is unavailable", { appId: app.id, error: error instanceof Error ? error.message : String(error) });
          artifact = { key, latest: null, error: "APK 文件或 output-metadata.json 不可用，请检查 App 配置。" };
        }
        this.managedMobileApkCache.set(app.id, artifact);
      }
      android = { config: app.android, build, latest: artifact.latest, error: artifact.error };
    }
    return { app, ios, android, web: await this.mobileWebBuild.status(app) };
  }

  private async downloadManagedMobileApk(app: StoredMobileApp, revision: string, response: ServerResponse): Promise<void> {
    if (!app.android) { sendJson(response, 404, { error: "Android App 不存在或未配置 APK。" }); return; }
    const artifact = await this.managedMobileApkStore(app).revision(revision);
    if (!artifact) { sendJson(response, 404, { error: "Android APK is not available." }); return; }
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Type", "application/vnd.android.package-archive");
    response.setHeader("Content-Length", String(artifact.metadata.size));
    response.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(app.name)}.apk"`);
    response.statusCode = 200;
    const stream = createReadStream(artifact.path);
    stream.once("error", (error) => response.destroy(error));
    stream.pipe(response);
  }

  private requireAuthorization(
    request: IncomingMessage,
    response: ServerResponse,
    allowUnauthenticated = false,
  ): boolean {
    if (allowUnauthenticated) return true;
    if (this.auth.isAuthorized(request)) {
      this.auth.refreshSessionCookie(request, response);
      return true;
    }
    sendJson(response, 401, { error: "pairing required" });
    return false;
  }

  private personalDesk(): PersonalService {
    if (!this.personal) {
      const path = this.options.databasePath;
      if (!path && !this.options.personal) throw new DeskError("缺少工作台存储目录。", 503);
      this.personal = this.options.personal ?? new PersonalService(personalPath(path!), mailConnector,
        personalAgent(() => this.options.codexHistory?.listHomes() ?? [], this.options.linkToolProxy));
      this.personal.start();
    }
    return this.personal;
  }

  private async handlePersonal(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    try {
      let device = this.auth.currentDeviceId(request);
      const authorized = this.auth.connectionAuthorization(request);
      // Local pairing bypass cannot give every browser on the Mac the same mail grant.
      if (!device && this.auth.isLocalRequest(request) && authorized()) {
        const saved = request.headers.cookie?.match(/(?:^|;\s*)bridge_personal=([a-f0-9-]{36})(?:;|$)/)?.[1];
        const token = saved || randomUUID();
        if (!saved) response.appendHeader("Set-Cookie", "bridge_personal=" + token + "; Path=/api/personal; HttpOnly; SameSite=Strict; Max-Age=31536000");
        device = "local-" + createHash("sha256").update(token).digest("hex");
      }
      if (!device || !authorized()) throw new DeskError("请重新配对设备。", 401);
      const ctx = { device, authorized, devices: (this.auth.listDevices(request) ?? []).filter(d => !d.current)
        .map(d => ({ id: d.sessionId, label: d.deviceName })) };
      const service = this.personalDesk();
      if (url.pathname === "/api/personal/due") {
        sendJson(response, 200, { due: service.reminders(ctx) });
        return;
      }
      const result = request.method === "GET" ? service.view(ctx, url.searchParams.get("includeTasks") === "0" ? [] : this.options.db.queryTasks({
        states: ["WAITING_REVIEW", "FAILED", "RUNNING", "BLOCKED_CONFIG"], limit: 6,
      }).items.map(t => ({
        id: t.task_guid, project: t.project_key, state: t.state, updated: t.updated_at,
        title: (parseTaskInput(t.input_text)?.summary || t.project_key).slice(0, 160),
      }))) : await service.request(ctx, await readJsonBody(request));
      if (!authorized()) throw new DeskError("设备授权已失效。", 401);
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, error instanceof DeskError ? error.status : 400,
        { error: error instanceof DeskError ? error.message : "工作台操作失败，请检查连接或授权。" });
    }
  }

  private listTasks(url: URL, response: ServerResponse): void {
    const rawStates = url.searchParams.getAll("state")
      .flatMap((value) => value.split(","))
      .filter(Boolean);
    const states = rawStates.filter(isTaskState);
    if (states.length !== rawStates.length) {
      sendJson(response, 400, { error: "invalid task state" });
      return;
    }
    const limit = parseInteger(url.searchParams.get("limit"), 50, 1, 200);
    const offset = parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
    if (limit === null || offset === null) {
      sendJson(response, 400, { error: "invalid pagination" });
      return;
    }
    const result = this.options.db.queryTasks({
      states,
      projectKey: cleanParam(url.searchParams.get("project")),
      mode: cleanParam(url.searchParams.get("mode")),
      search: cleanParam(url.searchParams.get("q")),
      limit,
      offset,
    });
    sendJson(response, 200, {
      items: result.items.map((task) => ({
        ...task,
        input: parseTaskInput(task.input_text),
        latest_run: this.options.db.getLatestRun(task.task_guid),
      })),
      total: result.total,
      limit,
      offset,
      filters: {
        states: TASK_STATES,
        projects: this.options.db.listAvailableProjects().map((project) => project.name),
        modes: this.options.modes,
      },
    });
  }

  private listTaskPanel(url: URL, response: ServerResponse): void {
    const rawStates = url.searchParams.getAll("state")
      .flatMap((value) => value.split(","))
      .filter(Boolean);
    const states = rawStates.filter((state) => state === "ATTENTION" || isTaskState(state) || DIRECT_TASK_STATUSES.includes(state as DirectTaskStatus) || isAampTaskStatus(state));
    if (states.length !== rawStates.length) {
      sendJson(response, 400, { error: "invalid task state" });
      return;
    }
    const limit = parseInteger(url.searchParams.get("limit"), 50, 1, 200);
    const offset = parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
    if (limit === null || offset === null) {
      sendJson(response, 400, { error: "invalid pagination" });
      return;
    }
    const source = url.searchParams.get("source") ?? "all";
    if (source !== "all" && source !== "desk" && source !== "direct" && source !== "aamp") {
      sendJson(response, 400, { error: "invalid task source" });
      return;
    }
    const result = this.options.db.queryTaskPanel({
      source,
      states,
      projectKey: cleanParam(url.searchParams.get("project")),
      mode: cleanParam(url.searchParams.get("mode")),
      search: cleanParam(url.searchParams.get("q")),
      limit,
      offset,
    });
    sendJson(response, 200, {
      items: result.items.map((entry) => entry.source === "direct"
        ? directTaskView(entry.task)
        : entry.source === "aamp"
          ? aampTaskView(entry.task)
          : {
          ...entry.task,
          source: "desk" as const,
          input: parseTaskInput(entry.task.input_text),
          latest_run: this.options.db.getLatestRun(entry.task.task_guid),
          latest_review: this.options.db.getLatestWebRunReview(entry.task.task_guid),
        }),
      total: result.total,
      limit,
      offset,
      filters: {
        states: ["ATTENTION", ...TASK_STATES, ...DIRECT_TASK_STATUSES.filter((state) => !TASK_STATES.includes(state as TaskState)), ...AAMP_TASK_STATUSES],
        projects: this.options.db.listAvailableProjects().map((project) => project.name),
        modes: this.options.modes,
      },
    });
  }

  private async listCodexThreads(url: URL, response: ServerResponse): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    const limit = parseInteger(url.searchParams.get("limit"), 50, 1, 200);
    const offset = parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
    if (limit === null || offset === null) {
      sendJson(response, 400, { error: "invalid Codex history pagination" });
      return;
    }
    try {
      const result = await history.listThreads({
        homeId: cleanParam(url.searchParams.get("home")),
        searchTerm: cleanParam(url.searchParams.get("q")),
        statuses: parseCodexHistoryStatuses(url.searchParams.getAll("status")),
        sourceKinds: parseCodexHistorySources(url.searchParams.getAll("source")),
        modelProviders: parseCodexHistoryValues(url.searchParams.getAll("provider")),
        cwd: parseCodexHistoryCwds(url.searchParams.getAll("cwd")),
        archived: parseCodexHistoryArchived(url.searchParams.get("archived")),
        sortKey: parseCodexHistorySortKey(url.searchParams.get("sort")),
        sortDirection: parseCodexHistorySortDirection(url.searchParams.get("direction")),
        limit,
        offset,
      });
      sendJson(response, 200, {
        generatedAt: new Date().toISOString(),
        dataSource: "codex-sqlite",
        ...result,
      });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid Codex history query" });
    }
  }

  private async updateCodexThreadHomePreference(
    encodedThreadId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    if (!this.requireActionAuthorization(request, response)) return;
    let threadId: string;
    let body: Record<string, unknown>;
    try {
      threadId = decodeURIComponent(encodedThreadId);
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request" });
      return;
    }
    const preferredHomeId = typeof body.preferredHomeId === "string" ? body.preferredHomeId.trim() : "";
    if (!threadId.trim() || !preferredHomeId) {
      sendJson(response, 400, { error: "threadId and preferredHomeId are required" });
      return;
    }
    try {
      sendJson(response, 200, history.setThreadHomePreference(threadId, preferredHomeId));
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "Codex Home preference could not be saved" });
    }
  }

  private async getCodexThread(
    homeId: string,
    threadId: string,
    url: URL,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    try {
      const includeTurns = url.searchParams.get("turns") !== "0";
      const updatedAtValue = url.searchParams.get("updatedAt");
      const updatedAt = updatedAtValue !== null && Number.isFinite(Number(updatedAtValue))
        ? Number(updatedAtValue)
        : undefined;
      const result = includeTurns && url.searchParams.get("view") === "summary"
        ? await history.readThreadSummary(homeId, threadId, updatedAt)
        : await history.readThread(homeId, threadId, includeTurns, updatedAt);
      sendJson(response, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message.startsWith("找不到 Codex home") ? 404 : 502, { error: message });
    }
  }

  private async getCodexThreadFilePreview(
    homeId: string,
    threadId: string,
    requestedPath: string,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }

    let workingDirectory: string | undefined;
    try {
      const detail = await history.readThread(homeId, threadId, false);
      workingDirectory = detail.thread.cwd;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message.startsWith("找不到 Codex home") ? 404 : 502, { error: message });
      return;
    }
    if (typeof workingDirectory !== "string" || !isAbsolute(workingDirectory)) {
      sendJson(response, 404, { error: "Codex thread working directory is unavailable" });
      return;
    }

    try {
      const rootPath = await realpath(workingDirectory);
      const relativePath = normalizeTaskRelativePath(requestedPath);
      if (!relativePath) throw new TaskFileRequestError(400, "Select a file to preview.");
      const candidatePath = resolve(rootPath, relativePath);
      if (!isTaskPathInside(rootPath, candidatePath)) {
        throw new TaskFileRequestError(400, "The requested path is outside the Codex thread directory.");
      }
      const absolutePath = await realpath(candidatePath);
      if (!isTaskPathInside(rootPath, absolutePath)) {
        throw new TaskFileRequestError(403, "The requested path is outside the Codex thread directory.");
      }
      const fileStat = await stat(absolutePath);
      if (!fileStat.isFile()) throw new TaskFileRequestError(400, "Select a file to preview.");
      const extension = extname(absolutePath).slice(1).toLowerCase();
      const imageContentType = taskImageContentType(extension);
      const isImage = imageContentType !== null;
      if (!isImage && !TASK_FILE_TEXT_EXTENSIONS.has(extension)) {
        throw new TaskFileRequestError(415, "This file type does not support preview.");
      }
      const sizeLimit = isImage ? 20 * 1024 * 1024 : 2 * 1024 * 1024;
      if (fileStat.size > sizeLimit) {
        throw new TaskFileRequestError(413, isImage ? "Images larger than 20 MiB cannot be previewed here." : "Text files larger than 2 MiB cannot be previewed here.");
      }
      const contents = await readFile(absolutePath);
      setSecurityHeaders(response);
      response.statusCode = 200;
      response.setHeader("Content-Type", imageContentType ?? "text/plain; charset=utf-8");
      response.setHeader("Content-Length", String(contents.length));
      response.setHeader("Content-Disposition", attachmentDisposition(basename(absolutePath), true));
      response.end(contents);
    } catch (error) {
      sendTaskFileError(response, error);
    }
  }

  private async uploadCodexHistoryAttachment(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      request.resume();
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    if (!this.requireActionAuthorization(request, response)) return;
    const fileNameHeader = request.headers["x-file-name"];
    if (typeof fileNameHeader !== "string") {
      request.resume();
      sendJson(response, 400, { error: "x-file-name is required" });
      return;
    }
    let fileName: string;
    try {
      fileName = decodeURIComponent(fileNameHeader);
    } catch {
      request.resume();
      sendJson(response, 400, { error: "invalid file name" });
      return;
    }
    const contentLength = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > CODEX_HISTORY_MAX_ATTACHMENT_BYTES) {
      request.resume();
      sendJson(response, 413, { error: "单个附件不能超过 25 MiB。" });
      return;
    }
    let data: Buffer;
    try {
      data = await readBinaryBody(request, CODEX_HISTORY_MAX_ATTACHMENT_BYTES);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message === "attachment exceeds size limit" ? 413 : 400, { error: message });
      return;
    }
    try {
      const attachment = await history.stageAttachment({
        fileName,
        mimeType: normalizeAttachmentMimeType(request.headers["content-type"]),
        data,
      });
      sendJson(response, 201, { attachment });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message.includes("25 MiB") ? 413 : 422, { error: message });
    }
  }

  private async deleteCodexHistoryAttachment(
    attachmentId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    if (!this.requireActionAuthorization(request, response)) return;
    if (!await history.deleteStagedAttachment(attachmentId)) {
      sendJson(response, 404, { error: "Codex history attachment not found or already in use" });
      return;
    }
    response.statusCode = 204;
    response.end();
  }

  private async getCodexThreadAttachment(
    homeId: string,
    threadId: string,
    runId: string,
    attachmentId: string,
    response: ServerResponse,
  ): Promise<void> {
    const attachment = this.options.codexHistory?.getRunAttachment(homeId, threadId, runId, attachmentId);
    if (!attachment) {
      sendJson(response, 404, { error: "Codex thread attachment not found or expired" });
      return;
    }
    let fileStat;
    try {
      fileStat = await stat(attachment.localPath);
    } catch {
      sendJson(response, 410, { error: "Codex thread attachment file is no longer available" });
      return;
    }
    setSecurityHeaders(response);
    response.statusCode = 200;
    response.setHeader("Content-Type", attachment.mimeType);
    response.setHeader("Content-Length", String(fileStat.size));
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Content-Disposition", attachmentDisposition(
      attachment.fileName,
      isPreviewableImage(attachment.mimeType),
    ));
    const stream = createReadStream(attachment.localPath);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  }

  private async getCodexThreadWriterStatus(
    homeId: string,
    threadId: string,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    try {
      sendJson(response, 200, await history.getWriterStatus(homeId, threadId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message.startsWith("找不到 Codex home") ? 404 : 502, { error: message });
    }
  }

  private async interruptCodexThreadMessage(
    homeId: string,
    threadId: string,
    runId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    if (!this.requireActionAuthorization(request, response)) return;
    const result = history.interruptMessage(homeId, threadId, runId);
    sendJson(response, result.ok ? 202 : 409, result);
  }

  private async sendCodexThreadMessage(
    homeId: string,
    threadId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    if (body.text !== undefined && typeof body.text !== "string") {
      sendJson(response, 400, { error: "text must be a string" });
      return;
    }
    if (body.model !== undefined && typeof body.model !== "string") {
      sendJson(response, 400, { error: "model must be a string" });
      return;
    }
    if (body.interactive !== undefined && typeof body.interactive !== "boolean") {
      sendJson(response, 400, { error: "interactive must be a boolean" });
      return;
    }
    if (body.reasoningEffort !== undefined
      && (typeof body.reasoningEffort !== "string"
        || !isCodexHistoryReasoningEffort(body.reasoningEffort))) {
      sendJson(response, 400, { error: "reasoningEffort is invalid" });
      return;
    }
    if (body.turnIndex !== undefined && (!Number.isSafeInteger(body.turnIndex) || Number(body.turnIndex) < 0)) {
      sendJson(response, 400, { error: "turnIndex must be a non-negative integer" });
      return;
    }
    if (body.idempotencyKey !== undefined
      && (typeof body.idempotencyKey !== "string" || body.idempotencyKey.trim().length < 1
        || body.idempotencyKey.length > 200)) {
      sendJson(response, 400, { error: "idempotencyKey must contain 1 to 200 characters" });
      return;
    }
    const attachmentIds = body.attachmentIds ?? [];
    if (!Array.isArray(attachmentIds) || attachmentIds.some((id) => typeof id !== "string")) {
      sendJson(response, 400, { error: "attachmentIds must be an array of strings" });
      return;
    }
    try {
      const result = await history.sendMessage(homeId, threadId, {
        text: typeof body.text === "string" ? body.text : "",
        attachmentIds: attachmentIds as string[],
        ...(typeof body.turnIndex === "number" ? { turnIndex: body.turnIndex } : {}),
        ...(typeof body.model === "string" ? { model: body.model } : {}),
        ...(typeof body.interactive === "boolean" ? { interactive: body.interactive } : {}),
        ...(typeof body.reasoningEffort === "string"
          ? { reasoningEffort: body.reasoningEffort }
          : {}),
        ...(typeof body.idempotencyKey === "string"
          ? { idempotencyKey: body.idempotencyKey.trim() }
          : {}),
      });
      sendJson(response, 202, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.startsWith("找不到 Codex home") ? 404
        : message.includes("正在处理") || message.includes("幂等") || message.includes("冲突") ? 409
          : 422;
      sendJson(response, status, { error: message });
    }
  }

  private async getCodexThreadUpdates(
    homeId: string,
    threadId: string,
    url: URL,
    response: ServerResponse,
  ): Promise<void> {
    const history = this.options.codexHistory;
    if (!history) {
      sendJson(response, 501, { error: "Codex history is not configured" });
      return;
    }
    const after = parseInteger(url.searchParams.get("after"), 0, 0, 1_000_000_000);
    if (after === null) {
      sendJson(response, 400, { error: "invalid Codex update cursor" });
      return;
    }
    try {
      const result = await history.getMessageUpdates(
        homeId,
        threadId,
        cleanParam(url.searchParams.get("runId")),
        after,
      );
      sendJson(response, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 404, { error: message });
    }
  }

  private listDirectTasks(url: URL, response: ServerResponse): void {
    const status = url.searchParams.get("status") || "";
    if (status && !DIRECT_TASK_STATUSES.includes(status as DirectTaskStatus)) {
      sendJson(response, 400, { error: "invalid Direct task status" });
      return;
    }
    const page = this.directPage(url, response);
    if (!page) return;
    const result = this.options.db.listBridgeTasks({
      statuses: status ? [status as DirectTaskStatus] : undefined,
      search: url.searchParams.get("q")?.trim().slice(0, 500), ...page,
    });
    sendJson(response, 200, { ...result, ...page, items: result.items.map(directTaskView) });
  }

  private getDirectTask(taskId: string, url: URL, response: ServerResponse): void {
    const page = this.directPage(url, response);
    if (!page) return;
    const eventsParam = url.searchParams.get("events");
    if (eventsParam !== null && eventsParam !== "0" && eventsParam !== "1") {
      sendJson(response, 400, { error: "invalid events option" });
      return;
    }
    const task = this.options.db.getBridgeTask(taskId);
    if (!task) {
      sendJson(response, 404, { error: "Direct task not found" });
      return;
    }
    const related = this.options.db.readBridgeTaskPage(taskId, page.limit, page.offset, eventsParam !== "0");
    const inbound = this.options.db.getInboundEvent(task.source_event_id);
    sendJson(response, 200, {
      task: directTaskView(task), ...page,
      can_followup: Boolean(this.options.actions?.appendDirectFollowup && task.thread_id && task.status !== "CANCEL_REQUESTED"),
      inbound: inbound ? { event_type: inbound.event_type, received_at: inbound.received_at, processed_at: inbound.processed_at } : null,
      followups: related.followups,
      attachments: { ...related.attachments, items: related.attachments.items.map((attachment) => ({
        attachment_id: attachment.attachment_id, followup_id: attachment.followup_id,
        file_name: attachment.file_name, type: attachment.type, status: attachment.status, error: attachment.error,
      })) },
      events: { ...related.events, items: related.events.items.map((event) => ({
        id: event.id, event_type: event.event_type, created_at: event.created_at,
      })) },
    });
  }

  private directPage(url: URL, response: ServerResponse): { limit: number; offset: number } | null {
    const limit = Number(url.searchParams.get("limit") ?? 30);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
      sendJson(response, 400, { error: "limit must be 1..100 and offset a non-negative integer" });
      return null;
    }
    return { limit, offset };
  }

  private async createTask(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const create = this.options.actions?.createTask;
    if (!create) {
      sendJson(response, 501, { error: "task creation is not configured" });
      return;
    }
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    if (typeof body.projectKey !== "string" || typeof body.description !== "string" || !body.description.trim()) {
      sendJson(response, 400, { error: "projectKey and non-empty description are required" });
      return;
    }
    if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string"
      || !body.idempotencyKey.trim() || body.idempotencyKey.length > 200)) {
      sendJson(response, 400, { error: "idempotencyKey must contain 1 to 200 characters" });
      return;
    }
    if (body.summary !== undefined && typeof body.summary !== "string") {
      sendJson(response, 400, { error: "summary must be a string" });
      return;
    }
    if (body.mode !== undefined && typeof body.mode !== "string") {
      sendJson(response, 400, { error: "mode must be a string" });
      return;
    }
    if (body.createWorktree !== undefined && typeof body.createWorktree !== "boolean") {
      sendJson(response, 400, { error: "createWorktree must be a boolean" });
      return;
    }
    if ("executionBackend" in body || "tmuxSessionId" in body) {
      sendJson(response, 400, { error: "task execution target selection is no longer supported" });
      return;
    }
    const attachmentIds = body.attachmentIds ?? [];
    if (!Array.isArray(attachmentIds)
      || attachmentIds.length > MAX_TASK_ATTACHMENTS
      || attachmentIds.some((attachmentId) => typeof attachmentId !== "string")
      || new Set(attachmentIds).size !== attachmentIds.length) {
      sendJson(response, 400, { error: "attachmentIds must contain up to 10 unique ids" });
      return;
    }
    try {
      const input: WebTaskSubmission = {
        idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
        summary: typeof body.summary === "string" ? body.summary : undefined,
        description: body.description,
        projectKey: body.projectKey,
        mode: typeof body.mode === "string" ? body.mode : undefined,
        attachmentIds: attachmentIds as string[],
        createWorktree: body.createWorktree === true,
      };
      const task = await create(input);
      sendJson(response, 201, {
        task: { ...task, input: parseTaskInput(task.input_text) },
        latest_run: this.options.db.getLatestRun(task.task_guid),
      });
    } catch (error) {
      sendJson(response, error instanceof WebTaskSubmissionConflictError ? 409 : 422,
        { error: error instanceof Error ? error.message : "task creation failed" });
    }
  }

  private async uploadTaskAttachment(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    const fileNameHeader = request.headers["x-file-name"];
    if (typeof fileNameHeader !== "string") {
      request.resume();
      sendJson(response, 400, { error: "x-file-name is required" });
      return;
    }
    let decodedFileName: string;
    try {
      decodedFileName = decodeURIComponent(fileNameHeader);
    } catch {
      request.resume();
      sendJson(response, 400, { error: "invalid file name" });
      return;
    }
    const fileName = sanitizeAttachmentFileName(decodedFileName);
    if (!fileName) {
      request.resume();
      sendJson(response, 400, { error: "invalid file name" });
      return;
    }
    const contentLength = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_TASK_ATTACHMENT_BYTES) {
      request.resume();
      sendJson(response, 413, { error: "单个附件不能超过 25 MiB。" });
      return;
    }
    let data: Buffer;
    try {
      data = await readBinaryBody(request, MAX_TASK_ATTACHMENT_BYTES);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, message === "attachment exceeds size limit" ? 413 : 400, { error: message });
      return;
    }
    if (data.length === 0) {
      sendJson(response, 400, { error: "附件不能为空。" });
      return;
    }

    await this.cleanupExpiredStagedAttachments();
    if (this.options.db.countStagedWebTaskAttachments() >= MAX_STAGED_TASK_ATTACHMENTS) {
      sendJson(response, 429, { error: "待提交附件过多，请先提交或移除旧附件。" });
      return;
    }
    if (this.options.db.stagedWebTaskAttachmentBytes() + data.length > MAX_STAGED_TASK_ATTACHMENT_BYTES) {
      sendJson(response, 429, { error: "待提交附件总容量超过 100 MiB，请先提交或移除旧附件。" });
      return;
    }

    const attachmentId = randomUUID();
    const mimeType = normalizeAttachmentMimeType(request.headers["content-type"]);
    const localPath = join(this.taskAttachmentsDirectory, `${attachmentId}${attachmentFileExtension(fileName, mimeType)}`);
    const temporaryPath = `${localPath}.tmp`;
    try {
      await mkdir(this.taskAttachmentsDirectory, { recursive: true, mode: 0o700 });
      await writeFile(temporaryPath, data, { mode: 0o600, flag: "wx" });
      await rename(temporaryPath, localPath);
      const attachment = this.options.db.createStagedWebTaskAttachment({
        attachmentId,
        fileName,
        mimeType,
        sizeBytes: data.length,
        localPath,
      });
      sendJson(response, 201, { attachment: publicWebTaskAttachment(attachment) });
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      await unlink(localPath).catch(() => undefined);
      sendJson(response, 500, { error: error instanceof Error ? error.message : "附件保存失败。" });
    }
  }

  private async deleteStagedTaskAttachment(
    attachmentId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    const attachment = this.options.db.deleteStagedWebTaskAttachment(attachmentId);
    if (!attachment) {
      sendJson(response, 404, { error: "staged attachment not found" });
      return;
    }
    await unlink(attachment.local_path).catch(() => undefined);
    response.statusCode = 204;
    response.end();
  }

  private async getTaskAttachment(
    taskGuid: string,
    attachmentId: string,
    response: ServerResponse,
  ): Promise<void> {
    const attachment = this.options.db.getWebTaskAttachment(taskGuid, attachmentId);
    if (!attachment) {
      sendJson(response, 404, { error: "task attachment not found" });
      return;
    }
    let fileStat;
    try {
      fileStat = await stat(attachment.local_path);
    } catch {
      sendJson(response, 410, { error: "attachment file is no longer available" });
      return;
    }
    setSecurityHeaders(response);
    response.statusCode = 200;
    response.setHeader("Content-Type", attachment.mime_type);
    response.setHeader("Content-Length", String(fileStat.size));
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Content-Disposition", attachmentDisposition(
      attachment.file_name,
      isPreviewableImage(attachment.mime_type),
    ));
    const stream = createReadStream(attachment.local_path);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  }

  private async getTaskFileContext(taskGuid: string, requestedPath: string): Promise<TaskFileContext> {
    const task = this.options.db.getTask(taskGuid);
    if (!task) throw new TaskFileRequestError(404, "task not found");
    if (!this.options.db.getProject(task.project_key) || !task.repo || !isAbsolute(task.repo)) {
      throw new TaskFileRequestError(404, "task working directory is unavailable");
    }

    const workspace = task.origin === "web" ? this.options.db.getTaskWorkspace(taskGuid) : null;
    const rootPath = workspace
      ? await verifyTaskWorkspace(workspace).catch(() => {
        throw new TaskFileRequestError(404, "task working directory is unavailable");
      })
      : await realpath(task.repo).catch(() => {
        throw new TaskFileRequestError(404, "task working directory is unavailable");
      });
    const relativePath = normalizeTaskRelativePath(requestedPath);
    const candidatePath = resolve(rootPath, relativePath);
    if (!isTaskPathInside(rootPath, candidatePath)) {
      throw new TaskFileRequestError(400, "The requested path is outside the task directory.");
    }
    const absolutePath = await realpath(candidatePath);
    if (!isTaskPathInside(rootPath, absolutePath)) {
      throw new TaskFileRequestError(403, "The requested path is outside the task directory.");
    }
    return {
      rootPath,
      absolutePath,
      path: relative(rootPath, absolutePath).split(sep).join("/"),
    };
  }

  private async listTaskFiles(taskGuid: string, requestedPath: string, response: ServerResponse): Promise<void> {
    try {
      const context = await this.getTaskFileContext(taskGuid, requestedPath);
      if (!(await stat(context.absolutePath)).isDirectory()) {
        throw new TaskFileRequestError(400, "The selected path is not a directory.");
      }
      const names = await readdir(context.absolutePath);
      const entries: Array<{ name: string; type: "directory" | "file"; size: number; modifiedAt: number }> = [];
      for (const name of names.slice(0, 2_000)) {
        const entryStat = await lstat(join(context.absolutePath, name)).catch(() => null);
        if (!entryStat || entryStat.isSymbolicLink()) continue;
        if (entryStat.isDirectory()) {
          entries.push({ name, type: "directory", size: 0, modifiedAt: entryStat.mtimeMs });
        } else if (entryStat.isFile()) {
          entries.push({ name, type: "file", size: entryStat.size, modifiedAt: entryStat.mtimeMs });
        }
      }
      entries.sort((left, right) => Number(right.type === "directory") - Number(left.type === "directory")
        || left.name.localeCompare(right.name));
      sendJson(response, 200, {
        root: context.rootPath,
        path: context.path,
        entries,
      });
    } catch (error) {
      sendTaskFileError(response, error);
    }
  }

  private async previewTaskFile(taskGuid: string, requestedPath: string, response: ServerResponse): Promise<void> {
    try {
      const context = await this.getTaskFileContext(taskGuid, requestedPath);
      const fileStat = await stat(context.absolutePath);
      if (!fileStat.isFile()) throw new TaskFileRequestError(400, "Select a file to preview.");
      const extension = extname(context.absolutePath).slice(1).toLowerCase();
      const imageContentType = taskImageContentType(extension);
      const isImage = imageContentType !== null;
      if (!isImage && !TASK_FILE_TEXT_EXTENSIONS.has(extension)) {
        throw new TaskFileRequestError(415, "This file type does not support preview.");
      }
      const sizeLimit = isImage ? 20 * 1024 * 1024 : 2 * 1024 * 1024;
      if (fileStat.size > sizeLimit) {
        throw new TaskFileRequestError(413, isImage ? "Images larger than 20 MiB must be downloaded." : "Text files larger than 2 MiB must be downloaded.");
      }
      const contents = await readFile(context.absolutePath);
      setSecurityHeaders(response);
      response.statusCode = 200;
      response.setHeader("Content-Type", imageContentType ?? "text/plain; charset=utf-8");
      response.setHeader("Content-Length", String(contents.length));
      response.setHeader("Content-Disposition", attachmentDisposition(basename(context.absolutePath), true));
      response.end(contents);
    } catch (error) {
      sendTaskFileError(response, error);
    }
  }

  private async downloadTaskFile(taskGuid: string, requestedPath: string, response: ServerResponse): Promise<void> {
    try {
      const context = await this.getTaskFileContext(taskGuid, requestedPath);
      const fileStat = await stat(context.absolutePath);
      if (!fileStat.isFile()) throw new TaskFileRequestError(400, "Select a file to download.");
      setSecurityHeaders(response);
      response.statusCode = 200;
      response.setHeader("Content-Type", "application/octet-stream");
      response.setHeader("Content-Length", String(fileStat.size));
      response.setHeader("Content-Disposition", attachmentDisposition(basename(context.absolutePath), false));
      const stream = createReadStream(context.absolutePath);
      stream.on("error", () => {
        if (!response.headersSent) sendJson(response, 404, { error: "File is no longer available." });
        else response.destroy();
      });
      stream.pipe(response);
    } catch (error) {
      sendTaskFileError(response, error);
    }
  }

  private async cleanupExpiredStagedAttachments(): Promise<void> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const expired = this.options.db.deleteExpiredStagedWebTaskAttachments(cutoff);
    await Promise.all(expired.map((attachment) => unlink(attachment.local_path).catch(() => undefined)));
  }

  private getTask(taskGuid: string, response: ServerResponse): void {
    const task = this.options.db.getTask(taskGuid);
    if (!task) {
      sendJson(response, 404, { error: "task not found" });
      return;
    }
    const workspace = task.origin === "web" ? this.options.db.getTaskWorkspace(taskGuid) : null;
    const workspaceAcceptsFollowup = !workspace || (!workspace.followups_closed_at && workspace.status !== "removed");
    sendJson(response, 200, {
      task: { ...task, input: parseTaskInput(task.input_text) },
      can_followup: task.origin === "web"
        ? Boolean(this.options.actions?.appendWebFollowup && workspaceAcceptsFollowup && task.state !== "RUNNING" && task.state !== "QUEUED")
        : Boolean(this.options.actions?.appendFeedback),
      can_retry: task.origin === "web" && (task.state === "FAILED" || task.state === "CANCELED")
        && workspaceAcceptsFollowup
        && Boolean(this.options.actions?.retryWebTask),
      workspace,
      can_archive_workspace: Boolean(workspace && !workspace.followups_closed_at && workspace.status !== "removed"
        && task.state !== "RUNNING" && task.state !== "QUEUED"),
      runs: this.options.db.listRunsForTask(taskGuid).map((run) => ({
        ...run,
        events: this.options.db.listRunEvents(run.run_id),
      })),
      attachments: this.options.db.listWebTaskAttachments(taskGuid).map(publicWebTaskAttachment),
      outbox: this.options.db.listOutboxForTask(taskGuid),
      reviews: task.origin === "web" ? this.options.db.listWebRunReviews(taskGuid) : [],
      workspace_snapshots: task.origin === "web" ? this.options.db.listRunWorkspaceSnapshots(taskGuid) : [],
    });
  }

  private async saveWebRunReview(taskGuid: string, runId: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try { body = await readJsonBody(request); }
    catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" }); return; }
    if (body.decision !== "accepted" && body.decision !== "changes_requested") {
      sendJson(response, 400, { error: "decision must be accepted or changes_requested" });
      return;
    }
    if (body.note !== undefined && typeof body.note !== "string") {
      sendJson(response, 400, { error: "note must be text" });
      return;
    }
    try {
      const review = this.options.db.saveWebRunReview(taskGuid, runId, body.decision, body.note ?? "");
      sendJson(response, 200, { review });
    } catch (error) {
      const message = error instanceof Error ? error.message : "could not save review";
      sendJson(response, message.includes("不存在") ? 404 : message.includes("1000") ? 400 : 409, { error: message });
    }
  }

  private async retryWebTask(taskGuid: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    if (!this.options.actions?.retryWebTask) { sendJson(response, 501, { error: "Web 任务重试当前不可用" }); return; }
    let body: Record<string, unknown>;
    try { body = await readJsonBody(request); }
    catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" }); return; }
    const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    if (!key || key.length > 200) { sendJson(response, 400, { error: "idempotencyKey must contain 1 to 200 characters" }); return; }
    try {
      const task = await this.options.actions.retryWebTask(taskGuid, key);
      sendJson(response, 200, { task: { ...task, input: parseTaskInput(task.input_text) }, latest_run: this.options.db.getLatestRun(taskGuid) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "could not retry task";
      sendJson(response, error instanceof WebTaskSubmissionConflictError ? 409 : 422, { error: message });
    }
  }

  private async appendTaskPanelFollowup(
    source: "desk" | "direct", taskId: string, request: IncomingMessage, response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try { body = await readJsonBody(request); }
    catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request" }); return; }
    const details = typeof body.text === "string" ? body.text.trim() : "";
    const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    if (!details || details.length > 2000 || !key || key.length > 200) {
      sendJson(response, 400, { error: "text and idempotencyKey are required; text is limited to 2000 characters" });
      return;
    }
    try {
      if (source === "direct") {
        if (!this.options.actions?.appendDirectFollowup) { sendJson(response, 501, { error: "Direct 续问当前不可用" }); return; }
        const task = await this.options.actions.appendDirectFollowup(taskId, details, key);
        sendJson(response, 200, { ok: true, state: task.status });
        return;
      }
      const task = this.options.db.getTask(taskId);
      if (!task) { sendJson(response, 404, { error: "task not found" }); return; }
      if (task.origin === "web") {
        if (!this.options.actions?.appendWebFollowup) { sendJson(response, 501, { error: "Bridge 续问当前不可用" }); return; }
        const updated = await this.options.actions.appendWebFollowup(taskId, details, key);
        sendJson(response, 200, { ok: true, state: updated.state });
      } else {
        if (!this.options.actions?.appendFeedback) { sendJson(response, 501, { error: "飞书任务续问当前不可用" }); return; }
        const result = await this.options.actions.appendFeedback(taskId, details);
        sendJson(response, result.ok ? 200 : 409, result);
      }
    } catch (error) {
      sendJson(response, error instanceof WebTaskSubmissionConflictError ? 409 : 422,
        { error: error instanceof Error ? error.message : "追加信息失败" });
    }
  }

  private backupRootPath(): string {
    if (!this.options.backupRoot || !this.options.databasePath) {
      throw new Error("系统备份未配置");
    }
    return resolve(this.options.backupRoot);
  }

  private async ensureBackupDirectory(path: string, create: boolean): Promise<boolean> {
    const requested = resolve(path);
    let info = await lstat(requested).catch(() => null);
    if (!info && create) {
      await mkdir(requested, { recursive: true, mode: 0o700 });
      info = await lstat(requested).catch(() => null);
    }
    if (!info) return false;
    if (info.isSymbolicLink() || !info.isDirectory() || await realpath(requested) !== requested) {
      throw new Error("备份目录必须是本机目录，不能是符号链接");
    }
    return true;
  }

  private async listSystemBackups(response: ServerResponse): Promise<void> {
    try {
      const root = this.backupRootPath();
      if (!await this.ensureBackupDirectory(root, false)) {
        sendJson(response, 200, { backups: [], restoreDirectory: "restores/", schedule: bridgeBackupSchedule() });
        return;
      }
      const entries = await listBridgeBackups(root);
      sendJson(response, 200, {
        backups: entries.map((entry) => entry.status === "metadata"
          ? { backupId: basename(entry.backupDirectory), status: entry.status, metadata: publicBackupMetadata(entry.metadata) }
          : { backupId: basename(entry.backupDirectory), status: entry.status, error: "无法读取此备份的清单" }),
        restoreDirectory: "restores/",
        schedule: bridgeBackupSchedule(),
      });
    } catch (error) {
      this.logBackupFailure("list", error);
      sendJson(response, 503, { error: "无法读取备份列表，请检查备份目录状态" });
    }
  }

  private async createSystemBackup(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    try {
      const root = this.backupRootPath();
      await this.ensureBackupDirectory(root, true);
      const backupId = `backup-${new Date().toISOString().replaceAll(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`;
      await createBridgeBackup({
        databasePath: this.options.databasePath!,
        outputDirectory: join(root, backupId),
      });
      const metadata = await inspectBridgeBackupMetadata(join(root, backupId));
      sendJson(response, 201, {
        backup: {
          backupId,
          status: "metadata",
          metadata: publicBackupMetadata(metadata),
        },
      });
    } catch (error) {
      this.logBackupFailure("create", error);
      sendJson(response, 422, { error: this.publicBackupError(error) });
    }
  }

  private async runSystemBackupAction(
    backupId: string,
    action: "verify" | "check-upgrade" | "restore",
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    if (!isSafeBackupId(backupId)) {
      sendJson(response, 400, { error: "无效的备份标识" });
      return;
    }
    try {
      const root = this.backupRootPath();
      await this.ensureBackupDirectory(root, false);
      const backupDirectory = join(root, backupId);
      if (action === "verify") {
        const verification = await verifyBridgeBackup(backupDirectory);
        sendJson(response, 200, { backupId, verification: publicBackupMetadata(verification) });
        return;
      }
      if (action === "check-upgrade") {
        const compatibility = await checkBridgeBackupUpgradeCompatibility(backupDirectory);
        sendJson(response, 200, {
          backupId,
          verification: publicBackupMetadata(compatibility.verification),
          compatibility: {
            sourceProgramVersion: compatibility.sourceProgramVersion,
            targetProgramVersion: compatibility.targetProgramVersion,
            sourceSchemaFingerprint: compatibility.sourceSchemaFingerprint,
            migratedSchemaFingerprint: compatibility.migratedSchemaFingerprint,
            compatible: compatibility.compatible,
          },
        });
        return;
      }

      const restoreRoot = join(root, "restores");
      await this.ensureBackupDirectory(restoreRoot, true);
      const restoreId = `restore-${new Date().toISOString().replaceAll(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`;
      const restored = await restoreBridgeBackup({
        backupDirectory,
        outputDirectory: join(restoreRoot, restoreId),
      });
      sendJson(response, 201, {
        verification: publicBackupMetadata(restored.verification),
        restore: {
          restoreId,
          location: `restores/${restoreId}/`,
          scope: restored.scope,
          attachmentCount: restored.attachmentCount,
          attachmentBytes: restored.attachmentBytes,
          schemaFingerprint: restored.schemaFingerprint,
        },
      });
    } catch (error) {
      this.logBackupFailure(action, error);
      sendJson(response, 422, { error: this.publicBackupError(error) });
    }
  }

  private publicBackupError(error: unknown): string {
    let message = error instanceof Error ? error.message : "备份操作失败";
    const privatePaths = [
      this.options.backupRoot,
      this.options.databasePath,
      ...(this.options.backupAttachmentRoots ? Object.values(this.options.backupAttachmentRoots).flat() : []),
    ].filter((value): value is string => Boolean(value));
    for (const path of privatePaths) message = message.replaceAll(path, "[Bridge 数据目录]");
    return message.slice(0, 500);
  }

  private logBackupFailure(action: string, error: unknown): void {
    this.options.logger?.warn("system backup operation failed", {
      action,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private getTaskPanelAampTask(taskId: string, response: ServerResponse): void {
    const task = this.options.db.getAampTask(taskId);
    if (!task) {
      sendJson(response, 404, { error: "AAMP task not found" });
      return;
    }
    sendJson(response, 200, { task: aampTaskView(task), can_followup: false });
  }

  private listAampTasks(url: URL, response: ServerResponse): void {
    const rawStatuses = url.searchParams.getAll("status")
      .flatMap((value) => value.split(","))
      .filter(Boolean);
    const statuses = rawStatuses.filter(isAampTaskStatus);
    if (statuses.length !== rawStatuses.length) {
      sendJson(response, 400, { error: "invalid AAMP task status" });
      return;
    }
    const limit = parseInteger(url.searchParams.get("limit"), 50, 1, 200);
    const offset = parseInteger(url.searchParams.get("offset"), 0, 0, 1_000_000);
    if (limit === null || offset === null) {
      sendJson(response, 400, { error: "invalid pagination" });
      return;
    }
    const result = this.options.db.listAampTasks({
      statuses,
      search: cleanParam(url.searchParams.get("q")),
      limit,
      offset,
    });
    sendJson(response, 200, {
      items: result.items,
      total: result.total,
      limit,
      offset,
      statuses: AAMP_TASK_STATUSES,
    });
  }

  private listProjects(): Array<StoredProject & { available: boolean }> {
    return this.options.db.listProjects().map((project) => ({
      ...project,
      available: this.options.db.getAvailableProject(project.name) !== null,
    }));
  }

  private async listTaskWorkspaces(response: ServerResponse): Promise<void> {
    let tmuxStatusKnown = true;
    let liveSessionPaths: Array<{ sessionId: string; currentPath: string }> = [];
    try {
      if (!this.options.tmuxDashboard) throw new Error("Tmux Dashboard API is unavailable");
      liveSessionPaths = await this.options.tmuxDashboard.getWorkspaceSessionSnapshot();
    } catch (error) {
      tmuxStatusKnown = false;
      this.options.logger?.warn("could not refresh tmux sessions before workspace inventory", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const records = this.options.db.listTaskWorkspaces();
    const managedPaths = new Set(records.map((workspace) => resolve(workspace.worktree_path)));
    const workspaces = await Promise.all(records.map(async (workspace) => {
      const task = this.options.db.getTask(workspace.task_guid);
      const inspection = await inspectTaskWorkspace(workspace);
      const linkedSessionIds = new Set(this.options.db.listTmuxSessionsForWorkspace(workspace.workspace_id)
        .filter((session) => !session.ended_at).map((session) => session.tmux_session_id));
      const canonicalWorktree = await realpath(workspace.worktree_path).catch(() => resolve(workspace.worktree_path));
      const paneMatches = liveSessionPaths
        .filter((session) => isTaskPathInside(canonicalWorktree, resolve(session.currentPath)))
        .map((session) => session.sessionId);
      const activeSessionIds = new Set([...linkedSessionIds, ...paneMatches]);
      const activeSessionCount = activeSessionIds.size;
      const activeTask = task?.state === "RUNNING" || task?.state === "QUEUED";
      const blockers: string[] = [];
      if (activeTask) blockers.push("任务仍在排队或执行");
      if (!workspace.followups_closed_at) blockers.push("任务仍允许续问；请先归档任务工作区");
      if (inspection.dirtyEntryCount > 0) blockers.push(`有 ${inspection.dirtyEntryCount} 项未提交改动`);
      if (activeSessionCount > 0) blockers.push(`有 ${activeSessionCount} 个关联或正在使用此目录的 tmux session`);
      if (!tmuxStatusKnown) blockers.push("当前无法确认 tmux session 是否仍活动");
      if (inspection.error && inspection.error !== "Git worktree list 中不存在此目录。") blockers.push(inspection.error);
      const missingFromGit = inspection.error === "Git worktree list 中不存在此目录。";
      const canRemoveDirectory = Boolean(
        workspace.status !== "removed"
        &&
        workspace.followups_closed_at
        && !activeTask
        && activeSessionCount === 0
        && tmuxStatusKnown
        && inspection.dirtyEntryCount === 0
        && (!inspection.error || missingFromGit),
      );
      const canDeleteBranch = canRemoveDirectory
        && inspection.remoteBranches.length === 0
        && (inspection.mergedIntoBase === true || inspection.commitsAheadOfBase === 0);
      const parsedInput = task ? parseTaskInput(task.input_text) : null;
      return {
        ...workspace,
        task_state: task?.state ?? null,
        task_summary: parsedInput?.summary ?? task?.task_guid ?? "任务记录不可用",
        active_session_count: activeSessionCount,
        inspection,
        blockers,
        can_remove_directory: canRemoveDirectory,
        can_delete_branch: canDeleteBranch,
      };
    }));

    const unmanaged: Array<{
      projectKey: string;
      path: string;
      branch: string | null;
      commit: string | null;
      prunable: boolean;
      inspection: Awaited<ReturnType<typeof inspectUnmanagedWorktree>>;
    }> = [];
    const seenUnmanagedPaths = new Set<string>();
    for (const project of this.options.db.listAvailableProjects()) {
      try {
        const root = await resolveGitRoot(project.path);
        for (const entry of await listGitWorktrees(root)) {
          const path = resolve(entry.path);
          if (path === root || managedPaths.has(path) || seenUnmanagedPaths.has(path)) continue;
          seenUnmanagedPaths.add(path);
          unmanaged.push({
            projectKey: project.name,
            path,
            branch: entry.branch,
            commit: entry.commit,
            prunable: entry.prunable,
            inspection: await inspectUnmanagedWorktree(root, entry),
          });
        }
      } catch (error) {
        this.options.logger?.warn("could not inspect Git worktrees for project inventory", {
          projectKey: project.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    sendJson(response, 200, { workspaces, unmanaged, tmuxStatusKnown });
  }

  private async archiveTaskWorkspace(workspaceId: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    try {
      const workspace = this.options.db.archiveTaskWorkspace(workspaceId);
      if (!workspace) { sendJson(response, 404, { error: "task workspace not found" }); return; }
      sendJson(response, 200, { workspace });
    } catch (error) {
      sendJson(response, error instanceof GitWorkspaceError ? error.statusCode : 409, {
        error: error instanceof Error ? error.message : "could not archive task workspace",
      });
    }
  }

  private async removeTaskWorkspace(workspaceId: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try { body = await readJsonBody(request); }
    catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" }); return; }
    if (body.deleteBranch !== undefined && typeof body.deleteBranch !== "boolean") {
      sendJson(response, 400, { error: "deleteBranch must be a boolean" });
      return;
    }
    const workspace = this.options.db.getTaskWorkspaceById(workspaceId);
    if (!workspace) { sendJson(response, 404, { error: "task workspace not found" }); return; }
    if (workspace.status === "removed") { sendJson(response, 200, { workspace, branchDeleted: false }); return; }
    const task = this.options.db.getTask(workspace.task_guid);
    if (!task) { sendJson(response, 409, { error: "task record is unavailable; workspace is retained" }); return; }
    if (task.state === "QUEUED" || task.state === "RUNNING") {
      sendJson(response, 409, { error: "任务仍在排队或执行，不能清理工作区。" });
      return;
    }
    if (!workspace.followups_closed_at) {
      sendJson(response, 409, { error: "请先在任务详情归档工作区并关闭后续续问。" });
      return;
    }
    try {
      if (!this.options.tmuxDashboard) throw new Error("Tmux Dashboard API is unavailable");
      const liveSessionPaths = await this.options.tmuxDashboard.getWorkspaceSessionSnapshot();
      const worktreePath = await realpath(workspace.worktree_path).catch(() => resolve(workspace.worktree_path));
      const paneMatches = liveSessionPaths.filter((item) => isTaskPathInside(worktreePath, resolve(item.currentPath)));
      const linkedSessionIds = new Set(this.options.db.listTmuxSessionsForWorkspace(workspaceId)
        .filter((session) => !session.ended_at).map((session) => session.tmux_session_id));
      const activeSessionIds = new Set([...linkedSessionIds, ...paneMatches.map((item) => item.sessionId)]);
      if (activeSessionIds.size > 0) {
        sendJson(response, 409, { error: `${activeSessionIds.size} 个 tmux session 仍关联或正在使用此工作区；请先显式结束它们。` });
        return;
      }
    } catch (error) {
      sendJson(response, 503, { error: `无法确认 tmux session 状态，工作区已保留：${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    try {
      const result = await removeTaskWorkspaceDirectory(workspace, { deleteBranch: body.deleteBranch === true });
      const updated = this.options.db.markTaskWorkspaceRemoved(workspaceId, result.branchError);
      sendJson(response, 200, { workspace: updated, branchDeleted: result.branchDeleted, branchError: result.branchError ?? null });
    } catch (error) {
      sendJson(response, error instanceof GitWorkspaceError ? error.statusCode : 409, {
        error: error instanceof Error ? error.message : "could not remove task workspace",
      });
    }
  }

  private sendShortcutConfig(response: ServerResponse): void {
    const config = this.options.db.getShortcutConfig();
    sendJson(response, 200, {
      groups: config.groups.map(publicShortcutGroup),
      shortcuts: config.shortcuts.map(publicShortcut),
      revision: this.shortcutConfigRevision(config),
    });
  }

  private shortcutConfigRevision(config = this.options.db.getShortcutConfig()): string {
    return createHash("sha256").update(JSON.stringify({
      groups: config.groups.map(publicShortcutGroup),
      shortcuts: config.shortcuts.map(publicShortcut),
    })).digest("hex");
  }

  private async createShortcutGroup(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
      const group = this.options.db.createShortcutGroup({
        title: requiredText(body.title, "title"),
        icon: optionalText(body.icon),
        description: optionalText(body.description),
        surface: optionalShortcutSurface(body.surface),
        layout: optionalShortcutGroupLayout(body.layout),
        sortOrder: optionalInteger(body.sortOrder),
        enabled: optionalBoolean(body.enabled),
      });
      sendJson(response, 201, { group: publicShortcutGroup(group) });
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "shortcut group creation failed" });
    }
  }

  private async updateShortcutGroup(
    groupId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    try {
      const body = await readJsonBody(request);
      const group = this.options.db.updateShortcutGroup(groupId, {
        ...(body.title !== undefined ? { title: requiredText(body.title, "title") } : {}),
        ...(body.icon !== undefined ? { icon: requiredText(body.icon, "icon") } : {}),
        ...(body.description !== undefined ? { description: optionalText(body.description) ?? "" } : {}),
        ...(body.surface !== undefined ? { surface: requiredShortcutSurface(body.surface) } : {}),
        ...(body.layout !== undefined ? { layout: requiredShortcutGroupLayout(body.layout) } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: requiredInteger(body.sortOrder, "sortOrder") } : {}),
        ...(body.enabled !== undefined ? { enabled: requiredBoolean(body.enabled, "enabled") } : {}),
      });
      if (!group) {
        sendJson(response, 404, { error: "shortcut group not found" });
        return;
      }
      sendJson(response, 200, { group: publicShortcutGroup(group) });
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "shortcut group update failed" });
    }
  }

  private async createShortcut(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    try {
      const body = await readJsonBody(request);
      const actionKey = optionalText(body.actionKey);
      const shortcut = this.options.db.createShortcut({
        groupId: requiredText(body.groupId, "groupId"),
        title: requiredText(body.title, "title"),
        detail: optionalText(body.detail),
        kind: requiredShortcutKind(body.kind),
        value: actionKey ? optionalText(body.value) ?? "" : requiredText(body.value, "value"),
        actionKey,
        displayMode: optionalShortcutDisplayMode(body.displayMode),
        enabled: optionalBoolean(body.enabled),
        dangerous: optionalBoolean(body.dangerous),
      });
      sendJson(response, 201, { shortcut: publicShortcut(shortcut) });
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "shortcut creation failed" });
    }
  }

  private async updateShortcut(
    shortcutId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    try {
      const body = await readJsonBody(request);
      const actionKey = body.actionKey !== undefined ? optionalText(body.actionKey) : undefined;
      const shortcut = this.options.db.updateShortcut(shortcutId, {
        ...(body.groupId !== undefined ? { groupId: requiredText(body.groupId, "groupId") } : {}),
        ...(body.title !== undefined ? { title: requiredText(body.title, "title") } : {}),
        ...(body.detail !== undefined ? { detail: optionalText(body.detail) ?? "" } : {}),
        ...(body.kind !== undefined ? { kind: requiredShortcutKind(body.kind) } : {}),
        ...(body.value !== undefined ? { value: typeof body.value === "string" ? body.value : requiredText(body.value, "value") } : {}),
        ...(body.actionKey !== undefined ? { actionKey: actionKey ?? null } : {}),
        ...(body.displayMode !== undefined ? { displayMode: requiredShortcutDisplayMode(body.displayMode) } : {}),
        ...(body.enabled !== undefined ? { enabled: requiredBoolean(body.enabled, "enabled") } : {}),
        ...(body.dangerous !== undefined ? { dangerous: requiredBoolean(body.dangerous, "dangerous") } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: requiredInteger(body.sortOrder, "sortOrder") } : {}),
      });
      if (!shortcut) {
        sendJson(response, 404, { error: "shortcut not found" });
        return;
      }
      sendJson(response, 200, { shortcut: publicShortcut(shortcut) });
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "shortcut update failed" });
    }
  }

  private async moveShortcutToEdge(
    shortcutId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    try {
      const body = await readJsonBody(request);
      const shortcut = this.options.db.moveShortcutToEdge(
        shortcutId,
        requiredShortcutMovePosition(body.position),
      );
      if (!shortcut) {
        sendJson(response, 404, { error: "shortcut not found" });
        return;
      }
      sendJson(response, 200, { shortcut: publicShortcut(shortcut) });
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "shortcut move failed" });
    }
  }

  private async handleJj(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    try {
      if (request.method === "GET" && url.pathname === "/api/jj") {
        sendJson(response, 200, this.jjTools.list());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/jj/runs") {
        let body: Record<string, unknown>;
        try { body = await readJsonBody(request); } catch { throw new JjToolError("请求内容无效。"); }
        sendJson(response, 200, this.jjTools.start(body));
        return;
      }
      const match = /^\/api\/jj\/runs\/([a-zA-Z0-9_-]+)(?:\/(input|resize|stop))?$/.exec(url.pathname);
      if (match && request.method === "GET" && !match[2]) {
        sendJson(response, 200, this.jjTools.read(match[1]!, Number(url.searchParams.get("offset") ?? 0)));
        return;
      }
      if (match && request.method === "POST" && match[2]) {
        let body: Record<string, unknown>;
        try { body = await readJsonBody(request); } catch { throw new JjToolError("请求内容无效。"); }
        if (match[2] === "input") this.jjTools.input(match[1]!, body);
        else if (match[2] === "resize") this.jjTools.resize(match[1]!, body);
        else this.jjTools.stop(match[1]!);
        sendJson(response, 200, { ok: true });
        return;
      }
      sendJson(response, 404, { error: "JJ 接口不存在。" });
    } catch (error) {
      if (!(error instanceof JjToolError)) throw error;
      sendJson(response, error.statusCode, { error: error.message });
    }
  }

  private async handleDownloadUploads(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const owner = this.auth.currentDeviceId(request) ?? "local";
    const partMatch = /^\/api\/download-uploads\/([a-f0-9-]+)\/parts\/(\d+)$/.exec(url.pathname);
    const match = /^\/api\/download-uploads\/([a-f0-9-]+)(\/complete)?$/.exec(url.pathname);
    try {
      if (request.method === "POST" && url.pathname === "/api/download-uploads") {
        const body = await readJsonBody(request);
        const protocol = body.protocol === "parts" ? "parts" : "offset";
        sendJson(response, 201, await this.downloadUploads.create(owner, body.fileName, body.sizeBytes, protocol));
      } else if (partMatch && request.method === "PUT") {
        sendJson(response, 200, await this.downloadUploads.appendPart(partMatch[1], owner, Number(partMatch[2]), request, this.auth.connectionAuthorization(request)));
      } else if (match && request.method === "GET" && !match[2]) {
        sendJson(response, 200, this.downloadUploads.status(match[1], owner));
      } else if (match && request.method === "PUT" && !match[2]) {
        const offset = url.searchParams.get("offset");
        if (offset === null || !/^\d+$/.test(offset)) throw new DownloadUploadError(400, "上传进度无效。");
        if (Number(request.headers["content-length"]) > DOWNLOAD_UPLOAD_CHUNK_BYTES) throw new DownloadUploadError(413, "单次传输数据过大，请使用分块上传。");
        sendJson(response, 200, await this.downloadUploads.append(match[1], owner, Number(offset), request, this.auth.connectionAuthorization(request)));
      } else if (match && request.method === "POST" && match[2]) {
        await readJsonBody(request);
        sendJson(response, 200, await this.downloadUploads.complete(match[1], owner));
      } else if (match && request.method === "DELETE" && !match[2]) {
        await this.downloadUploads.cancel(match[1], owner);
        sendJson(response, 200, { ok: true });
      } else sendJson(response, 404, { error: "上传接口不存在。" });
    } catch (error) {
      if (response.destroyed) return;
      const code = (error as NodeJS.ErrnoException).code;
      const status = error instanceof DownloadUploadError ? error.statusCode : code === "ENOSPC" ? 507 : 500;
      const message = error instanceof DownloadUploadError ? error.message : code === "ENOSPC" ? "Mac 磁盘空间不足。"
        : "无法保存文件，请检查 Mac 的 Downloads 目录和磁盘空间。";
      sendJson(response, status, { error: message });
    }
  }

  private getSharedSpaceHub(): SharedSpaceHub {
    if (this.sharedSpaceHub) return this.sharedSpaceHub;
    let directory = this.options.sharedSpaceDirectory;
    if (!directory && this.options.databasePath && this.options.databasePath !== ":memory:") {
      try { directory = join(dirname(realpathSync(this.options.databasePath)), "shared-space"); }
      catch { directory = join(dirname(resolve(this.options.databasePath)), "shared-space"); }
    }
    this.sharedSpaceHub = new SharedSpaceHub(this.options.db.sharedSpace, resolve(directory ?? join(process.cwd(), "runtime", "shared-space")));
    return this.sharedSpaceHub;
  }

  private async handleSharedSpaceRequest(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const deviceId = this.auth.currentDeviceId(request) ?? (this.auth.isLocalRequest(request) ? "local" : "");
    const authorized = this.auth.connectionAuthorization(request);
    if (!deviceId || !authorized()) { sendJson(response, 401, { error: "设备授权已失效，请重新配对。" }); return; }
    const store = this.options.db.sharedSpace;
    const hub = this.getSharedSpaceHub();
    const paired = this.auth.listDevices(request) ?? [];
    const name = deviceId === "local" ? "本机 Web" : paired.find((device) => device.sessionId === deviceId)?.deviceName ?? "已配对设备";
    store.touchDevice(deviceId, name);
    const devices = paired.map((device) => ({ id: device.sessionId, name: device.deviceName, type: device.clientType ?? "unknown" }));
    if (store.hasDevice("local") && !devices.some((device) => device.id === "local")) devices.push({ id: "local", name: "本机 Web", type: "browser" });
    const deviceIds = devices.map((device) => device.id);
    response.setHeader("Cache-Control", "no-store");
    try {
      if (request.method === "GET" && url.pathname === "/api/shared-space/state") {
        const online = new Set(hub.peers().map((peer) => peer.deviceId));
        sendJson(response, 200, { me: { id: deviceId, name }, devices: devices.map((device) => ({ ...device, online: online.has(device.id) })),
          messages: store.listMessages(deviceId), ...sharedSpaceIceServers(deviceId) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/shared-space/messages") {
        const raw = url.searchParams.get("before");
        if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1)) throw new SharedSpaceError(400, "消息游标无效。");
        sendJson(response, 200, { messages: store.listMessages(deviceId, raw === null ? null : Number(raw)) });
        return;
      }
      const proofMatch = /^\/api\/shared-space\/messages\/([0-9a-f-]+)\/proof$/i.exec(url.pathname);
      if (request.method === "GET" && proofMatch) {
        const message = store.getMessage(deviceId, proofMatch[1]!);
        if (!message) throw new SharedSpaceError(404, "消息不存在。");
        const { text, ...metadata } = message;
        sendJson(response, 200, { message: { ...metadata, textSha256: createHash("sha256").update(text, "utf8").digest("hex") } });
        return;
      }
      const messageMatch = /^\/api\/shared-space\/messages\/([0-9a-f-]+)$/i.exec(url.pathname);
      if (request.method === "GET" && messageMatch) {
        const message = store.getMessage(deviceId, messageMatch[1]!);
        if (!message) throw new SharedSpaceError(404, "消息不存在。");
        sendJson(response, 200, { message });
        return;
      }
      if (request.method === "PATCH" && messageMatch) {
        const body = await readJsonBody(request, 512 * 1024);
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        if (typeof body.text !== "string" || Buffer.byteLength(body.text, "utf8") > 64 * 1024
          || !Number.isSafeInteger(body.revision) || Number(body.revision) < 0) throw new SharedSpaceError(400, "消息内容或版本无效。");
        const message = store.editMessage(deviceId, messageMatch[1]!, body.text, Number(body.revision));
        if (!message) throw new SharedSpaceError(404, "消息不存在。");
        hub.announceMessage(message);
        sendJson(response, 200, { message });
        return;
      }
      const visibilityMatch = /^\/api\/shared-space\/messages\/([0-9a-f-]+)\/visibility$/i.exec(url.pathname);
      if (request.method === "PUT" && visibilityMatch) {
        const body = await readJsonBody(request);
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        if (typeof body.hidden !== "boolean") throw new SharedSpaceError(400, "消息显示状态无效。");
        const message = store.setMessageHidden(deviceId, visibilityMatch[1]!, body.hidden);
        if (!message) throw new SharedSpaceError(404, "消息不存在。");
        hub.announceVisibility(message.id, deviceId);
        sendJson(response, 200, { message });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/shared-space/messages") {
        const body = await readJsonBody(request, 512 * 1024);
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        if (!validSharedSpaceId(body.id) || typeof body.text !== "string" || Buffer.byteLength(body.text, "utf8") > 64 * 1024) throw new SharedSpaceError(400, "消息内容或编号无效。");
        const recipient = body.recipientId === null ? null : typeof body.recipientId === "string" ? body.recipientId : "";
        if (recipient !== null && ((!deviceIds.includes(recipient) && !store.getMessage(deviceId, body.id)) || recipient === deviceId)) throw new SharedSpaceError(400, "目标设备不存在或不可用。");
        const attachment = body.attachmentId === null ? null : typeof body.attachmentId === "string" && validSharedSpaceId(body.attachmentId) ? body.attachmentId : "";
        if (attachment === "" || (!body.text.trim() && !attachment)) throw new SharedSpaceError(400, "请输入文字或添加附件。");
        const message = store.createMessage({ id: body.id, senderId: deviceId, senderName: name, recipientId: recipient, text: body.text, attachmentId: attachment }, recipient ? [recipient] : deviceIds);
        hub.announceMessage(message);
        sendJson(response, 201, { message });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/shared-space/composer/resolve") {
        const body = await readJsonBody(request);
        const { sessionId, sessionCreatedAt, ids } = body;
        if (typeof sessionId !== "string" || !Number.isSafeInteger(sessionCreatedAt)
          || !Array.isArray(ids) || ids.length < 1 || ids.length > 100
          || ids.some((id) => !validSharedSpaceId(id)) || new Set(ids).size !== ids.length) {
          throw new SharedSpaceError(400, "草稿附件引用无效。");
        }
        const dashboard = this.options.tmuxDashboard;
        if (!dashboard || !await dashboard.isLiveComposerSession(sessionId, sessionCreatedAt as number)) {
          throw new SharedSpaceError(409, "目标 Session 已结束或重建，请重新选择。");
        }
        const assets = [];
        for (const id of ids as string[]) {
          if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
          const message = store.getMessage(deviceId, id);
          if (!message?.attachment) throw new SharedSpaceError(404, "共享附件不存在或不可访问。");
          const source = await hub.resolveAttachmentPath(message, authorized);
          const path = body.retainForSchedule === true
            ? await dashboard.retainScheduledSharedAttachment(source, message.attachment.name, message.attachment.mime, authorized)
            : source;
          assets.push({ messageId: id, path, name: message.attachment.name, contentType: message.attachment.mime, sizeBytes: message.attachment.size });
        }
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        if (!await dashboard.isLiveComposerSession(sessionId, sessionCreatedAt as number)) throw new SharedSpaceError(409, "目标 Session 已结束或重建，请重新选择。");
        sendJson(response, 200, { assets });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/shared-space/receipts") {
        const body = await readJsonBody(request);
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        if (!Array.isArray(body.ids) || body.ids.length > 100 || body.ids.some((id) => !validSharedSpaceId(id))) throw new SharedSpaceError(400, "消息编号无效。");
        for (const id of new Set(body.ids as string[])) {
          const message = store.acknowledge(deviceId, id);
          if (message && message.senderId !== deviceId) hub.announceReceipt(message);
        }
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/shared-space/uploads") {
        const body = await readJsonBody(request);
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        if (!validSharedSpaceId(body.id) || typeof body.name !== "string" || !Number.isSafeInteger(body.size) || Number(body.size) < 0) throw new SharedSpaceError(400, "附件信息无效。");
        const fileName = sanitizeAttachmentFileName(body.name);
        if (!fileName) throw new SharedSpaceError(400, "附件名称无效。");
        const mime = normalizeAttachmentMimeType(typeof body.mime === "string" ? body.mime : undefined);
        store.beginUpload({ id: body.id, ownerId: deviceId, name: fileName, mime, size: Number(body.size) });
        sendJson(response, 200, await hub.uploadStatus(body.id, deviceId));
        return;
      }
      const uploadMatch = /^\/api\/shared-space\/uploads\/([0-9a-f-]+)(\/complete)?$/i.exec(url.pathname);
      if (uploadMatch) {
        const id = uploadMatch[1]!;
        if (request.method === "GET" && !uploadMatch[2]) { sendJson(response, 200, await hub.uploadStatus(id, deviceId)); return; }
        if (request.method === "PUT" && !uploadMatch[2]) {
          const raw = url.searchParams.get("offset") ?? "";
          if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new SharedSpaceError(400, "上传进度无效。");
          let bytes: Buffer;
          try { bytes = await readBinaryBody(request, SHARED_SPACE_CHUNK_BYTES); }
          catch { throw new SharedSpaceError(413, "上传分片过大或未完整接收。"); }
          sendJson(response, 200, await hub.appendUpload(id, deviceId, Number(raw), bytes, authorized));
          return;
        }
        if (request.method === "POST" && uploadMatch[2]) { sendJson(response, 200, await hub.completeUpload(id, deviceId, authorized)); return; }
      }
      const contentMatch = /^\/api\/shared-space\/messages\/([0-9a-f-]+)\/content$/i.exec(url.pathname);
      if (request.method === "GET" && contentMatch) {
        const message = store.getMessage(deviceId, contentMatch[1]!);
        if (!message?.attachment) throw new SharedSpaceError(404, "附件不存在。");
        const file = await hub.openAttachment(message);
        if (!authorized()) { await file.handle.close(); throw new SharedSpaceError(401, "设备授权已失效。"); }
        setSecurityHeaders(response);
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/octet-stream");
        response.setHeader("Content-Length", String(file.size));
        response.setHeader("Content-Disposition", `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(message.attachment.name)}`);
        const stream = file.handle.createReadStream();
        stream.on("data", () => { if (!authorized()) { stream.destroy(); response.destroy(); } });
        stream.on("error", () => response.destroy());
        response.on("close", () => stream.destroy());
        stream.pipe(response);
        return;
      }
      sendJson(response, 404, { error: "共享空间接口不存在。" });
    } catch (error) {
      if (response.destroyed) return;
      const code = (error as NodeJS.ErrnoException).code;
      const status = error instanceof SharedSpaceError ? error.statusCode : code === "ENOSPC" ? 507 : error instanceof SyntaxError ? 400 : 500;
      const message = error instanceof SharedSpaceError ? error.message : code === "ENOSPC" ? "Mac 磁盘空间不足，内容仍保留在发送设备。" : status === 400 ? "请求内容无效。" : "共享空间请求失败，请重试。";
      sendJson(response, status, { error: message });
    }
  }

  private requireActionAuthorization(request: IncomingMessage, response: ServerResponse): boolean {
    const token = request.headers["x-bridge-action-token"];
    if (!constantTimeTokenMatches(typeof token === "string" ? token : "", this.actionToken)) {
      sendJson(response, 403, { error: "invalid action token" });
      return false;
    }
    const origin = request.headers.origin;
    if (origin && !this.isAllowedActionOrigin(request)) {
      sendJson(response, 403, { error: "cross-origin action rejected" });
      return false;
    }
    return true;
  }

  private async createProject(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    if (typeof body.name !== "string" || typeof body.path !== "string") {
      sendJson(response, 400, { error: "name and path are required" });
      return;
    }
    const status = body.status === undefined ? "available" : body.status;
    if (!isProjectStatus(status)) {
      sendJson(response, 400, { error: "invalid project status" });
      return;
    }
    const path = normalizeProjectPath(body.path);
    if (!path) {
      sendJson(response, 422, { error: "项目路径必须是绝对路径。" });
      return;
    }
    if (status === "available" && !isDirectory(path)) {
      sendJson(response, 422, { error: "启用的项目路径必须是本机上存在的目录。" });
      return;
    }
    if (this.options.db.getProject(body.name.trim())) {
      sendJson(response, 409, { error: "项目名称已存在。" });
      return;
    }
    try {
      const project = this.options.db.createProject({ name: body.name, path, status });
      this.refreshProjectRegistrySnapshot();
      sendJson(response, 201, { project: { ...project, available: this.options.db.getAvailableProject(project.name) !== null } });
    } catch (error) {
      sendJson(response, 422, { error: error instanceof Error ? error.message : "项目创建失败。" });
    }
  }

  private async updateProject(
    name: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    if (body.path !== undefined && typeof body.path !== "string") {
      sendJson(response, 400, { error: "path must be a string" });
      return;
    }
    if (body.status !== undefined && !isProjectStatus(body.status)) {
      sendJson(response, 400, { error: "invalid project status" });
      return;
    }
    const path = typeof body.path === "string" ? normalizeProjectPath(body.path) : undefined;
    if (body.path !== undefined && !path) {
      sendJson(response, 422, { error: "项目路径必须是绝对路径。" });
      return;
    }
    const existing = this.options.db.getProject(name);
    if (!existing) {
      sendJson(response, 404, { error: "project not found" });
      return;
    }
    const nextStatus = isProjectStatus(body.status) ? body.status : existing.status;
    if (nextStatus === "available" && !isDirectory(path ?? existing.path)) {
      sendJson(response, 422, { error: "启用的项目路径必须是本机上存在的目录。" });
      return;
    }
    const project = this.options.db.updateProject(name, {
      ...(path ? { path } : {}),
      ...(isProjectStatus(body.status) ? { status: body.status } : {}),
    });
    if (!project) {
      sendJson(response, 404, { error: "project not found" });
      return;
    }
    this.refreshProjectRegistrySnapshot();
    sendJson(response, 200, { project: { ...project, available: this.options.db.getAvailableProject(name) !== null } });
  }

  private refreshProjectRegistrySnapshot(): void {
    const path = this.options.projectRegistrySnapshotPath;
    if (!path) return;
    try {
      writeProjectRegistrySnapshot(this.options.db, path);
    } catch (error) {
      this.options.logger?.warn("failed to update AAMP project registry snapshot", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private getAampTask(taskId: string, response: ServerResponse): void {
    const task = this.options.db.getAampTask(taskId);
    if (!task) {
      sendJson(response, 404, { error: "AAMP task not found" });
      return;
    }
    sendJson(response, 200, { task });
  }

  private async mutateTask(
    taskGuid: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.options.actions) {
      sendJson(response, 501, { error: "dashboard actions are not configured" });
      return;
    }
    const token = request.headers["x-bridge-action-token"];
    if (!constantTimeTokenMatches(typeof token === "string" ? token : "", this.actionToken)) {
      sendJson(response, 403, { error: "invalid action token" });
      return;
    }
    const origin = request.headers.origin;
    if (origin && !this.isAllowedActionOrigin(request)) {
      sendJson(response, 403, { error: "cross-origin action rejected" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    const action = body.action;
    if (action === "interrupt") {
      const reason = typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 200)
        : "用户通过 Bridge 看板请求中断本轮执行。";
      try {
        const result = await this.options.actions.interruptTask(taskGuid, reason);
        sendJson(response, result.ok ? 200 : 409, result);
      } catch (error) {
        sendJson(response, 422, { error: error instanceof Error ? error.message : "interrupt failed" });
      }
      return;
    }
    if (action === "feedback") {
      if (typeof body.details !== "string" || !body.details.trim()) {
        sendJson(response, 400, { error: "details is required" });
        return;
      }
      try {
        const result = await this.options.actions.appendFeedback(taskGuid, body.details);
        sendJson(response, result.ok ? 200 : 409, result);
      } catch (error) {
        sendJson(response, 422, { error: error instanceof Error ? error.message : "feedback failed" });
      }
      return;
    }
    sendJson(response, 400, { error: "unknown task action" });
  }

  private async serveIndex(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const content = await readFile(resolve(this.webRoot, "index.html"), "utf8");
      const actionToken = this.auth.isAuthorized(request) ? this.actionToken : "";
      sendHtml(response, content.replace("__BRIDGE_ACTION_TOKEN__", actionToken));
    } catch (error) {
      this.options.logger?.error("dashboard assets are not built", {
        webRoot: this.webRoot,
        error: error instanceof Error ? error.message : String(error),
      });
      sendJson(response, 503, {
        error: "dashboard frontend is not built; run `bun run build` first",
      });
    }
  }

  private async previewLinkTool(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    if (typeof body.url !== "string") {
      sendJson(response, 400, { error: "url is required" });
      return;
    }
    try {
      const result = await this.linkTools.preview(body.url);
      sendJson(response, 200, {
        ...result,
        previewUrl: `/api/link-tools/previews/${encodeURIComponent(result.token)}`,
      });
    } catch (error) {
      const failure = linkToolErrorDetails(error);
      sendJson(response, failure.status, { error: failure.message });
    }
  }

  private async downloadLinkTool(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.requireActionAuthorization(request, response)) return;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "invalid request body" });
      return;
    }
    if (typeof body.url !== "string") {
      sendJson(response, 400, { error: "url is required" });
      return;
    }
    try {
      sendJson(response, 200, await this.linkTools.download(body.url));
    } catch (error) {
      const failure = linkToolErrorDetails(error);
      sendJson(response, failure.status, { error: failure.message });
    }
  }

  private async serveLinkToolPreview(token: string, response: ServerResponse): Promise<void> {
    const preview = await this.linkTools.getPreview(token);
    if (!preview) {
      sendJson(response, 404, { error: "preview expired or not found" });
      return;
    }
    const unsafeContentType = preview.contentType === "text/html"
      || preview.contentType === "application/xhtml+xml"
      || preview.contentType === "image/svg+xml";
    setSecurityHeaders(response);
    response.statusCode = 200;
    response.setHeader("Content-Type", unsafeContentType ? "text/plain; charset=utf-8" : preview.contentType);
    response.setHeader("Content-Length", String(preview.sizeBytes));
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Content-Disposition", attachmentDisposition(preview.fileName, true));
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'self'; img-src 'self'; object-src 'self'",
    );
    const stream = createReadStream(preview.path);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  }

  private startLocalDemo(id: string, response: ServerResponse): void {
    const target = LOCAL_DEMO_PROXY_TARGETS.find((item) => item.id === id);
    if (!target) {
      sendJson(response, 404, { error: "未知的本机 Demo" });
      return;
    }
    if (!target.startScript) {
      sendJson(response, 409, { error: target.manualStartHint });
      return;
    }
    const current = this.localDemoProcesses.get(id);
    if (current && current.exitCode === null && current.signalCode === null) {
      sendJson(response, 200, { ok: true, id, status: "running", port: target.port });
      return;
    }
    this.localDemoLogs.set(id, []);
    this.localDemoErrors.delete(id);
    const root = localDemoRoot();
    const workingDirectory = resolve(root, target.workingDirectory);
    const startScript = resolve(workingDirectory, target.startScript);
    if (!existsSync(workingDirectory) || !existsSync(startScript)) {
      const message = `本机 Demo 文件不存在：${startScript}`;
      this.localDemoErrors.set(id, message);
      this.appendLocalDemoLog(id, `[error] ${message}`);
      sendJson(response, 503, {
        error: message,
        hint: target === lladaDemo ? "请按 LLaDA 语音通话文档准备运行目录和模型。" : "可设置 FEISHU_CODEX_DEMO_ROOT 指向 ai_work/demo。",
      });
      return;
    }
    try {
      this.appendLocalDemoLog(id, `[launcher] cwd=${workingDirectory}`);
      this.appendLocalDemoLog(id, `[launcher] ${startScript} ${target.startArgs.join(" ")}`);
      const child = spawn(startScript, target.startArgs, {
        cwd: workingDirectory,
        env: { ...process.env, ...target.startEnv, PYTHONUNBUFFERED: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        this.appendLocalDemoLog(id, chunk.toString());
        this.options.logger?.info("local demo stdout", { id, output: chunk.toString().trimEnd() });
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        this.appendLocalDemoLog(id, `[stderr] ${chunk.toString()}`);
        this.options.logger?.warn("local demo stderr", { id, output: chunk.toString().trimEnd() });
      });
      child.once("error", (error) => {
        this.localDemoErrors.set(id, error.message);
        this.appendLocalDemoLog(id, `[error] ${error.message}`);
        this.options.logger?.warn("local demo process failed", { id, error: error.message });
        if (this.localDemoProcesses.get(id) === child) this.localDemoProcesses.delete(id);
      });
      child.once("exit", (code, signal) => {
        this.appendLocalDemoLog(id, `[exit] code=${code ?? "null"} signal=${signal ?? "none"}`);
        this.options.logger?.info("local demo process exited", { id, code, signal });
      });
      this.localDemoProcesses.set(id, child);
      sendJson(response, 202, { ok: true, id, status: "starting", port: target.port });
    } catch (error) {
      const message = error instanceof Error ? error.message : "本机 Demo 启动失败";
      this.localDemoErrors.set(id, message);
      this.appendLocalDemoLog(id, `[error] ${message}`);
      sendJson(response, 503, { error: message });
    }
  }

  private localDemoLog(id: string, response: ServerResponse): void {
    const target = LOCAL_DEMO_PROXY_TARGETS.find((item) => item.id === id);
    if (!target) {
      sendJson(response, 404, { error: "未知的本机 Demo" });
      return;
    }
    const child = this.localDemoProcesses.get(id);
    sendJson(response, 200, {
      id,
      root: localDemoRoot(),
      workingDirectory: resolve(localDemoRoot(), target.workingDirectory),
      command: target.startScript ? [target.startScript, ...target.startArgs] : [],
      processRunning: Boolean(child && child.exitCode === null && child.signalCode === null),
      pid: child?.pid ?? null,
      exitCode: child?.exitCode ?? null,
      signal: child?.signalCode ?? null,
      error: this.localDemoErrors.get(id) ?? null,
      lines: target.manualStartHint ? [target.manualStartHint] : this.localDemoLogs.get(id) ?? [],
    });
  }

  private appendLocalDemoLog(id: string, chunk: string): void {
    const lines = this.localDemoLogs.get(id) ?? [];
    for (const line of chunk.split(/\r?\n/).map((item) => item.trimEnd()).filter(Boolean)) {
      lines.push(`${new Date().toISOString()} ${line}`);
    }
    if (lines.length > 200) lines.splice(0, lines.length - 200);
    this.localDemoLogs.set(id, lines);
  }

  private async proxyLocalDemo(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    target: LocalDemoProxyTarget,
  ): Promise<void> {
    const mutating = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
    const origin = request.headers.origin;
    // Validate browser writes at the Bridge boundary before removing Origin
    // for the loopback upstream. Demo APIs do not use the Bridge Action Token.
    if (mutating && origin && !this.isAllowedActionOrigin(request)) {
      sendJson(response, 403, { error: "cross-origin action rejected" });
      return;
    }
    const suffix = url.pathname.slice(target.prefix.length) || "/";
    const targetPath = `${target.preservePrefix ? url.pathname : suffix}${url.search}`;
    const apiPort = target.godspenApiPort;
    const route = apiPort ? godspenRoute(suffix) : undefined;
    const read = request.method === "GET" || request.method === "HEAD";
    if (apiPort && (!route || (!read && route !== "api"))) {
      sendJson(response, 404, { error: "未登记的管理台资源" });
      return;
    }
    if (apiPort && route === "health") {
      const ready = await godspenReady(target.hostname, target.port, apiPort);
      response.setHeader("Cache-Control", "no-store");
      sendJson(response, ready ? 200 : 503, { ok: ready });
      return;
    }
    // Godspen sends unauthenticated users here after users/info returns 401.
    // Its dev Casdoor callback is localhost:7051 on the *browser's* machine.
    // Show the native re-login form, retaining the hash and manual SSO option.
    if (route === "entry" && suffix === "/login.html" && url.searchParams.get("reauth") === "1") {
      response.writeHead(302, { Location: target.prefix + "/login.html?auth_error=SESSION_EXPIRED", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    const godspenApi = route === "api";
    const rewriteUrls = read && (route === "entry" || (target.rewriteRootUrls
      && (suffix === "/" || /^\/static\/.+\.(?:html|js|css)$/.test(suffix))));
    await new Promise<void>((resolve) => {
      const headers = { ...request.headers };
      if (rewriteUrls) {
        // Only transform complete, uncompressed page sources. API data and photos stay streamed.
        headers["accept-encoding"] = "identity";
        delete headers.range;
        delete headers["if-range"];
        delete headers["if-none-match"];
        delete headers["if-modified-since"];
      }
      delete headers.host;
      delete headers.connection;
      delete headers.cookie;
      delete headers.authorization;
      delete headers["x-bridge-action-token"];
      delete headers["x-forwarded-for"];
      delete headers["x-forwarded-host"];
      delete headers["x-forwarded-proto"];
      // The browser origin is the Bridge/Vite page (5173), while the local
      // Demo upstream listens on its own loopback port. Forwarding that
      // header makes the upstream same-origin guard reject proxied POSTs;
      // Bridge has already checked session authorization and write origins.
      delete headers.origin;
      if (apiPort) delete headers.referer;
      if (godspenApi) {
        // Godspen checks the origin on writes. Only a validated browser
        // origin can be translated to the corresponding local admin origin.
        if (mutating && origin) headers.origin = `http://${target.hostname}:${target.port}`;
        const cookies = godspenRequestCookies(request.headers.cookie);
        if (cookies) headers.cookie = cookies;
      }
      const upstream = httpRequest({
        hostname: target.hostname,
        port: godspenApi ? apiPort : target.port,
        method: request.method,
        path: targetPath,
        headers,
      }, (upstreamResponse) => {
        response.statusCode = upstreamResponse.statusCode ?? 502;
        for (const [name, value] of Object.entries(upstreamResponse.headers)) {
          if (
            value === undefined
            || name === "connection"
            || name === "keep-alive"
            || name === "transfer-encoding"
            || name === "set-cookie"
          ) continue;
          response.setHeader(name, value);
        }
        if (godspenApi) {
          const secure = firstHeaderValue(request.headers["x-forwarded-proto"]) === "https"
            || Boolean((request.socket as typeof request.socket & { encrypted?: boolean }).encrypted);
          const cookies = godspenResponseCookies(upstreamResponse.headers["set-cookie"] ?? [], target.prefix, secure);
          // Keep any Bridge session renewal already added by requireAuthorization.
          for (const cookie of cookies) response.appendHeader("Set-Cookie", cookie);
          const location = upstreamResponse.headers.location;
          if (location) {
            const localAdmin = [`http://localhost:${target.port}/`, `http://${target.hostname}:${target.port}/`]
              .find((base) => location.startsWith(base));
            if (localAdmin) response.setHeader("Location", target.prefix + "/" + location.slice(localAdmin.length));
          }
        }
        if (rewriteUrls && response.statusCode === 200 && !upstreamResponse.headers["content-encoding"]
          && /^(?:text\/(?:html|javascript|css)|application\/javascript)(?:;|$)/i.test(upstreamResponse.headers["content-type"] ?? "")) {
          for (const name of ["content-length", "etag", "last-modified", "accept-ranges"]) response.removeHeader(name);
          let source = "";
          upstreamResponse.setEncoding("utf8");
          upstreamResponse.on("data", (chunk: string) => { source += chunk; });
          upstreamResponse.once("end", () => {
            const content = route === "entry" ? rewriteGodspenEntry(source, suffix, target.prefix)
              : source.replace(/(["'`(])(?=\/(?:static|api)\/)(?!\/api\/local-demos\/)/g, `$1${target.prefix}`);
            if (request.method !== "HEAD") response.setHeader("Content-Length", Buffer.byteLength(content));
            response.end(content);
          });
          upstreamResponse.once("error", (error) => response.destroy(error));
        } else {
          upstreamResponse.pipe(response);
        }
        upstreamResponse.once("end", resolve);
        upstreamResponse.once("error", resolve);
      });
      upstream.setTimeout(10_000, () => upstream.destroy(new Error("local demo proxy timeout")));
      upstream.once("error", (error) => {
        this.options.logger?.warn("local demo proxy failed", {
          target: target.prefix,
          error: error.message,
        });
        if (!response.headersSent) sendJson(response, 502, { error: "本机 Demo 未启动或暂时不可用" });
        else response.destroy(error);
        resolve();
      });
      request.once("aborted", () => upstream.destroy());
      request.pipe(upstream);
    });
  }

  private async serveAsset(requestPath: string, response: ServerResponse): Promise<void> {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(requestPath);
    } catch {
      sendJson(response, 400, { error: "invalid asset path" });
      return;
    }
    const relativePath = decodedPath.replace(/^\/+/, "");
    const filePath = resolve(this.webRoot, relativePath);
    const relativeToRoot = relative(this.webRoot, filePath);
    if (!relativeToRoot || relativeToRoot.startsWith("..") || relativeToRoot.includes("/../")) {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    try {
      const fileStat = await stat(filePath);
      if (!fileStat.isFile()) {
        sendJson(response, 404, { error: "not found" });
        return;
      }
      const body = await readFile(filePath);
      setStaticHeaders(response, contentTypeFor(filePath));
      response.statusCode = 200;
      response.end(body);
    } catch {
      sendJson(response, 404, { error: "not found" });
    }
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://localhost"); }
    catch { socket.destroy(); return; }
    if (url.pathname === lladaStreamPath) {
      const origin = request.headers.origin;
      if (request.url !== lladaStreamPath || !origin || !this.isSameOrigin(origin, request)) {
        socket.destroy(); return;
      }
      const authorized = this.demoBrowserAccess.connectionAuthorization(lladaDemo.id, request.headers.cookie)
        ?? this.auth.connectionAuthorization(request);
      if (!authorized()) { socket.destroy(); return; }
      this.llada.upgrade(request, socket, head, authorized);
      return;
    }
    let ticket: MobileStreamAuthorization | null = null;
    if (url.searchParams.has("bridgeTicket")) {
      ticket = this.mobileStreamTickets.consume(request.url ?? "/");
      if (!ticket) { socket.destroy(); return; }
    }
    const isAuthorized = ticket?.isAuthorized ?? this.auth.connectionAuthorization(request);
    if (!isAuthorized()) {
      socket.destroy();
      return;
    }
    const pathname = url.pathname;
    if (pathname === "/shared-space/stream") {
      const origin = request.headers.origin;
      if ((!ticket && (!origin || !this.isSameOriginAction(origin, request)))
        || (ticket && origin && !isNativeAppOrigin(origin) && !this.isSameOriginAction(origin, request))) { socket.destroy(); return; }
      const deviceId = ticket?.deviceId ?? this.auth.currentDeviceId(request) ?? (this.auth.isLocalRequest(request) ? "local" : "");
      if (!deviceId) { socket.destroy(); return; }
      const devices = this.auth.listDevices(request) ?? [];
      const name = deviceId === "local" ? "本机 Web" : devices.find((device) => device.sessionId === deviceId)?.deviceName ?? this.options.db.sharedSpace.deviceName(deviceId) ?? "已配对设备";
      this.getSharedSpaceHub().upgrade(request, socket, head, deviceId, name, isAuthorized);
      return;
    }
    if (pathname === "/remote-desktop/stream") {
      const origin = request.headers.origin;
      // A ticket requires an authenticated, action-token protected POST. It is
      // one-use and bound to this path and the issuing device's live session.
      if (!ticket || (origin && !isNativeAppOrigin(origin) && !this.isSameOrigin(origin, request))) {
        socket.destroy(); return;
      }
      this.remoteDesktop.handleUpgrade(request, socket, head, isAuthorized);
      return;
    }
    if (pathname === "/tmux-dashboard/terminal" && this.options.tmuxDashboard) {
      void this.options.tmuxDashboard.handleUpgrade(
        request,
        socket,
        head,
        ticket?.deviceId ?? this.auth.currentDeviceId(request),
        isAuthorized,
        ticket !== null,
      ).catch((error: unknown) => {
        this.options.logger?.warn("tmux dashboard websocket failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        socket.destroy();
      });
      return;
    }
    socket.destroy();
  }

  private openEventStream(request: IncomingMessage, response: ServerResponse, isAuthorized = this.auth.connectionAuthorization(request)): void {
    if (!isAuthorized()) {
      sendJson(response, 401, { error: "pairing required" });
      return;
    }
    setEventStreamHeaders(response);
    response.statusCode = 200;
    response.flushHeaders();
    response.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    this.eventClients.set(response, isAuthorized);

    const heartbeat = setInterval(() => {
      if (response.writableEnded || response.destroyed || !isAuthorized()) {
        clearInterval(heartbeat);
        this.eventClients.delete(response);
        response.end();
        return;
      }
      response.write(`: heartbeat ${Date.now()}\n\n`);
    }, 15_000);
    const cleanup = (): void => {
      clearInterval(heartbeat);
      this.eventClients.delete(response);
    };
    request.once("close", cleanup);
    response.once("close", cleanup);
  }

  private publishChange(change: DatabaseChange): void {
    if (this.eventClients.size === 0) return;
    const task = this.options.db.getTask(change.taskGuid);
    const aampTask = change.aampTaskId
      ? this.options.db.getAampTask(change.aampTaskId)
      : null;
    const payload = {
      kind: change.kind,
      task: task ? { ...task, input: parseTaskInput(task.input_text) } : null,
      latest_run: task ? this.options.db.getLatestRun(change.taskGuid) : null,
      run_event: change.eventId ? this.options.db.getRunEvent(change.eventId) : null,
      outbox: task ? this.options.db.listOutboxForTask(change.taskGuid) : [],
      aamp_task: aampTask,
    };
    const message = `id: ${++this.eventSequence}\nevent: task.updated\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [client, isAuthorized] of this.eventClients) {
      if (client.writableEnded || client.destroyed || !isAuthorized()) {
        this.eventClients.delete(client);
        client.end();
        continue;
      }
      try {
        client.write(message);
      } catch {
        this.eventClients.delete(client);
      }
    }
  }

  private revalidateConnections(): void {
    this.options.tmuxDashboard?.revalidateClients();
    this.remoteDesktop.revalidateClients();
    this.llada.revalidateClients();
    this.sharedSpaceHub?.revalidate();
    for (const [client, isAuthorized] of this.eventClients) {
      if (!isAuthorized()) {
        this.eventClients.delete(client);
        client.end();
      }
    }
  }

  private isSameOrigin(origin: string, request: IncomingMessage): boolean {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return false;
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
    const forwardedHost = firstHeaderValue(request.headers["x-forwarded-host"]);
    const requestHost = forwardedHost || firstHeaderValue(request.headers.host);
    const forwardedProtocol = firstHeaderValue(request.headers["x-forwarded-proto"]);
    if (requestHost) {
      const expectedProtocol = forwardedProtocol?.toLowerCase() === "https" ? "https:" : "http:";
      try {
        const requestOrigin = new URL(`${expectedProtocol}//${requestHost}/`);
        const forwardedPort = firstHeaderValue(request.headers["x-forwarded-port"]);
        if (forwardedPort) {
          if (!/^\d{1,5}$/.test(forwardedPort) || Number(forwardedPort) > 65_535) return false;
          if (!requestOrigin.port) requestOrigin.port = forwardedPort;
        }
        return parsedOrigin.origin === requestOrigin.origin;
      } catch {
        return false;
      }
    }
    const server = this.server;
    const address = server?.address();
    const port = typeof address === "object" && address ? address.port : this.options.port;
    return parsedOrigin.origin === `http://${this.options.host}:${port}`;
  }

  private isSameOriginAction(origin: string, request: IncomingMessage): boolean {
    if (this.isSameOrigin(origin, request)) return true;
    return firstHeaderValue(request.headers["sec-fetch-site"])?.toLowerCase() === "same-origin";
  }

  private isAllowedActionOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) return true;
    if (this.isSameOriginAction(origin, request)) return true;
    return isNativeAppOrigin(origin)
      ? this.auth.isBearerAuthorized(request)
      : false;
  }

  private allowMobileRequest(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    const origin = request.headers.origin;
    const api = url.pathname.startsWith("/api/") || url.pathname.startsWith("/tmux-dashboard/api/") || url.pathname === "/healthz";
    if (!api || !origin || this.isSameOriginAction(origin, request)) return true;
    if (!isNativeAppOrigin(origin)) {
      if (request.method === "OPTIONS" || url.pathname.startsWith("/api/auth/mobile/") || url.searchParams.has("bridgeTicket")) {
        sendJson(response, 403, { error: "cross-origin request rejected" });
        return false;
      }
      return true;
    }
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Retry-After");
    if (request.method === "OPTIONS") {
      const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
      const headers = ["authorization", "content-type", "x-bridge-action-token", "x-bridge-transfer-token", "x-bridge-transfer-code", "x-file-name", "x-bridge-client", "x-bridge-ssh-session-id", "x-bridge-session-created-at", "x-bridge-ssh-host", "x-bridge-ssh-port", "x-bridge-ssh-username"];
      const requestedMethod = firstHeaderValue(request.headers["access-control-request-method"]);
      const requestedHeaders = firstHeaderValue(request.headers["access-control-request-headers"])
        ?.toLowerCase().split(",").map((value) => value.trim()).filter(Boolean) ?? [];
      if (!requestedMethod || !methods.includes(requestedMethod) || requestedHeaders.some((header) => !headers.includes(header))) {
        sendJson(response, 403, { error: "cross-origin request rejected" });
        return false;
      }
      response.setHeader("Access-Control-Allow-Methods", methods.join(", "));
      response.setHeader("Access-Control-Allow-Headers", headers.join(", "));
      response.setHeader("Access-Control-Max-Age", "600");
      response.statusCode = 204;
      response.end();
      return false;
    }
    // Composer transfer links are intentionally usable from a freshly opened
    // native App. The QR code/one-time transfer token is the capability for
    // this flow; requiring the App's normal Bearer token here turns a valid
    // scan into a misleading network failure when the App is not paired to
    // the same Bridge environment yet.
    const composerTransferRoute = url.pathname === "/api/composer-transfers/claim"
      || url.pathname.startsWith("/api/composer-transfers/");
    const publicRoute = url.pathname === "/api/auth/mobile/pair" || url.pathname === "/api/auth/status"
      || url.pathname === "/healthz" || composerTransferRoute;
    const streamTicket = request.method === "GET" && url.pathname === "/api/events" && url.searchParams.has("bridgeTicket");
    if (!publicRoute && !streamTicket && !this.auth.isBearerAuthorized(request)) {
      sendJson(response, 401, { error: "bearer token required" });
      return false;
    }
    return true;
  }
}

function parseIosTestflightAppInput(body: Record<string, unknown>): {
  name: string;
  app_store_name: string;
  source_path: string;
  project_path: string;
  build_directory: string;
  public_directory: string;
  bundle_id: string;
  team_id: string;
  scheme: string;
  configuration: string;
  target_name: string;
  info_plist_path: string;
  enabled: boolean;
  internal_only: boolean;
} {
  const text = (key: string): string => typeof body[key] === "string" ? body[key].trim() : "";
  const projectPath = text("projectPath");
  const targetName = text("targetName") || "App";
  const projectDirectory = projectPath.endsWith(".xcodeproj") ? dirname(projectPath) : projectPath;
  const infoPlistPath = deriveIosTestflightInfoPlist(projectPath, targetName, text("configuration") || "PersonalRelease") || join(targetName, "Info.plist");
  const publicDirectory = join(projectDirectory, dirname(infoPlistPath), "public");
  return {
    name: text("name"),
    app_store_name: text("appStoreName"),
    source_path: text("sourcePath"),
    project_path: projectPath,
    build_directory: join(projectDirectory, "build", "testflight"),
    public_directory: publicDirectory,
    bundle_id: text("bundleId"),
    team_id: text("teamId"),
    scheme: text("scheme"),
    configuration: text("configuration"),
    target_name: targetName,
    info_plist_path: infoPlistPath,
    enabled: body.enabled !== false,
    internal_only: body.internalOnly !== false,
  };
}

function parseIosTestflightAppSettings(body: Record<string, unknown>): {
  name: string;
  enabled: boolean;
  internal_only: boolean;
} {
  return {
    name: typeof body.name === "string" ? body.name.trim() : "",
    enabled: body.enabled !== false,
    internal_only: body.internalOnly !== false,
  };
}

function parseMobileAppInput(body: Record<string, unknown>): StoredMobileAppInput {
  const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
  const nested = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const iosBody = nested(body.ios);
  const androidBody = nested(body.android);
  const ios = iosBody ? parseMobileIosConfig(iosBody) : null;
  const android = androidBody ? {
    package_name: text(androidBody.packageName ?? androidBody.package_name),
    apk_path: text(androidBody.apkPath ?? androidBody.apk_path),
    snapshot_directory: text(androidBody.snapshotDirectory ?? androidBody.snapshot_directory),
    source_path: text(androidBody.sourcePath ?? androidBody.source_path),
    build_script: text(androidBody.buildScript ?? androidBody.build_script),
  } : null;
  return {
    name: text(body.name), enabled: body.enabled !== false, ios, android,
  };
}

function parseMobileAppPatch(body: Record<string, unknown>, existing: StoredMobileApp): Partial<StoredMobileAppInput> {
  const input = parseMobileAppInput(body);
  const android = body.android;
  if (input.android && existing.android && android && typeof android === "object" && !Array.isArray(android)) {
    const fields = android as Record<string, unknown>;
    if (!("sourcePath" in fields) && !("source_path" in fields)) input.android.source_path = existing.android.source_path;
    if (!("buildScript" in fields) && !("build_script" in fields)) input.android.build_script = existing.android.build_script;
  }
  return input;
}

function parseMobileIosConfig(body: Record<string, unknown>): StoredMobileIosConfig {
  const text = (key: string): string => typeof body[key] === "string" ? String(body[key]).trim() : "";
  const projectPath = text("projectPath") || text("project_path");
  const targetName = text("targetName") || text("target_name") || "App";
  const configuration = text("configuration") || "PersonalRelease";
  const projectDirectory = projectPath.endsWith(".xcodeproj") || projectPath.endsWith(".xcworkspace") ? dirname(projectPath) : projectPath;
  const infoPlistPath = text("infoPlistPath") || text("info_plist_path") || deriveIosTestflightInfoPlist(projectPath, targetName, configuration) || join(targetName, "Info.plist");
  return {
    app_store_name: text("appStoreName") || text("app_store_name"), source_path: text("sourcePath") || text("source_path"),
    project_path: projectPath, build_directory: text("buildDirectory") || text("build_directory") || join(projectDirectory, "build", "testflight"),
    public_directory: text("publicDirectory") || text("public_directory") || join(projectDirectory, dirname(infoPlistPath), "public"),
    bundle_id: text("bundleId") || text("bundle_id"), team_id: text("teamId") || text("team_id"),
    scheme: text("scheme") || "App", configuration, target_name: targetName, info_plist_path: infoPlistPath,
    internal_only: body.internalOnly !== false && body.internal_only !== false,
  };
}

function toIosTestflightApp(app: StoredMobileApp): StoredIosTestflightApp {
  if (!app.ios) throw new Error("该 App 未配置 iOS。");
  return {
    id: app.id, name: app.name, ...app.ios, enabled: app.enabled,
    created_at: app.created_at, updated_at: app.updated_at,
  };
}

function deriveIosTestflightInfoPlist(projectPath: string, targetName: string, configuration: string): string | null {
  try {
    const project = readFileSync(join(projectPath, "project.pbxproj"), "utf8");
    const escaped = configuration.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const blocks = [...project.matchAll(new RegExp(`\\/\\*\\s*${escaped}\\s*\\*\\/\\s*=\\s*\\{\\s*isa = XCBuildConfiguration;[\\s\\S]*?buildSettings = \\{([\\s\\S]*?)\\n\\s*\\};\\s*name = ${escaped};\\s*\\};`, "g"))];
    const block = blocks.map((match) => match[1]).find((value) => value.includes(`PRODUCT_NAME = ${targetName};`));
    const info = block?.match(/^\s*INFOPLIST_FILE\s*=\s*"?([^";\n]+)"?;/m)?.[1]?.trim();
    return info || null;
  } catch {
    return null;
  }
}

function linkToolErrorDetails(error: unknown): { status: number; message: string } {
  if (error instanceof LinkToolError) return { status: error.statusCode, message: error.message };
  return { status: 502, message: "链接访问失败，请检查链接、VPN 或代理设置。" };
}

function isSpaRoute(pathname: string): boolean {
  return pathname === "/"
    || pathname === "/index.html"
    || pathname === "/pair-admin"
    || pathname === "/system-management"
    || pathname === "/system-management/devices"
    || pathname === "/system-management/shortcuts"
    || pathname === "/system-management/usage"
    || pathname === "/system-management/health"
    || pathname === "/system-management/host-processes"
    || pathname === "/system-management/host"
    || pathname === "/system-management/backups"
    || pathname === "/system-management/workspaces"
    || pathname === "/system-management/sessions"
    || pathname === "/system-management/settings"
    || pathname === "/system-management/apps"
    || pathname === "/system-management/app-tools"
    || pathname === "/system-management/testflight"
    || pathname === "/system-management/automations"
    || pathname === "/system-management/machines"
    || pathname === "/direct-tasks"
    || pathname === "/system-management/projects"
    || pathname === "/tasks"
    || pathname === "/requirements"
    || pathname === "/composer-transfer"
    || pathname === "/personal"
    || pathname === "/shared-space"
    || /^\/tasks\/(?:desk|direct|aamp)\/[^/]+$/.test(pathname)
    || pathname === "/codex-history"
    || /^\/codex-history\/[^/]+\/[^/]+$/.test(pathname)
    || pathname === "/demos"
    || pathname === "/remote-desktop"
    || pathname === "/ssh"
    || pathname.startsWith("/ssh/")
    || pathname === "/link-tools"
    || pathname === "/system-management/jj"
    || pathname === "/system-management/uploads"
    || pathname === "/tmux-dashboard"
    || (pathname.startsWith("/tmux-dashboard/")
      && !pathname.startsWith("/tmux-dashboard/api/")
      && pathname !== "/tmux-dashboard/terminal");
}

function isTaskState(value: string): value is TaskState {
  return TASK_STATES.includes(value as TaskState);
}

function isAampTaskStatus(value: string): value is AampTaskStatus {
  return AAMP_TASK_STATUSES.includes(value as AampTaskStatus);
}

function cleanParam(value: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized.slice(0, 200) : undefined;
}

function parseCodexHistoryValues(values: string[]): string[] | undefined {
  const parsed = values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  return parsed.length > 0 ? [...new Set(parsed)] : undefined;
}

function parseCodexHistorySources(values: string[]): typeof CODEX_HISTORY_DEFAULT_SOURCE_KINDS {
  const parsed = parseCodexHistoryValues(values) ?? [...CODEX_HISTORY_DEFAULT_SOURCE_KINDS];
  const invalid = parsed.find((value) => !CODEX_HISTORY_SOURCE_KINDS.includes(value as typeof CODEX_HISTORY_SOURCE_KINDS[number]));
  if (invalid) {
    throw new Error(`未知 Codex thread 来源：${invalid}；可选值：${CODEX_HISTORY_SOURCE_KINDS.join(", ")}`);
  }
  return parsed as typeof CODEX_HISTORY_DEFAULT_SOURCE_KINDS;
}

function parseCodexHistoryStatuses(values: string[]): string[] | undefined {
  const parsed = parseCodexHistoryValues(values);
  if (!parsed) return undefined;
  const invalid = parsed.find((value) => !CODEX_HISTORY_STATUS_TYPES.includes(value as typeof CODEX_HISTORY_STATUS_TYPES[number]));
  if (invalid) {
    throw new Error(`未知 Codex thread 状态：${invalid}；可选值：${CODEX_HISTORY_STATUS_TYPES.join(", ")}`);
  }
  return parsed;
}

function parseCodexHistoryArchived(value: string | null): CodexHistoryArchivedFilter {
  const normalized = value?.trim() || "active";
  if (normalized !== "active" && normalized !== "archived" && normalized !== "all") {
    throw new Error("archived must be active, archived, or all");
  }
  return normalized;
}

function parseCodexHistorySortKey(value: string | null): "created_at" | "updated_at" | "recency_at" {
  const normalized = value?.trim() || "recency_at";
  if (normalized !== "created_at" && normalized !== "updated_at" && normalized !== "recency_at") {
    throw new Error("sort must be created_at, updated_at, or recency_at");
  }
  return normalized;
}

function parseCodexHistorySortDirection(value: string | null): "asc" | "desc" {
  const normalized = value?.trim() || "desc";
  if (normalized !== "asc" && normalized !== "desc") {
    throw new Error("direction must be asc or desc");
  }
  return normalized;
}

function parseCodexHistoryCwds(values: string[]): string[] | undefined {
  const parsed = parseCodexHistoryValues(values)?.map((value) => resolve(value));
  return parsed && parsed.length > 0 ? parsed : undefined;
}

function parseInteger(
  value: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

function constantTimeTokenMatches(value: string, expected: string): boolean {
  const actualBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}

function isProjectStatus(value: unknown): value is ProjectStatus {
  return typeof value === "string" && PROJECT_STATUSES.includes(value as ProjectStatus);
}

function publicShortcutGroup(group: StoredShortcutGroup): Record<string, unknown> {
  return {
    id: group.id,
    title: group.title,
    icon: group.icon,
    description: group.description,
    surface: group.surface,
    layout: group.layout,
    sortOrder: group.sort_order,
    enabled: group.enabled,
    builtIn: group.built_in,
    createdAt: group.created_at,
    updatedAt: group.updated_at,
  };
}

function publicShortcut(shortcut: StoredShortcut): Record<string, unknown> {
  return {
    id: shortcut.id,
    groupId: shortcut.group_id,
    title: shortcut.title,
    detail: shortcut.detail,
    kind: shortcut.kind,
    value: shortcut.value,
    enabled: shortcut.enabled,
    builtIn: shortcut.built_in,
    dangerous: shortcut.dangerous,
    actionKey: shortcut.action_key,
    displayMode: shortcut.display_mode,
    sortOrder: shortcut.sort_order,
    operationCount: shortcut.operation_count,
    createdAt: shortcut.created_at,
    updatedAt: shortcut.updated_at,
  };
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  return value;
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("text value is invalid");
  return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return value === undefined ? undefined : requiredBoolean(value, "boolean");
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
  return value;
}

function optionalInteger(value: unknown): number | undefined {
  return value === undefined ? undefined : requiredInteger(value, "integer");
}

function requiredInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`${field} must be an integer`);
  return value as number;
}

function requiredShortcutKind(value: unknown): ShortcutKind {
  if (typeof value !== "string" || !SHORTCUT_KINDS.includes(value as ShortcutKind)) {
    throw new Error("kind is invalid");
  }
  return value as ShortcutKind;
}

function optionalShortcutSurface(value: unknown): ShortcutSurface | undefined {
  return value === undefined ? undefined : requiredShortcutSurface(value);
}

function requiredShortcutSurface(value: unknown): ShortcutSurface {
  if (typeof value !== "string" || !SHORTCUT_SURFACES.includes(value as ShortcutSurface)) {
    throw new Error("surface is invalid");
  }
  return value as ShortcutSurface;
}

function optionalShortcutDisplayMode(value: unknown): ShortcutDisplayMode | undefined {
  return value === undefined ? undefined : requiredShortcutDisplayMode(value);
}

function requiredShortcutDisplayMode(value: unknown): ShortcutDisplayMode {
  if (typeof value !== "string" || !SHORTCUT_DISPLAY_MODES.includes(value as ShortcutDisplayMode)) {
    throw new Error("displayMode is invalid");
  }
  return value as ShortcutDisplayMode;
}

function requiredShortcutMovePosition(value: unknown): "start" | "end" {
  if (value !== "start" && value !== "end") throw new Error("position must be start or end");
  return value;
}

function optionalShortcutGroupLayout(value: unknown): ShortcutGroupLayout | undefined {
  return value === undefined ? undefined : requiredShortcutGroupLayout(value);
}

function requiredShortcutGroupLayout(value: unknown): ShortcutGroupLayout {
  if (typeof value !== "string" || !SHORTCUT_GROUP_LAYOUTS.includes(value as ShortcutGroupLayout)) {
    throw new Error("layout is invalid");
  }
  return value as ShortcutGroupLayout;
}

function normalizeProjectPath(value: string): string | undefined {
  let path = value.trim();
  if (path === "~") path = homedir();
  else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : undefined;
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function readJsonBody(request: IncomingMessage, maxBytes = 32 * 1024): Promise<Record<string, unknown>> {
  const contentLength = request.headers["content-length"];
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error("request body too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(bytes);
  }
  const body = Buffer.concat(chunks, size).toString("utf8");
  if (!body.trim()) return {};
  const parsed = JSON.parse(body) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function readBinaryBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let sizeBytes = 0;
    let failed = false;
    request.on("data", (chunk: Buffer | string) => {
      if (failed) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += buffer.length;
      if (sizeBytes > maxBytes) {
        failed = true;
        chunks.length = 0;
        reject(new Error("attachment exceeds size limit"));
        request.resume();
        return;
      }
      chunks.push(buffer);
    });
    request.once("end", () => {
      if (!failed) resolvePromise(Buffer.concat(chunks, sizeBytes));
    });
    request.once("error", (error) => {
      if (!failed) reject(error);
    });
  });
}

function sanitizeAttachmentFileName(value: string): string {
  const basename = value.replaceAll("\\", "/").split("/").pop() ?? "";
  return basename.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180);
}

function normalizeAttachmentMimeType(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  const mimeType = raw?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mimeType)
    ? mimeType
    : "application/octet-stream";
}

function buildPairingUrl(request: IncomingMessage, code: string): string {
  const protocolHeader = firstHeaderValue(request.headers["x-forwarded-proto"]);
  const protocol = protocolHeader?.toLowerCase() === "https" ? "https" : "http";
  const configuredHost = firstHeaderValue(request.headers["x-forwarded-host"])
    ?? request.headers.host
    ?? "localhost";
  const url = new URL(`${protocol}://${configuredHost}/`);
  url.hash = "pair=" + encodeURIComponent(code);
  return url.toString();
}

function nativeSshLogRoute(pathname: string): { route: string; sessionId?: string } | null {
  const plain = new Set([
    "/api/codex/homes", "/api/codex/usage", "/api/skills",
    "/tmux-dashboard/api/codex-homes", "/tmux-dashboard/api/sessions",
    "/tmux-dashboard/api/sessions/suspended", "/tmux-dashboard/api/attachments/uploads",
  ]);
  if (plain.has(pathname)) return { route: pathname };
  const session = /^\/tmux-dashboard\/api\/sessions\/(?:%24|\$)(\d{1,16})(?:\/(identity|skills|codex-account(?:\/check)?|git-changes(?:\/(?:content|download))?|files(?:\/(?:upload|download))?|resurrect\/save|suspend|resume|composer))?$/i.exec(pathname);
  if (session) return { route: `/tmux-dashboard/api/sessions/:session${session[2] ? `/${session[2]}` : ""}`, sessionId: `$${session[1]}` };
  if (/^\/tmux-dashboard\/api\/attachments\/uploads\/[a-f0-9-]{1,64}(?:\/complete)?$/i.test(pathname)) {
    return { route: pathname.endsWith("/complete")
      ? "/tmux-dashboard/api/attachments/uploads/:upload/complete"
      : "/tmux-dashboard/api/attachments/uploads/:upload" };
  }
  return null;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const normalized = raw?.split(",", 1)[0]?.trim();
  return normalized || undefined;
}

function normalizeTaskRelativePath(value: string): string {
  const normalized = value.replaceAll(String.fromCharCode(92), "/");
  if (
    Buffer.byteLength(normalized, "utf8") > 4_096
    || normalized.startsWith("/")
    || /^[A-Za-z]:/.test(normalized)
    || normalized.includes(String.fromCharCode(0))
  ) {
    throw new TaskFileRequestError(400, "Use a path inside the task directory.");
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) {
    throw new TaskFileRequestError(400, "Parent directory traversal is not allowed.");
  }
  return parts.filter((part) => part && part !== ".").join(sep);
}

function isTaskPathInside(rootPath: string, candidatePath: string): boolean {
  const relativePath = relative(rootPath, candidatePath);
  return relativePath === ""
    || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

function taskImageContentType(extension: string): string | null {
  switch (extension) {
    case "apng": return "image/apng";
    case "avif": return "image/avif";
    case "bmp": return "image/bmp";
    case "gif": return "image/gif";
    case "jpeg":
    case "jpg": return "image/jpeg";
    case "png": return "image/png";
    case "webp": return "image/webp";
    default: return null;
  }
}

function sendTaskFileError(response: ServerResponse, error: unknown): void {
  if (error instanceof TaskFileRequestError) {
    sendJson(response, error.statusCode, { error: error.message });
    return;
  }
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  if (code === "ENOENT" || code === "ENOTDIR") {
    sendJson(response, 404, { error: "File or directory not found." });
    return;
  }
  if (code === "EACCES" || code === "EPERM") {
    sendJson(response, 403, { error: "Permission denied for this file or directory." });
    return;
  }
  sendJson(response, 500, { error: "Could not read project files." });
}

function attachmentFileExtension(fileName: string, mimeType: string): string {
  const knownExtensions: Record<string, string> = {
    "image/avif": ".avif",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
  };
  const knownExtension = knownExtensions[mimeType];
  if (knownExtension) return knownExtension;
  const extension = extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".blob";
}

function isPreviewableImage(mimeType: string): boolean {
  return [
    "image/avif",
    "image/bmp",
    "image/gif",
    "image/heic",
    "image/heif",
    "image/jpeg",
    "image/png",
    "image/webp",
  ].includes(mimeType);
}

function attachmentDisposition(fileName: string, inline: boolean): string {
  const fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function publicWebTaskAttachment(attachment: StoredWebTaskAttachment) {
  return {
    attachment_id: attachment.attachment_id,
    file_name: attachment.file_name,
    mime_type: attachment.mime_type,
    size_bytes: attachment.size_bytes,
  };
}

function publicBackupMetadata(metadata: BridgeBackupMetadata | BridgeBackupVerification) {
  return {
    scope: metadata.scope,
    source: metadata.source,
    formatVersion: metadata.formatVersion,
    programVersion: metadata.programVersion,
    createdAt: metadata.createdAt,
    databaseBytes: metadata.databaseBytes,
    attachmentCount: metadata.attachmentCount,
    attachmentBytes: metadata.attachmentBytes,
    attachmentCountsByKind: metadata.attachmentCountsByKind,
    schemaFingerprint: metadata.schemaFingerprint,
    contentHashesVerified: "contentHashesVerified" in metadata ? metadata.contentHashesVerified : true,
  };
}

function isSafeBackupId(value: string): boolean {
  return value.length > 0 && value.length <= 160 && value !== "." && value !== ".."
    && !/[\\/\u0000-\u001f\u007f]/u.test(value);
}

function setSecurityHeaders(response: ServerResponse, styleNonce?: string): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self'; style-src 'self'${styleNonce ? " 'nonce-" + styleNonce + "'" : ""}; connect-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'`,
  );
}

function setStaticHeaders(response: ServerResponse, contentType: string): void {
  setSecurityHeaders(response);
  response.setHeader("Content-Type", contentType);
  response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
}

function setEventStreamHeaders(response: ServerResponse): void {
  setSecurityHeaders(response);
  response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  response.setHeader("Cache-Control", "no-cache, no-store");
  response.setHeader("Connection", "keep-alive");
  response.setHeader("X-Accel-Buffering", "no");
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  setSecurityHeaders(response);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(value));
}

function sendHtml(response: ServerResponse, value: string): void {
  // CodeMirror injects its theme as a stylesheet when a read-only view mounts.
  const nonce = randomUUID().replaceAll("-", "");
  setSecurityHeaders(response, nonce);
  response.statusCode = 200;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(value.replace("<head>", `<head><meta name="bridge-style-nonce" nonce="${nonce}">`));
}

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".json":
      return "application/json; charset=utf-8";
    case ".map":
      return "application/json; charset=utf-8";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

function findWebRoot(): string {
  const projectRoot = resolveBridgeProjectRoot(import.meta.url);
  const candidates = [
    resolve(projectRoot, "dist", "web"),
    resolve(process.cwd(), "dist", "web"),
    resolve(projectRoot, "web"),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, "index.html"))) ?? candidates[0];
}

function directTaskView(task: StoredBridgeTask) {
  return {
    source: "direct" as const, id: task.bridge_task_id, text: task.text, status: task.status,
    thread_id: task.thread_id, attempt: task.attempt, sender_name: task.sender_name,
    last_progress_text: task.last_progress_text, last_progress_at: task.last_progress_at,
    card_state: task.card_state, final_response: task.final_response, error: task.error,
    initial_final_response: task.initial_final_response,
    created_at: task.created_at, updated_at: task.updated_at,
  };
}

function aampTaskView(task: StoredAampTask) {
  return {
    source: "aamp" as const,
    id: task.aamp_task_id,
    text: task.user_text,
    status: task.status,
    last_progress_text: task.last_delta_text || null,
    error: task.error_msg,
    image_count: task.image_local_paths.length,
    created_at: task.created_at,
    updated_at: task.updated_at,
  };
}
