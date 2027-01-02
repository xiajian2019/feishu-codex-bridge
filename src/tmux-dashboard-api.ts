import { constants, createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, realpath, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Transform, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { stripVTControlCharacters } from "node:util";
import { DownloadUploadError, DownloadUploadsService } from "./download-uploads.js";
import { ComposerTransferError, ComposerTransferStore } from "./composer-transfer.js";
import { ComposerAssetStore, type ComposerAssetContext } from "./composer-assets.js";
import { CodexProcessError, CodexProcessManager } from "./codex-processes.js";
import {
  localPaneReader, PaneReadError, readSessionChat, readTerminalPreview, verifySessionBinding, type PaneReader, type SessionHistoryReader,
} from "./tmux-conversation.js";
import {
  ensureLiveAuthorization, localLiveSession, pastedPromptMatches, readLiveSession, verifyLiveAction,
  type LiveRequest, type LiveSessionSource,
} from "./tmux-live-session.js";
import type { SessionChatAction } from "./session-chat-types.js";
import { SshFallbackSnapshots } from "./ssh-session-fallback-snapshots.js";
import {
  tmuxResurrectController,
  TmuxResurrectUnavailableError,
  type TmuxResurrectController,
} from "./tmux-resurrect.js";

import { getBunRuntime, type BunSubprocess, type BunTerminal } from "./bun-runtime.js";
import { isNativeAppOrigin } from "./mobile-auth.js";
import { discoverCodexHistoryHomes, type CodexHistoryHome } from "./codex-history.js";
import { codexSkillScopeKeys, discoverCodexSkills, type CodexSkillScope } from "./codex-skills.js";
import { GitWorkspaceError, inspectGitChanges, openGitChangeFile, previewGitChangeFile, inspectTaskSourceDirectory, resolveGitCommonDirectory, resolveGitRoot, verifyTaskWorkspace } from "./git-workspaces.js";
import type { StateDatabase, StoredComposerTransfer } from "./db.js";
import type { Logger, StoredTask, StoredTmuxSession, StoredTmuxSessionAction, WebTaskSubmission } from "./types.js";
import {
  parseTmuxReviewAnchor,
  parseTmuxReviewTarget,
  reviewAnchorMismatch,
  tmuxReviewTargetMismatch,
  type TmuxReviewAnchor,
  type TmuxReviewTarget,
} from "./tmux-review.js";
import * as tmux from "./tmux-dashboard.js";
import { describePreview, FilePreviewError, isPathInside, openPreviewFile } from "./tmux-file-preview.js";
import { createRequirementTmux } from "./tmux-requirements.js";

const API_PREFIX = "/tmux-dashboard/api";
const MAX_SESSION_FILE_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_SUBMISSION_BYTES = 32 * 1024;
const MAX_CODEX_WORKTREE_TASK_DESCRIPTION_LENGTH = 20_000;
const MAX_GIT_REVIEW_ANCHORS = 20;
const MAX_SCROLL_DIAGNOSTIC_EXPORT_BYTES = 5 * 1024 * 1024;
const MAX_SCROLL_DIAGNOSTIC_ENTRIES = 2_000;
const CODEX_SKILL_SOURCE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const CODEX_SKILL_REFRESH_RETRY_MS = 60 * 1_000;
const CODEX_HOME_OPTIONS_CACHE_MS = 30 * 1_000;
const SUBMIT_FAST_FLUSH_WINDOW_MS = 5_000;
const SUBMIT_FAST_FLUSH_IDLE_MS = 250;
const MAX_TERMINAL_INPUT_BYTES = 32 * 1024;
// Codex's paste-burst handler suppresses Enter briefly after rapid pasted input.
// Keep the synthetic submit outside that window so it is handled as submit.
const TERMINAL_PASTE_SETTLE_MS = 180;
const NEW_COMMAND_POLL_MS = 200;
const NEW_COMMAND_WATCH_MS = 6_000;
const TERMINAL_HEARTBEAT_INTERVAL_MS = 30_000;
const TERMINAL_HISTORY_ROWS = 2_000;
const TERMINAL_HISTORY_INITIAL_DELAY_MS = 60;
const TERMINAL_HISTORY_UPDATE_DELAY_MS = 800;
const TERMINAL_HISTORY_MIN_INTERVAL_MS = 2_000;
const TERMINAL_HISTORY_MAX_STALE_MS = 5_000;
const TERMINAL_HISTORY_CAPTURE_TIMEOUT_MS = 5_000;
const SHELL_TERMINAL_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;
const CODEX_WORKTREE_TASK_DIRECTORY = join(tmpdir(), "feishu-codex-bridge", "codex-worktree-tasks");
const TERMINAL_SHORTCUT_SEQUENCES: Readonly<Record<string, string>> = Object.freeze({
  "codex-escape": "\u001b",
  "codex-interrupt": "\u0003",
  "codex-enter": "\r",
  "codex-tab": "\t",
  "codex-home": "\u001b[H",
  "codex-shift-tab": "\u001b[Z",
  "codex-up": "\u001b[A",
  "codex-down": "\u001b[B",
  "codex-left": "\u001b[D",
  "codex-right": "\u001b[C",
  "codex-answer": "\u001b[1;2D",
  "codex-prompt-back": "\u001b[1;2C",
  "codex-warnings": "\u001bOQ",
  "ctrl-d": "\u0004",
  "ctrl-z": "\u001a",
  "ctrl-l": "\u000c",
  "ctrl-a": "\u0001",
  "ctrl-e": "\u0005",
  "ctrl-r": "\u0012",
  "ctrl-w": "\u0017",
  "tmux-new-window": "\u0002c",
  "tmux-next-window": "\u0002n",
  "tmux-previous-window": "\u0002p",
  "tmux-window-list": "\u0002w",
  "tmux-zoom-pane": "\u0002z",
  "tmux-detach": "\u0002d",
  "tmux-send-prefix": "\u0002\u0002",
  "tmux-rotate-pane": "\u0002o",
  "tmux-suspend": "\u0002\u001a",
  "tmux-break-pane": "\u0002!",
  "tmux-split-horizontal": "\u0002\"",
  "tmux-list-buffers": "\u0002#",
  "tmux-rename-session": "\u0002$",
  "tmux-split-vertical": "\u0002%",
  "tmux-kill-window": "\u0002&",
  "tmux-select-window-prompt": "\u0002'",
  "tmux-previous-session": "\u0002(",
  "tmux-next-session": "\u0002)",
  "tmux-new-floating-pane": "\u0002*",
  "tmux-rename-window": "\u0002,",
  "tmux-delete-buffer": "\u0002-",
  "tmux-move-window-prompt": "\u0002.",
  "tmux-window-0": "\u00020",
  "tmux-window-1": "\u00021",
  "tmux-window-2": "\u00022",
  "tmux-window-3": "\u00023",
  "tmux-window-4": "\u00024",
  "tmux-window-5": "\u00025",
  "tmux-window-6": "\u00026",
  "tmux-window-7": "\u00027",
  "tmux-window-8": "\u00028",
  "tmux-window-9": "\u00029",
  "tmux-command-prompt": "\u0002:",
  "tmux-last-pane": "\u0002;",
  "tmux-choose-buffer": "\u0002=",
  "tmux-list-keys": "\u0002?",
  "tmux-detach-client": "\u0002D",
  "tmux-last-session": "\u0002L",
  "tmux-copy-mode": "\u0002[",
  "tmux-paste-buffer": "\u0002]",
  "tmux-find-window": "\u0002f",
  "tmux-display-window-info": "\u0002i",
  "tmux-last-window": "\u0002l",
  "tmux-mark-pane": "\u0002m",
  "tmux-clear-mark": "\u0002M",
  "tmux-display-pane-index": "\u0002q",
  "tmux-refresh-client": "\u0002r",
  "tmux-choose-session": "\u0002s",
  "tmux-display-time": "\u0002t",
  "tmux-set-pane-title": "\u0002T",
  "tmux-kill-pane": "\u0002x",
  "tmux-choose-tree": "\u0002\t",
  "tmux-swap-pane-up": "\u0002{",
  "tmux-swap-pane-down": "\u0002}",
  "tmux-floating-g1": "\u0002g1",
  "tmux-floating-g2": "\u0002g2",
  "tmux-floating-g3": "\u0002g3",
  "tmux-floating-g4": "\u0002g4",
  "tmux-floating-up": "\u0002g\u001b[A",
  "tmux-floating-down": "\u0002g\u001b[B",
  "tmux-floating-left": "\u0002g\u001b[D",
  "tmux-floating-right": "\u0002g\u001b[C",
  "tmux-show-messages": "\u0002~",
  "tmux-copy-mode-page-up": "\u0002\u001b[5~",
  "tmux-select-pane-up": "\u0002\u001b[A",
  "tmux-select-pane-down": "\u0002\u001b[B",
  "tmux-select-pane-left": "\u0002\u001b[D",
  "tmux-select-pane-right": "\u0002\u001b[C",
  "tmux-layout-m1": "\u0002\u001b1",
  "tmux-layout-m2": "\u0002\u001b2",
  "tmux-layout-m3": "\u0002\u001b3",
  "tmux-layout-m4": "\u0002\u001b4",
  "tmux-layout-m5": "\u0002\u001b5",
  "tmux-layout-m6": "\u0002\u001b6",
  "tmux-layout-m7": "\u0002\u001b7",
  "tmux-next-layout": "\u0002 ",
  "tmux-next-alert-window": "\u0002\u001bn",
  "tmux-rotate-pane-backward": "\u0002\u001bo",
  "tmux-previous-alert-window": "\u0002\u001bp",
  "tmux-resize-pane-up": "\u0002\u001b[1;5A",
  "tmux-resize-pane-down": "\u0002\u001b[1;5B",
  "tmux-resize-pane-left": "\u0002\u001b[1;5D",
  "tmux-resize-pane-right": "\u0002\u001b[1;5C",
  "tmux-resize-pane-5-up": "\u0002\u001b[1;3A",
  "tmux-resize-pane-5-down": "\u0002\u001b[1;3B",
  "tmux-resize-pane-5-left": "\u0002\u001b[1;3D",
  "tmux-resize-pane-5-right": "\u0002\u001b[1;3C",
});

function resolveCodexWorktreeExecutable(configured?: string): string {
  const requested = configured?.trim() || process.env.CODEX_WORKTREE_CLI?.trim();
  if (requested) return requested;
  const personalExecutable = join(homedir(), ".codex", "bin", "codex-worktree");
  return existsSync(personalExecutable) ? personalExecutable : "codex-worktree";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const ATTACHMENT_DIRECTORY = join(homedir(), ".feishu-codex-bridge", "tmux-dashboard-attachments");
const LEGACY_ATTACHMENT_DIRECTORY = join(tmpdir(), "feishu-codex-bridge", "tmux-dashboard-attachments");
const IMAGE_ATTACHMENT_FILENAME = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.(?:avif|bmp|gif|heic|heif|jpe?g|png|webp)$/i;
const IMAGE_ATTACHMENT_TAG = /<image name=\[Image #(\d+)\] path="([^"\r\n]+)">/g;
const SUBMISSION_ATTACHMENT_TAG = /<(?:image name=\[Image #\d+\]|file name="[^"\r\n]*") path="([^"\r\n]+)">/g;

class DashboardBodyError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message);
  }
}

/** Optional optimistic identity guard for clients which retain a tmux Session ID. */
function expectedSessionCreatedAt(request: IncomingMessage): number | undefined {
  const raw = request.headers["x-bridge-session-created-at"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new DashboardBodyError("Invalid Session creation time.", 400);
  }
  return Number(raw);
}

function assertExpectedSessionCreatedAt(request: IncomingMessage, createdAt: number | undefined): void {
  const expected = expectedSessionCreatedAt(request);
  if (expected !== undefined && (createdAt === undefined || expected !== createdAt)) {
    throw new DashboardBodyError("Session 已结束或重建，请刷新后重试。", 409);
  }
}

interface TerminalData {
  sessionId: string;
  sessionCreatedAt: number;
  sessionRecordId: string;
  deviceId: string | null;
  cols: number;
  rows: number;
  historyCache?: boolean;
  terminal?: BunTerminal;
  proc?: BunSubprocess;
  isAuthorized: () => boolean;
}

interface ShellTerminalData {
  sessionId: string;
  workingDirectory: string;
  cols: number;
  rows: number;
  terminal?: BunTerminal;
  proc?: BunSubprocess;
  minimized?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  isAuthorized: () => boolean;
}

export interface TmuxDashboardApiOptions {
  db: StateDatabase;
  logger?: Logger;
  /** Internal deadline override for isolated stalled-query tests. */
  sessionListTimeoutMs?: number;
  /** Isolated attachment storage for fixture servers. */
  attachmentDirectory?: string;
  createTaskFromSession?: (input: WebTaskSubmission, source: {
    directory: string;
    tmuxSessionId: string;
    expectedDirectory: string;
    expectedBaseSha: string;
  }) => Promise<StoredTask>;
  operations?: Pick<typeof tmux, "createSession" | "findSession" | "killSession" | "listSessions">
    & Partial<Pick<typeof tmux, "getActivePaneId" | "getCurrentPanePath" | "inspectCodexHome" | "setCodexHomeForSession" | "capturePane" | "capturePaneView" | "inspectReviewPane" | "pasteTextToPane" | "sendEnterToPane" | "updateSession">>;
  terminalRuntime?: Pick<ReturnType<typeof getBunRuntime>, "spawn">;
  /** Fake tmux fixtures never probe the host's terminals or processes. */
  paneReader?: PaneReader;
  liveSession?: LiveSessionSource;
  /** Internal interval override for bounded connection-liveness tests. */
  heartbeatIntervalMs?: number;
  /** Injectable for tests; production discovers the local Codex homes. */
  discoverCodexHomes?: () => CodexHistoryHome[];
  codexProcesses?: Pick<CodexProcessManager, "list" | "inspectMemory" | "terminate">;
  /** Absolute path or executable name used for the optional initial Session task. */
  codexWorktreeExecutable?: string;
  /** Injectable for tests; production delegates explicit Session snapshots to tmux-resurrect. */
  resurrect?: TmuxResurrectController;
  /** Isolated SSH fallback snapshots; injectable for deterministic tests. */
  sshFallbackSnapshots?: Pick<SshFallbackSnapshots, "list" | "restore" | "endSuspended"> | null;
  /** @deprecated Session listing never restores snapshots; use the explicit CLI or resume action. */
  autoRestoreSessions?: boolean;
  /** Allow explicit Session snapshot actions without automatic startup restoration. */
  manageSessionSnapshots?: boolean;
}

export interface TerminalHeartbeatPeer {
  readyState: number;
  ping(): void;
  terminate(): void;
  on(event: "pong", listener: () => void): unknown;
  off(event: "pong", listener: () => void): unknown;
}

export function startTerminalHeartbeat(
  peer: TerminalHeartbeatPeer,
  intervalMs = TERMINAL_HEARTBEAT_INTERVAL_MS,
  schedule: typeof setInterval = setInterval,
  cancel: typeof clearInterval = clearInterval,
  isAuthorized: () => boolean = () => true,
): () => void {
  let stopped = false;
  let awaitingPong = false;
  let timer: ReturnType<typeof setInterval>;
  const onPong = (): void => { awaitingPong = false; };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    cancel(timer);
    peer.off("pong", onPong);
  };
  peer.on("pong", onPong);
  timer = schedule(() => {
    if (stopped) return;
    if (peer.readyState !== WebSocket.OPEN) {
      stop();
      return;
    }
    if (!isAuthorized()) {
      stop();
      peer.terminate();
      return;
    }
    if (awaitingPong) {
      stop();
      peer.terminate();
      return;
    }
    awaitingPong = true;
    try { peer.ping(); }
    catch {
      stop();
      peer.terminate();
    }
  }, intervalMs);
  return stop;
}

export class TmuxDashboardApi {
  private readonly db: StateDatabase;
  private readonly operations: NonNullable<TmuxDashboardApiOptions["operations"]>;
  private readonly terminalRuntime?: TmuxDashboardApiOptions["terminalRuntime"];
  private readonly heartbeatIntervalMs: number;
  private readonly createTaskFromSession?: TmuxDashboardApiOptions["createTaskFromSession"];
  private readonly discoverCodexHomes: () => CodexHistoryHome[];
  private readonly codexProcesses: Pick<CodexProcessManager, "list" | "inspectMemory" | "terminate">;
  private readonly websocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  private readonly clients = new Set<WebSocket>();
  private readonly terminalInputStates = new Map<string, { version: number; clients: number }>();
  private readonly paneReader?: PaneReader;
  private readonly paneReads = new Set<AbortController>();
  private readonly liveSession?: LiveSessionSource;
  private readonly liveActions = new Set<string>();
  private readonly clientAuthorizationChecks = new Map<WebSocket, () => boolean>();
  // Native file transfer and browser downloads need a GET URL. Keep the
  // absolute path server-side and bind it to one device, session and version.
  private readonly filePreviews = new Map<string, {
    deviceId: string | null; sessionId: string; createdAt: number; root: string;
    path: string; version: string; inline: "pdf" | "html" | null; expiresAt: number;
  }>();
  private readonly skillRefreshes = new Map<string, Promise<void>>();
  private readonly skillRefreshAttempts = new Map<string, number>();
  private codexHomeOptionsCache: { at: number; homes: CodexHistoryHome[] } | null = null;
  private sessionListRefresh: Promise<tmux.TmuxSession[]> | null = null;
  private sessionLifecycleQueue: Promise<unknown> = Promise.resolve();
  private sessionListGeneration = 0;
  private sessionListController?: AbortController;
  private readonly sessionListTimeoutMs: number;
  private readonly logger?: Logger;
  private readonly codexWorktreeExecutable: string;
  private readonly resurrect: TmuxResurrectController;
  private readonly sshFallbackSnapshots: Pick<SshFallbackSnapshots, "list" | "restore" | "endSuspended"> | null;
  private readonly manageSessionSnapshots: boolean;
  private stopped = false;
  private attachmentStorageReady: Promise<void> | null = null;
  private readonly attachmentDirectory: string;
  private readonly attachmentDirectories: string[];
  private readonly attachmentUploads: DownloadUploadsService;
  private readonly composerTransfers: ComposerTransferStore;
  private readonly composerAssets: ComposerAssetStore;

  constructor(options: TmuxDashboardApiOptions) {
    if (!options.db) throw new Error("TmuxDashboardApi requires the Bridge state database.");
    this.db = options.db;
    this.logger = options.logger;
    this.sessionListTimeoutMs = options.sessionListTimeoutMs ?? 5_000;
    this.attachmentDirectory = options.attachmentDirectory ?? ATTACHMENT_DIRECTORY;
    this.attachmentDirectories = options.attachmentDirectory ? [this.attachmentDirectory] : [ATTACHMENT_DIRECTORY, LEGACY_ATTACHMENT_DIRECTORY];
    this.attachmentUploads = new DownloadUploadsService({ directory: this.attachmentDirectory });
    this.composerTransfers = new ComposerTransferStore({ db: this.db, directory: join(this.attachmentDirectory, "composer-transfers") });
    this.composerAssets = new ComposerAssetStore({ db: this.db, transferDirectory: join(this.attachmentDirectory, "composer-transfers"), attachmentDirectory: this.attachmentDirectory, storageName: attachmentStorageName });
    this.terminalRuntime = options.terminalRuntime;
    this.paneReader = options.paneReader ?? (options.operations ? undefined : localPaneReader);
    this.liveSession = options.liveSession ?? (options.operations || options.paneReader ? undefined : localLiveSession);
    this.heartbeatIntervalMs = Number.isSafeInteger(options.heartbeatIntervalMs) && (options.heartbeatIntervalMs ?? 0) >= 10
      ? options.heartbeatIntervalMs!
      : TERMINAL_HEARTBEAT_INTERVAL_MS;
    this.createTaskFromSession = options.createTaskFromSession;
    this.discoverCodexHomes = options.discoverCodexHomes ?? (() => discoverCodexHistoryHomes());
    this.codexProcesses = options.codexProcesses ?? new CodexProcessManager();
    this.codexWorktreeExecutable = resolveCodexWorktreeExecutable(options.codexWorktreeExecutable);
    this.resurrect = options.resurrect ?? tmuxResurrectController;
    // Tests supplying fake tmux operations must not inspect the user's real
    // snapshot directory unless they explicitly inject a fixture store.
    this.sshFallbackSnapshots = options.sshFallbackSnapshots !== undefined
      ? options.sshFallbackSnapshots : options.operations ? null : new SshFallbackSnapshots();
    this.manageSessionSnapshots = options.manageSessionSnapshots ?? options.autoRestoreSessions ?? (!options.operations || Boolean(options.resurrect));
    this.operations = { ...tmux, ...options.operations };
  }

  private async submitInitialCodexWorktreeTask(session: tmux.TmuxSession, description: string): Promise<void> {
    const inspectReviewPane = this.operations.inspectReviewPane ?? tmux.inspectReviewPane;
    const pasteTextToPane = this.operations.pasteTextToPane ?? tmux.pasteTextToPane;
    const sendEnterToPane = this.operations.sendEnterToPane ?? tmux.sendEnterToPane;
    const pane = await inspectReviewPane(session.id, session);
    await mkdir(CODEX_WORKTREE_TASK_DIRECTORY, { recursive: true, mode: 0o700 });
    const taskFile = join(CODEX_WORKTREE_TASK_DIRECTORY, `task-${randomUUID()}.md`);
    await writeFile(taskFile, description, { encoding: "utf8", flag: "wx", mode: 0o600 });

    // Passing the textarea through a temporary Markdown file keeps multiline and
    // non-ASCII prompts out of the shell command line. Use --tmux-handoff when
    // the installed helper supports it, and preserve older helpers' invocation.
    // If setup fails before that handoff, this function removes the temporary
    // task file and keeps the original shell available for a retry.
    const quotedTaskFile = shellQuote(taskFile);
    const command = [
      "__bridge_codex_worktree_task() {",
      "  __bridge_codex_worktree_handoff=''",
      `  case "$(${shellQuote(this.codexWorktreeExecutable)} --help 2>/dev/null)" in *--tmux-handoff*) __bridge_codex_worktree_handoff='--tmux-handoff' ;; esac`,
      `  CODEX_WORKTREE_DELETE_TASK_FILE_AFTER_RUN=1 ${shellQuote(this.codexWorktreeExecutable)} \${__bridge_codex_worktree_handoff:+--tmux-handoff} --task-file ${quotedTaskFile}`,
      "  __bridge_codex_worktree_status=$?",
      `  rm -f ${quotedTaskFile}`,
      '  return "$__bridge_codex_worktree_status"',
      "}",
      "__bridge_codex_worktree_task",
      "__bridge_codex_worktree_status=$?",
      "unset -f __bridge_codex_worktree_task",
      '[ "$__bridge_codex_worktree_status" -eq 0 ]',
    ].join("\n");
    let commandBuffered = false;
    try {
      await pasteTextToPane(pane.paneId, command);
      commandBuffered = true;
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, TERMINAL_PASTE_SETTLE_MS));
      await sendEnterToPane(pane.paneId);
    } finally {
      // Once paste-buffer succeeds, leave the file for the shell wrapper. If
      // paste itself failed, no shell command can consume it.
      if (!commandBuffered) await unlink(taskFile).catch(() => undefined);
    }
  }

  /** Internal adapter for scheduled text; normal HTTP and WebSocket authorization remain unchanged. */
  public requirementTmux() {
    return createRequirementTmux({ db: this.db, operations: this.operations, attachmentDirectories: this.attachmentDirectories });
  }

  /** Keep a shared-space attachment available independently of the source message. */
  public async retainScheduledSharedAttachment(source: string, name: string, contentType: string, authorized: () => boolean): Promise<string> {
    await this.ensureAttachmentStorage();
    if (!authorized()) throw new Error("设备授权已失效。");
    const destination = join(this.attachmentDirectory, attachmentStorageName(name, contentType));
    try {
      await copyFile(source, destination, constants.COPYFILE_EXCL);
      await chmod(destination, 0o600);
      if (!authorized()) throw new Error("设备授权已失效。");
      return destination;
    } catch (error) {
      // COPYFILE_EXCL never owns a destination that was already present.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(destination).catch(() => undefined);
      throw error;
    }
  }

  /** Verify the live incarnation before resolving a shared attachment for Composer. */
  public async isLiveComposerSession(sessionId: string, createdAt: number): Promise<boolean> {
    if (!tmux.isSessionId(sessionId) || !Number.isSafeInteger(createdAt)) return false;
    const session = await this.operations.findSession(sessionId);
    return Boolean(session && session.id === sessionId && session.createdAt === createdAt && session.windows > 0);
  }

  public async getWorkspaceSessionSnapshot(): Promise<Array<{ sessionId: string; currentPath: string }>> {
    const sessions = await this.listLiveSessions();
    return Promise.all(sessions.map(async (session) => ({
      sessionId: session.id,
      currentPath: this.operations.getCurrentPanePath
        ? await this.operations.getCurrentPanePath(session.id, session)
        : session.cwd,
    })));
  }

  /** Public capability-token API used by the phone upload page. */
  public async handlePublicComposerTransferRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const transferToken = firstHeaderValue(request.headers["x-bridge-transfer-token"]);
    try {
      if (request.method === "POST" && url.pathname === "/api/composer-transfers/claim") {
        const body = await readJsonBody(request);
        const code = typeof body.code === "string" ? body.code : firstHeaderValue(request.headers["x-bridge-transfer-code"]);
        if (!code) throw new ComposerTransferError(400, "接收码不能为空。");
        sendJson(response, 200, this.composerTransfers.claim(code, firstHeaderValue(request.headers["x-bridge-client"]) ?? null));
        return;
      }
      const textMatch = /^\/api\/composer-transfers\/([^/]+)\/text$/.exec(url.pathname);
      if (request.method === "POST" && textMatch) {
        if (!transferToken) throw new ComposerTransferError(401, "缺少手机传输凭证。");
        const body = await readJsonBody(request);
        sendJson(response, 200, publicComposerTransfer(this.composerTransfers.setText(decodeURIComponent(textMatch[1]!), transferToken, body.text)));
        return;
      }
      const itemMatch = /^\/api\/composer-transfers\/([^/]+)\/items(?:\/([^/]+))?(?:\/complete)?$/.exec(url.pathname);
      if (itemMatch) {
        if (!transferToken) throw new ComposerTransferError(401, "缺少手机传输凭证。");
        const transferId = decodeURIComponent(itemMatch[1]!);
        const itemId = itemMatch[2] ? decodeURIComponent(itemMatch[2]) : null;
        const completing = url.pathname.endsWith("/complete");
        if (request.method === "POST" && !itemId) {
          const body = await readJsonBody(request);
          sendJson(response, 201, publicComposerTransferItem(await this.composerTransfers.createItem(transferId, transferToken, {
            fileName: body.fileName,
            contentType: body.contentType,
            sizeBytes: body.sizeBytes,
            sha256: body.sha256,
          })));
          return;
        }
        if (!itemId) throw new DashboardBodyError("文件项无效。", 400);
        if (request.method === "PUT" && !completing) {
          const offset = url.searchParams.get("offset");
          if (offset === null || !/^\d+$/.test(offset)) throw new DashboardBodyError("上传偏移量无效。", 400);
          sendJson(response, 200, publicComposerTransferItem(await this.composerTransfers.appendItem(transferId, transferToken, itemId, Number(offset), request)));
          return;
        }
        if (request.method === "POST" && completing) {
          await readJsonBody(request).catch(() => ({}));
          sendJson(response, 200, publicComposerTransferItem(await this.composerTransfers.completeItem(transferId, transferToken, itemId)));
          return;
        }
      }
      const finishMatch = /^\/api\/composer-transfers\/([^/]+)\/complete$/.exec(url.pathname);
      if (request.method === "POST" && finishMatch) {
        if (!transferToken) throw new ComposerTransferError(401, "缺少手机传输凭证。");
        await readJsonBody(request).catch(() => ({}));
        sendJson(response, 200, publicComposerTransfer(this.composerTransfers.finish(decodeURIComponent(finishMatch[1]!), transferToken)));
        return;
      }
      sendJson(response, 404, { error: "手机传输接口不存在。" });
    } catch (error) {
      if (!response.destroyed) sendDashboardError(response, error);
    }
  }

  public async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string | null = null,
    isAuthorized: () => boolean = () => true,
    isConnectionAuthorized: () => boolean = isAuthorized,
    sessionHistory?: SessionHistoryReader,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const apiPath = url.pathname.slice(API_PREFIX.length);
    const codexProcessAction = /^\/codex-processes\/(\d+)\/(memory|terminate)$/.exec(apiPath);
    if (request.method === "GET" && apiPath === "/codex-processes") {
      try {
        const result = await this.codexProcesses.list();
        if (!isAuthorized()) throw new CodexProcessError("设备授权已失效。", 401);
        sendJson(response, 200, result);
      } catch (error) { if (!response.destroyed) sendDashboardError(response, error); }
      return;
    }
    if (request.method === "POST" && codexProcessAction) {
      try {
        const body = await readJsonBody(request);
        const identity = typeof body.identity === "string" ? body.identity : "";
        const pid = Number(codexProcessAction[1]);
        if (!isAuthorized()) throw new CodexProcessError("设备授权已失效。", 401);
        if (codexProcessAction[2] === "memory") {
          const result = await this.codexProcesses.inspectMemory(pid, identity);
          if (!isAuthorized()) throw new CodexProcessError("设备授权已失效。", 401);
          sendJson(response, 200, result);
        } else {
          const result = await this.codexProcesses.terminate(pid, identity, isAuthorized);
          this.logger?.info("Codex process termination requested", { pid, deviceId, status: result.status });
          sendJson(response, 200, result);
        }
      } catch (error) { if (!response.destroyed) sendDashboardError(response, error); }
      return;
    }
    const transferCreateMatch = /^\/sessions\/([^/]+)\/composer-transfer$/.exec(apiPath);
    const transferTargetMatch = /^\/sessions\/([^/]+)\/composer-transfer\/([^/]+)$/.exec(apiPath);
    const transferItemMatch = /^\/sessions\/([^/]+)\/composer-transfer\/([^/]+)\/([^/]+)\/items\/([^/]+)$/.exec(apiPath);
    const transferConsumeMatch = /^\/sessions\/([^/]+)\/composer-transfer\/([^/]+)\/([^/]+)\/(?:consume|adopt)$/.exec(apiPath);
    if (transferCreateMatch || transferTargetMatch || transferItemMatch || transferConsumeMatch) {
      await this.handleComposerTransferSessionRequest(request, response, url, deviceId, isConnectionAuthorized);
      return;
    }
    if (/^\/sessions\/[^/]+\/composer-assets(?:\/|$)/.test(apiPath)) {
      await this.handleComposerAssetRequest(request, response, url, deviceId, isConnectionAuthorized);
      return;
    }
    if (request.method === "POST" && apiPath === "/scroll-diagnostics/export") {
      const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
      if (contentType !== "application/x-www-form-urlencoded") {
        sendJson(response, 415, { error: "Expected a scroll diagnostic form submission." });
        return;
      }
      let body: Buffer;
      try {
        body = await readBinaryBody(request, MAX_SCROLL_DIAGNOSTIC_EXPORT_BYTES, "Scroll diagnostic export must be 5 MB or smaller.");
      } catch {
        sendJson(response, 413, { error: "Scroll diagnostic export is too large." });
        return;
      }
      const payloadText = new URLSearchParams(body.toString("utf8")).get("payload");
      if (!payloadText) {
        sendJson(response, 400, { error: "Scroll diagnostic payload is missing." });
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(payloadText) as unknown;
      } catch {
        sendJson(response, 400, { error: "Scroll diagnostic payload is invalid JSON." });
        return;
      }
      if (
        typeof payload !== "object"
        || payload === null
        || !Array.isArray((payload as Record<string, unknown>).entries)
        || (payload as { entries: unknown[] }).entries.length > MAX_SCROLL_DIAGNOSTIC_ENTRIES
      ) {
        sendJson(response, 400, { error: "Scroll diagnostic payload has an invalid entry list." });
        return;
      }
      const now = new Date();
      const filename = `tmux-scroll-diagnostics-${now.toISOString().replace(/[:.]/g, "-")}.json`;
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      response.end(JSON.stringify(payload, null, 2));
      return;
    }
    const imageMatch = /^\/attachments\/images\/([^/]+)$/.exec(apiPath);
    if (request.method === "GET" && imageMatch) {
      let fileName: string;
      try {
        fileName = decodeURIComponent(imageMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid image attachment." });
        return;
      }
      if (!IMAGE_ATTACHMENT_FILENAME.test(fileName)) {
        sendJson(response, 400, { error: "Invalid image attachment." });
        return;
      }
      try {
        await this.ensureAttachmentStorage();
        const filePath = await this.findImageAttachmentPath(fileName);
        if (!filePath) {
          sendJson(response, 404, { error: "Image attachment not found." });
          return;
        }
        const fileInfo = await lstat(filePath);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Content-Type", imageContentType(fileName));
        response.setHeader("Content-Length", String(fileInfo.size));
        response.setHeader("Content-Disposition", "inline");
        const stream = createReadStream(filePath);
        stream.on("error", () => {
          if (!response.headersSent) sendJson(response, 404, { error: "Image attachment is no longer available." });
          else response.destroy();
        });
        stream.pipe(response);
      } catch {
        sendJson(response, 500, { error: "Could not read the image attachment." });
      }
      return;
    }
    const attachmentPart = /^\/attachments\/uploads\/([a-f0-9-]+)\/parts\/(\d+)$/.exec(apiPath);
    const attachmentUpload = /^\/attachments\/uploads(?:\/([a-f0-9-]+)(\/complete)?)?$/.exec(apiPath);
    if (attachmentUpload) {
      const owner = deviceId ?? "local";
      const id = attachmentUpload[1];
      try {
        const scope = await this.nativeAttachmentScope(request);
        if (request.method === "POST" && !id) {
          const body = await readJsonBody(request);
          await this.ensureAttachmentStorage();
          const name = attachmentStorageName(typeof body.fileName === "string" ? body.fileName : "", typeof body.contentType === "string" ? body.contentType : "");
          sendJson(response, 201, await this.attachmentUploads.create(owner, name, body.sizeBytes, body.protocol === "parts" ? "parts" : "offset", scope));
        } else if (id && request.method === "PUT" && !attachmentUpload[2]) {
          const offset = url.searchParams.get("offset");
          if (offset === null || !/^\d+$/.test(offset)) throw new DashboardBodyError("Invalid attachment offset.", 400);
          sendJson(response, 200, await this.attachmentUploads.append(id, owner, Number(offset), request, isAuthorized, scope));
        } else if (id && request.method === "GET" && !attachmentUpload[2]) {
          sendJson(response, 200, this.attachmentUploads.status(id, owner, scope));
        } else if (id && request.method === "POST" && attachmentUpload[2]) {
          await readJsonBody(request);
          sendJson(response, 200, await this.attachmentUploads.complete(id, owner, scope));
        } else if (id && request.method === "DELETE" && !attachmentUpload[2]) {
          await this.attachmentUploads.cancel(id, owner, scope);
          sendJson(response, 200, { ok: true });
        } else sendJson(response, 404, { error: "Attachment upload endpoint not found." });
      } catch (error) { if (!response.destroyed) sendDashboardError(response, error); }
      return;
    }
    if (attachmentPart && request.method === "PUT") {
      const owner = deviceId ?? "local";
      try {
        const scope = await this.nativeAttachmentScope(request);
        sendJson(response, 200, await this.attachmentUploads.appendPart(attachmentPart[1], owner, Number(attachmentPart[2]), request, isAuthorized, scope));
      } catch (error) { if (!response.destroyed) sendDashboardError(response, error); }
      return;
    }
    if (request.method === "POST" && apiPath === "/attachments") {
      try {
        const fileNameHeader = request.headers["x-file-name"];
        const encodedFileName = Array.isArray(fileNameHeader) ? fileNameHeader[0] ?? "" : fileNameHeader ?? "";
        let fileName = encodedFileName;
        try {
          fileName = decodeURIComponent(encodedFileName);
        } catch {
          // Fall back to the raw header and still keep only its safe extension.
        }
        const contentTypeHeader = request.headers["content-type"];
        const contentType = (Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader) ?? "";
        await this.ensureAttachmentStorage();
        const attachmentPath = join(this.attachmentDirectory, attachmentStorageName(fileName, contentType));
        try {
          await pipeline(request, createWriteStream(attachmentPath, { flags: "wx", mode: 0o600 }));
          if ((await stat(attachmentPath)).size === 0) throw new DashboardBodyError("The selected attachment is empty.", 400);
        } catch (error) { await unlink(attachmentPath).catch(() => undefined); throw error; }
        sendJson(response, 201, { path: attachmentPath });
      } catch (error) {
        if (response.destroyed) return;
        if (error instanceof DashboardBodyError) {
          sendJson(response, error.statusCode, { error: error.message });
        } else {
          sendJson(response, 500, { error: "Could not store the attachment." });
        }
      }
      return;
    }
    const skillListMatch = /^\/sessions\/([^/]+)\/skills$/.exec(apiPath);
    if (request.method === "GET" && skillListMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(skillListMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        assertExpectedSessionCreatedAt(request, session.createdAt);
        const [codexHomePath, projectCwd] = await Promise.all([
          this.codexHomePathForSession(sessionId, session),
          this.operations.getCurrentPanePath
            ? this.operations.getCurrentPanePath(sessionId, session)
            : Promise.resolve(session.cwd),
        ]);
        const scopeKeys = codexSkillScopeKeys({ codexHomePath, projectCwd });
        const scopeKey = [...scopeKeys].sort().join("\u0000");
        const syncStatus = this.db.codexSkillSourceSyncStatus(scopeKeys, CODEX_SKILL_SOURCE_MAX_AGE_MS);
        const cachedSkills = this.db.listCodexSkills(scopeKeys);
        if (!syncStatus.fresh) {
          const refresh = this.scheduleCodexSkillRefresh(codexHomePath, projectCwd, scopeKeys);
          if (refresh && !syncStatus.initialized && cachedSkills.length === 0) await refresh;
        }
        const skillCacheFresh = this.db.codexSkillSourceSyncStatus(scopeKeys, CODEX_SKILL_SOURCE_MAX_AGE_MS).fresh;
        const scopePriority: Record<CodexSkillScope, number> = {
          project: 0,
          codex_home: 1,
          user: 2,
          plugin: 3,
          system: 4,
        };
        const query = (url.searchParams.get("q") ?? "").trim().slice(0, 160).toLocaleLowerCase();
        const allSkills = url.searchParams.get("all") === "1";
        const resultLimit = allSkills ? 1_000 : query ? 20 : 6;
        const byName = new Map<string, ReturnType<StateDatabase["listCodexSkills"]>[number]>();
        for (const skill of this.db.listCodexSkills(scopeKeys).sort((left, right) =>
          scopePriority[left.scope] - scopePriority[right.scope]
            || left.skillName.localeCompare(right.skillName),
        )) {
          const key = skill.skillName.toLocaleLowerCase("en-US");
          if (!byName.has(key)) byName.set(key, skill);
        }
        const skills = [...byName.values()]
          .filter((skill) => !query || skill.skillName.toLocaleLowerCase().includes(query))
          .sort((left, right) => Number(right.pinned) - Number(left.pinned)
            || left.sortOrder - right.sortOrder
            || left.skillName.localeCompare(right.skillName))
          .slice(0, resultLimit);
        sendJson(response, 200, {
          skills: skills.map((skill) => ({
            skillName: skill.skillName,
            descriptionZh: skill.descriptionZh,
          })),
          fresh: skillCacheFresh,
          refreshing: this.skillRefreshes.has(scopeKey),
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const previewMatch = /^\/sessions\/([^/]+)\/file-preview(?:\/([a-f0-9-]{36}))?$/.exec(apiPath);
    if (previewMatch && (previewMatch[2] ? request.method === "GET" : request.method === "POST")) {
      try {
        const sessionId = decodeURIComponent(previewMatch[1]!);
        await this.previewSessionFile(request, response, sessionId, deviceId, isConnectionAuthorized, previewMatch[2]);
      } catch (error) {
        if (response.headersSent) response.destroy();
        else if (error instanceof URIError) sendJson(response, 400, { error: "Session 标识无效。" });
        else sendSessionFileError(response, error);
      }
      return;
    }
    const fileListMatch = /^\/sessions\/([^/]+)\/files$/.exec(apiPath);
    if (request.method === "GET" && fileListMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(fileListMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      try {
        sendJson(response, 200, await this.listSessionFiles(
          sessionId, url.searchParams.get("path") ?? "", expectedSessionCreatedAt(request),
          url.searchParams.get("expectedRoot") ?? undefined,
        ));
      } catch (error) {
        sendSessionFileError(response, error);
      }
      return;
    }
    const uploadMatch = /^\/sessions\/([^/]+)\/files\/upload$/.exec(apiPath);
    if (request.method === "POST" && uploadMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(uploadMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      try {
        const uploaded = await readBinaryBody(
          request,
          MAX_SESSION_FILE_UPLOAD_BYTES,
          "File uploads must be 100 MB or smaller.",
        );
        const fileNameHeader = request.headers["x-file-name"];
        const encodedFileName = Array.isArray(fileNameHeader) ? fileNameHeader[0] ?? "" : fileNameHeader ?? "";
        let requestedFileName = encodedFileName;
        try {
          requestedFileName = decodeURIComponent(encodedFileName);
        } catch {
          // Fall back to the raw header, then strip any path components below.
        }
        const fileName = sanitizeSessionFileName(requestedFileName);
        const filePath = url.searchParams.get("path") ?? "";
        const context = await this.getSessionFileContext(
          sessionId, filePath, expectedSessionCreatedAt(request), url.searchParams.get("expectedRoot") ?? undefined,
        );
        if (!(await stat(context.absolutePath)).isDirectory()) {
          throw new DashboardBodyError("Choose a directory before uploading.", 400);
        }
        const targetPath = join(context.absolutePath, fileName);
        const temporaryPath = join(context.absolutePath, `.bridge-upload-${randomUUID()}.tmp`);
        try {
          await writeFile(temporaryPath, uploaded, { flag: "wx", mode: 0o600 });
          await link(temporaryPath, targetPath);
        } finally {
          await unlink(temporaryPath).catch(() => undefined);
        }
        sendJson(response, 201, { name: fileName, path: [context.path, fileName].filter(Boolean).join("/") });
      } catch (error) {
        sendSessionFileError(response, error);
      }
      return;
    }
    const downloadMatch = /^\/sessions\/([^/]+)\/files\/download$/.exec(apiPath);
    if (request.method === "GET" && downloadMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(downloadMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      try {
        const context = await this.getSessionFileContext(
          sessionId, url.searchParams.get("path") ?? "", expectedSessionCreatedAt(request),
          url.searchParams.get("expectedRoot") ?? undefined,
        );
        const fileStat = await stat(context.absolutePath);
        if (!fileStat.isFile()) throw new DashboardBodyError("Select a file to download.", 400);
        const fileName = basename(context.absolutePath);
        const fallbackName = fileName.replace(/[^\x20-\x7e]|[\\";]/g, "_") || "download";
        const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Content-Type", "application/octet-stream");
        response.setHeader("Content-Length", String(fileStat.size));
        response.setHeader("Content-Disposition", `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`);
        const stream = createReadStream(context.absolutePath);
        stream.on("error", () => {
          if (!response.headersSent) sendJson(response, 404, { error: "File is no longer available." });
          else response.destroy();
        });
        stream.pipe(response);
      } catch (error) {
        sendSessionFileError(response, error);
      }
      return;
    }
    if (request.method === "GET" && apiPath === "/projects") {
      sendJson(response, 200, {
        projects: this.db.listAvailableProjects().map((project) => ({ name: project.name, root: project.path })),
      });
      return;
    }
    if (request.method === "GET" && apiPath === "/resurrect/status") {
      sendJson(response, 200, this.resurrect.status());
      return;
    }
    const sessionResurrectMatch = /^\/sessions\/([^/]+)\/resurrect\/save$/.exec(apiPath);
    if (request.method === "POST" && sessionResurrectMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(sessionResurrectMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      try {
        await this.withSessionLifecycleLock(async () => {
          const live = await this.operations.findSession(sessionId);
          const saved = this.db.getLatestTmuxSession(sessionId);
          const sessionName = live?.name ?? saved?.session_name;
          if (!sessionName) throw new tmux.SessionNotFoundError("Session record no longer exists.");
          if (!live) throw new tmux.SessionNotFoundError("Only a running Session can be saved.");
          assertExpectedSessionCreatedAt(request, live.createdAt);
          this.assertNoSuspendedSnapshotConflict(live.name);
          const result = await this.resurrect.saveSession(sessionName);
          sendJson(response, 200, {
            ok: true,
            action: result.action,
            sessionName: result.sessionName,
            snapshot: result.snapshot,
            output: result.output || null,
          });
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const sessionLifecycleMatch = /^\/sessions\/([^/]+)\/(suspend|resume)$/.exec(apiPath);
    if (request.method === "POST" && sessionLifecycleMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(sessionLifecycleMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      const action = sessionLifecycleMatch[2] as "suspend" | "resume";
      try {
        await this.withSessionLifecycleLock(async () => {
          if (action === "suspend") {
            const live = await this.operations.findSession(sessionId);
            if (!live) throw new tmux.SessionNotFoundError("Only a running Session can be suspended.");
            assertExpectedSessionCreatedAt(request, live.createdAt);
            this.assertNoSuspendedSnapshotConflict(live.name);
            const record = this.db.observeTmuxSession(live);
            const snapshot = await this.resurrect.saveSession(live.name);
            const current = await this.operations.findSession(sessionId);
            if (!current || current.createdAt !== live.createdAt || current.name !== live.name) {
              throw new DashboardBodyError("Session 已结束、重建或改名，请刷新后重试。", 409);
            }
            await this.operations.killSession(sessionId);
            const suspended = this.db.markTmuxSessionRecordSuspended(record.record_id);
            if (!suspended) throw new tmux.SessionNotFoundError("Session record no longer exists.");
            this.invalidateSessionList();
            sendJson(response, 200, {
              ok: true,
              action,
              session: { id: sessionId, name: live.name, suspendedAt: suspended.suspended_at, snapshot: snapshot.snapshot },
            });
            return;
          }
          // tmux IDs restart at $0 after its server exits. An active Session
          // may therefore have the same ID as an older suspended record.
          const expected = expectedSessionCreatedAt(request);
          const candidates = this.db.listTmuxSessionsForDashboard().filter((record) =>
            record.tmux_session_id === sessionId && record.ended_at === null && record.suspended_at !== null
              && (expected === undefined || record.tmux_created_at === expected));
          const source = url.searchParams.get("source");
          if (source !== null && source !== "ssh-fallback") throw new DashboardBodyError("不支持的快照来源。", 400);
          const fallback = this.sshFallbackSnapshots
            ? (source === "ssh-fallback" ? await this.sshFallbackSnapshots.list() : await this.listSshFallbackSnapshots())
              .filter((record) => record.id === sessionId
              && (expected === undefined || record.createdAt === expected)) : [];
          if (fallback.length > 1 || (source === null && fallback.length > 0 && candidates.length > 0)) {
            throw new DashboardBodyError("存在多个同 ID 的挂起快照，请在 SSH 列表选择对应来源。", 409);
          }
          if (source === "ssh-fallback" || (source === null && candidates.length === 0 && fallback.length === 1)) {
            const item = fallback[0];
            if (!item || !this.sshFallbackSnapshots) throw new DashboardBodyError("SSH 降级快照不存在或已变化。", 409);
            if (item.uncertain) throw new DashboardBodyError("恢复结果未知，请先检查 tmux。", 409);
            const originals = this.db.listTmuxSessionsForDashboard().filter((record) =>
              record.tmux_session_id === item.id && record.tmux_created_at === item.createdAt);
            if (originals.length > 1 || originals.some((record) => record.ended_at !== null || record.suspended_at !== null)) {
              throw new DashboardBodyError("原 Session 的 Web 状态已变化，请先核对快照。", 409);
            }
            const restored = await this.sshFallbackSnapshots.restore(item.id, item.createdAt);
            const previous = originals[0];
            const rebound = previous
              ? this.db.resumeSshFallbackTmuxSession(previous.record_id, item.createdAt, restored)
              : this.db.recordTmuxSession(restored);
            if (!rebound) throw new DashboardBodyError("Session 已恢复，但 Web 状态同步失败，请刷新核对。", 409);
            this.invalidateSessionList();
            sendJson(response, 200, { ok: true, action, session: { id: restored.id, name: restored.name,
              suspendedAt: null, snapshot: { sessionName: item.name, savedAt: item.savedAt } } });
            return;
          }
          if (candidates.length > 1) {
            throw new DashboardBodyError("存在多个同 ID 的挂起 Session，请刷新后重试。", 409);
          }
          const saved = candidates[0];
          if (!saved) throw new DashboardBodyError("只有匹配的已挂起 Session 可以恢复，请刷新后重试。", 409);
          const liveSessions = await this.operations.listSessions();
          if (liveSessions.some((session) => session.name === saved.session_name)) {
            throw new DashboardBodyError("同名 Session 已在运行，请先刷新列表。", 409);
          }
          const snapshot = await this.resurrect.restoreSession(saved.session_name);
          const restored = (await this.operations.listSessions()).find((session) => session.name === saved.session_name);
          if (!restored) throw new tmux.SessionNotFoundError("快照已恢复，但没有找到新的 tmux Session。");
          const resumed = this.db.resumeTmuxSession(saved.record_id, restored);
          if (!resumed) throw new tmux.SessionNotFoundError("挂起的 Session 记录已变化，请刷新后重试。");
          this.invalidateSessionList();
          sendJson(response, 200, {
            ok: true,
            action,
            session: { id: restored.id, name: restored.name, suspendedAt: null, snapshot: snapshot.snapshot },
          });
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    if (request.method === "GET" && apiPath === "/history") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200
        || !Number.isSafeInteger(offset) || offset < 0) {
        sendJson(response, 400, { error: "limit must be 1..200 and offset a non-negative integer" });
        return;
      }
      try {
        await this.withSessionLifecycleLock(async () => {
          this.db.syncTmuxSessions(await this.operations.listSessions());
        }, false);
      } catch {
        // Historical records remain readable while the tmux server is unavailable.
      }
      await this.ensureAttachmentStorage().catch(() => undefined);
      const session = url.searchParams.get("session")?.trim();
      const search = url.searchParams.get("q")?.trim();
      const result = this.db.listTmuxSessionActions({
        limit,
        offset,
        tmuxSessionId: session || undefined,
        search: search || undefined,
      });
      const sessionInfo = session ? this.db.getLatestTmuxSession(session) : null;
      sendJson(response, 200, {
        ...result,
        items: await Promise.all(result.items.map((item) => this.tmuxSessionActionView(item))),
        session: sessionInfo ? {
          session_name: sessionInfo.session_name,
          project_key: sessionInfo.project_key,
          working_directory: sessionInfo.working_directory,
          ended_at: sessionInfo.ended_at,
        } : null,
        limit,
        offset,
      });
      return;
    }
    if (request.method === "GET" && apiPath === "/codex-homes") {
      try {
        sendJson(response, 200, {
          codexHomes: this.codexHomeOptions().map(({ id, label, available }) => ({ id, label, available })),
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const liveView = /^\/sessions\/([^/]+)\/live$/.exec(apiPath);
    if (liveView && (request.method === "GET" || request.method === "POST")) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      response.once("close", cancel);
      try {
        if (!this.liveSession || this.stopped) throw new PaneReadError(503, "实时对话不可用，请在 Tmux 中打开。");
        const id = decodeURIComponent(liveView[1]);
        const createdAt = expectedSessionCreatedAt(request);
        if (!tmux.isSessionId(id) || !createdAt) throw new PaneReadError(400, "请指定会话和创建时间。");
        if (this.paneReads.size >= 6) throw new PaneReadError(429, "正在读取其他窗格，请稍后重试。");
        this.paneReads.add(controller);
        const context: LiveRequest = { id, createdAt, source: this.liveSession, signal: controller.signal,
          authorized: () => !this.stopped && isConnectionAuthorized() };
        if (request.method === "POST") {
          const key = id + ":" + createdAt;
          if (this.liveActions.has(key)) throw new PaneReadError(409, "上一项操作正在发送，请稍后核对。");
          this.liveActions.add(key);
          try {
            await this.handleLiveAction(request, response, deviceId, context, sessionHistory);
          } finally { this.liveActions.delete(key); }
        } else {
          const view = url.searchParams.get("view");
          const { frame } = await readLiveSession(context, view === "terminal", view === "status");
          ensureLiveAuthorization(context);
          if (url.searchParams.get("since") === frame.revision) {
            response.setHeader("Cache-Control", "no-store");
            sendEmpty(response, 204);
          } else sendJson(response, 200, frame);
        }
      } catch (error) {
        if (response.destroyed || response.writableEnded) return;
        if (error instanceof PaneReadError) sendJson(response, error.status, { error: error.message });
        else if (error instanceof DashboardBodyError || error instanceof DownloadUploadError) sendDashboardError(response, error);
        else if (error instanceof URIError) sendJson(response, 400, { error: "无效的会话参数。" });
        else sendJson(response, 503, { error: "无法连接当前窗格，请检查终端后再试。" });
      } finally {
        response.off("close", cancel);
        this.paneReads.delete(controller);
      }
      return;
    }
    const bindingView = /^\/sessions\/([^/]+)\/conversation-binding$/.exec(apiPath);
    if (request.method === "GET" && bindingView) {
      if (!this.paneReader || this.stopped || !sessionHistory) {
        sendJson(response, 503, { error: "当前无法核对对话绑定。" });
        return;
      }
      if (this.paneReads.size >= 4) {
        sendJson(response, 429, { error: "正在读取其他会话，请稍后刷新。" });
        return;
      }
      const controller = new AbortController();
      this.paneReads.add(controller);
      const cancel = () => controller.abort();
      response.once("close", cancel);
      try {
        const id = decodeURIComponent(bindingView[1]!);
        const createdAt = expectedSessionCreatedAt(request);
        if (!tmux.isSessionId(id) || !createdAt) throw new PaneReadError(400, "请指定会话和创建时间。");
        await verifySessionBinding({ id, createdAt, source: this.paneReader, signal: controller.signal,
          authorized: isConnectionAuthorized }, sessionHistory, url.searchParams.get("context") ?? "");
        if (!controller.signal.aborted) sendJson(response, 200, { valid: true });
      } catch (error) {
        if (!response.destroyed) {
          if (error instanceof PaneReadError) sendJson(response, error.status, { error: error.message });
          else if (error instanceof URIError) sendJson(response, 400, { error: "会话参数无效。" });
          else sendJson(response, 503, { error: "当前无法核对对话绑定。" });
        }
      } finally {
        response.off("close", cancel);
        this.paneReads.delete(controller);
      }
      return;
    }
    const paneView = /^\/sessions\/([^/]+)\/(conversation|terminal-preview)$/.exec(apiPath);
    if (request.method === "GET" && paneView) {
      const chat = paneView[2] === "conversation";
      if (!this.paneReader || this.stopped || (chat && !sessionHistory?.openSessionReader)) {
        sendJson(response, 503, { error: chat ? "此 Bridge 未启用 Codex 对话读取。" : "当前无法读取终端快照。" });
        return;
      }
      if (this.paneReads.size >= 4) {
        sendJson(response, 429, { error: "正在读取其他会话，请稍后刷新。" });
        return;
      }
      const controller = new AbortController();
      this.paneReads.add(controller);
      const cancel = () => controller.abort();
      response.once("close", cancel);
      try {
        const id = decodeURIComponent(paneView[1]!);
        const createdAt = expectedSessionCreatedAt(request);
        if (!tmux.isSessionId(id) || !createdAt) throw new PaneReadError(400, "请指定会话和创建时间。");
        const context = { id, createdAt, source: this.paneReader, signal: controller.signal, authorized: isConnectionAuthorized };
        const view = chat
          ? await readSessionChat(context, sessionHistory!, url.searchParams)
          : await readTerminalPreview(context);
        if (!isConnectionAuthorized()) throw new PaneReadError(401, "设备授权已失效。");
        if (!controller.signal.aborted) sendJson(response, 200, view);
      } catch (error) {
        if (!response.destroyed) {
          if (error instanceof PaneReadError) sendJson(response, error.status, { error: error.message });
          else if (error instanceof URIError || error instanceof DashboardBodyError) sendJson(response, 400, { error: "会话参数无效。" });
          else sendJson(response, 503, { error: chat ? "Codex 对话暂不可用，请检查账号或刷新重试。" : "终端快照读取失败，请刷新重试。" });
        }
      } finally {
        response.off("close", cancel);
        this.paneReads.delete(controller);
      }
      return;
    }
    const recentOperations = /^\/sessions\/([^/]+)\/operation-summary$/.exec(apiPath);
    if (request.method === "GET" && recentOperations) {
      try {
        const id = decodeURIComponent(recentOperations[1]!);
        const createdAt = expectedSessionCreatedAt(request);
        if (!tmux.isSessionId(id) || createdAt === undefined) throw new DashboardBodyError("请指定会话和创建时间。", 400);
        if (!await this.isLiveComposerSession(id, createdAt)) throw new DashboardBodyError("Session 已结束或重建，请刷新后重试。", 409);
        if (!isConnectionAuthorized()) throw new DashboardBodyError("设备授权已失效。", 401);
        // The general history page reconciles tmux with SQLite. This preview
        // must never run that synchronization or mix generations of an ID.
        const record = this.db.getLatestTmuxSession(id);
        const page = record && record.tmux_created_at === createdAt && !record.ended_at && !record.suspended_at
          ? this.db.listTmuxSessionActions({ tmuxSessionId: record.record_id, limit: 20 })
          : { total: 0, items: [] };
        sendJson(response, 200, {
          total: page.total,
          items: page.items.map(item => ({
            id: item.action_id, at: item.created_at, type: item.action_type, status: item.status,
            text: item.action_type === "task_submit" ? submissionPreview(item.content) : null,
          })),
        });
      } catch (error) { sendDashboardError(response, error); }
      return;
    }
    if (request.method === "GET" && apiPath === "/session-activity") {
      try {
        const live = await this.listLiveSessions();
        if (!isConnectionAuthorized()) {
          sendJson(response, 401, { error: "设备授权已失效。" });
          return;
        }
        const key = (item: { id: string; createdAt: number }) => item.id + ":" + item.createdAt;
        const latest = new Map(this.db.latestTmuxSubmissions().map(row => [key(row), row]));
        const scheduled = new Map(this.db.workbench.requirements.sessionAttention().map(row => [key(row), row]));
        const reviews = new Map(this.db.tmuxSessionReviews().map(row => [key(row), row]));
        const sessions = live.map(session => {
          const id = key(session);
          const last = latest.get(id);
          const pending = scheduled.get(id);
          const review = reviews.get(id);
          return {
            id: session.id, createdAt: session.createdAt,
            submission: last ? {
              text: submissionPreview(last.content), at: last.submittedAt, status: last.status, scheduled: !!last.scheduled,
            } : null,
            scheduled: pending ? { failed: pending.failed, unconfirmed: pending.unconfirmed } : null,
            review: review ? { taskGuid: review.taskGuid, runId: review.runId, decision: review.decision } : null,
          };
        });
        sendJson(response, 200, { sessions });
      } catch (error) { sendDashboardError(response, error); }
      return;
    }
    if (request.method === "GET" && apiPath === "/recent-sessions") {
      try {
        const live = await this.listLiveSessions();
        if (!isConnectionAuthorized()) {
          sendJson(response, 401, { error: "设备授权已失效。" });
          return;
        }
        const latest = new Map(this.db.latestTmuxSubmissions().map(row => [row.id + ":" + row.createdAt, row]));
        const sessions = live.map(({ id, name, createdAt }) => {
          const last = latest.get(id + ":" + createdAt);
          return { id, name, createdAt, submission: last ? {
            text: submissionPreview(last.content), at: last.submittedAt, status: last.status,
          } : null };
        }).sort((a, b) => (b.submission?.at ?? "").localeCompare(a.submission?.at ?? "")
          || b.createdAt - a.createdAt || a.name.localeCompare(b.name));
        sendJson(response, 200, { total: sessions.length, sessions: sessions.slice(0, 4) });
      } catch (error) { sendDashboardError(response, error); }
      return;
    }
    if (request.method === "GET" && apiPath === "/sessions/suspended") {
      const sessions = this.db.listTmuxSessionsForDashboard()
        .filter((session) => session.suspended_at !== null && session.ended_at === null)
        .map((session) => ({ id: session.tmux_session_id, name: session.session_name,
          cwd: session.working_directory, createdAt: session.tmux_created_at }));
      sendJson(response, 200, { sessions: [...sessions, ...await this.listSshFallbackSnapshots()] });
      return;
    }
    const todos = /^\/sessions\/([^/]+)\/project-todos(?:\/([^/]+))?$/.exec(apiPath);
    if (todos) {
      try {
        await this.handleProjectTodos(request, response, url, todos[1], todos[2], isAuthorized);
      } catch (error) { sendDashboardError(response, error); }
      return;
    }
    const sessionIdentityMatch = /^\/sessions\/([^/]+)\/identity$/.exec(apiPath);
    if (request.method === "GET" && sessionIdentityMatch) {
      try {
        const id = decodeURIComponent(sessionIdentityMatch[1]!);
        const live = await this.operations.findSession(id);
        if (!live) throw new tmux.SessionNotFoundError("tmux session not found.");
        assertExpectedSessionCreatedAt(request, live.createdAt);
        const record = this.db.observeTmuxSession(live);
        sendJson(response, 200, { session: { ...live, codexHomeId: record.codex_home_id } });
      } catch (error) { sendDashboardError(response, error); }
      return;
    }
    const composerMatch = /^\/sessions\/([^/]+)\/composer$/.exec(apiPath);
    if (request.method === "POST" && composerMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(composerMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      await this.handleComposerRequest(request, response, sessionId, deviceId, isAuthorized);
      return;
    }
    if (request.method === "GET" && apiPath === "/sessions") {
      try {
        const liveSessions = await this.listLiveSessions();
        const includeHomes = url.searchParams.get("includeHomes") !== "0";
        const liveByKey = new Map(liveSessions.map((session) => [`${session.id}\u0000${session.createdAt}`, session]));
        const savedSessions = this.db.listTmuxSessionsForDashboard();
        const savedByKey = new Map(savedSessions.map((saved) => [
          `${saved.tmux_session_id}\u0000${saved.tmux_created_at}`, saved,
        ]));
        const sessionView = (live: tmux.TmuxSession | undefined, saved: StoredTmuxSession | undefined) => {
          if (!live && !saved) throw new Error("Session view requires a live or saved Session.");
          const workspace = saved?.workspace_id ? this.db.getTaskWorkspaceById(saved.workspace_id) : null;
          return {
            id: live?.id ?? saved?.tmux_session_id,
            name: live?.name ?? saved?.session_name,
            windows: live?.windows ?? 0,
            attachedClients: live?.attachedClients ?? 0,
            cwd: saved?.working_directory_override ? saved.working_directory : live?.cwd ?? saved?.working_directory ?? "",
            createdAt: live?.createdAt ?? saved?.tmux_created_at,
            endedAt: saved?.ended_at ?? null,
            suspendedAt: saved?.suspended_at ?? null,
            openCount: saved?.open_count ?? 0,
            lastOpenedAt: saved?.last_opened_at ?? null,
            codexHomeId: saved?.codex_home_id ?? null,
            workspaceId: workspace?.workspace_id ?? null,
            taskGuid: workspace?.task_guid ?? null,
            workspaceBranch: workspace?.branch ?? null,
            workspaceStatus: workspace?.status ?? null,
            snapshot: this.resurrect.snapshotForSession(live?.name ?? saved?.session_name ?? ""),
          };
        };
        // Listing is intentionally read-only: enumerate tmux and overlay the
        // last committed metadata. New externally-created Sessions are shown
        // immediately but are persisted only by an explicit lifecycle action
        // or the manual tmux restore/sync CLI.
        const sessions: Array<ReturnType<typeof sessionView> & { source?: string; uncertain?: boolean }> = [
          ...liveSessions.map((live) => sessionView(live, savedByKey.get(`${live.id}\u0000${live.createdAt}`))),
          ...savedSessions
            .filter((saved) => !liveByKey.has(`${saved.tmux_session_id}\u0000${saved.tmux_created_at}`)
              && (saved.ended_at !== null || saved.suspended_at !== null))
            .map((saved) => sessionView(undefined, saved)),
        ];
        const fallbackSnapshots = await this.listSshFallbackSnapshots(liveSessions);
        for (const fallback of fallbackSnapshots) {
          const key = `${fallback.id}\u0000${fallback.createdAt}`;
          const saved = savedByKey.get(key);
          // A conflicting archived/suspended record belongs to a distinct Web
          // snapshot; keep it intact and let the SSH picker disambiguate.
          if (liveByKey.has(key) || (saved && (saved.ended_at !== null || saved.suspended_at !== null))) continue;
          const base = saved ? sessionView(undefined, saved) : {
            id: fallback.id, name: fallback.name, windows: 0, attachedClients: 0, cwd: fallback.cwd,
            createdAt: fallback.createdAt, endedAt: null, suspendedAt: null, openCount: 0,
            lastOpenedAt: null, codexHomeId: null, workspaceId: null, taskGuid: null,
            workspaceBranch: null, workspaceStatus: null, snapshot: null,
          };
          sessions.push({ ...base, name: fallback.name, cwd: fallback.cwd, suspendedAt: fallback.savedAt,
            snapshot: { sessionName: fallback.name, savedAt: fallback.savedAt }, source: "ssh-fallback",
            ...(fallback.uncertain ? { uncertain: true } : {}) });
        }
        sendJson(response, 200, includeHomes
          ? {
            sessions,
            codexHomes: this.codexHomeOptions().map(({ id, label, available }) => ({ id, label, available })),
          }
          : { sessions });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const taskContextMatch = /^\/sessions\/([^/]+)\/task-context$/.exec(apiPath);
    if (request.method === "GET" && taskContextMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(taskContextMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        const directory = this.operations.getCurrentPanePath
          ? await this.operations.getCurrentPanePath(sessionId, session)
          : session.cwd;
        const [project, source] = await Promise.all([
          this.projectForSession(sessionId, directory),
          inspectTaskSourceDirectory(directory),
        ]);
        sendJson(response, 200, {
          sessionId,
          projectKey: project.name,
          projectName: project.name,
          directory: source.directory,
          branch: source.branch,
          baseSha: source.baseSha,
          sourceHeadSha: source.baseSha,
          baseRef: source.targetBaseRef,
          targetBaseSha: source.targetBaseSha,
          dirtyEntryCount: source.dirtyEntryCount,
        });
      } catch (error) {
        if (error instanceof GitWorkspaceError) sendJson(response, error.statusCode, { error: error.message });
        else sendDashboardError(response, error);
      }
      return;
    }
    const reviewContextMatch = /^\/sessions\/([^/]+)\/git-review\/context$/.exec(apiPath);
    if (request.method === "GET" && reviewContextMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(reviewContextMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      try {
        const context = await this.readReviewContext(sessionId);
        const expectedGitRoot = url.searchParams.get("expectedGitRoot");
        if (expectedGitRoot && expectedGitRoot !== context.inspection.gitRoot) {
          sendJson(response, 409, { error: "The session now points to a different Git repository." });
          return;
        }
        const target: TmuxReviewTarget | null = context.pane.foregroundCodex ? {
          sessionId,
          paneId: context.pane.paneId,
          gitRoot: context.inspection.gitRoot,
          foregroundCodex: context.pane.foregroundCodex,
        } : null;
        sendJson(response, 200, {
          sessionId,
          session: { id: context.session.id, name: context.session.name },
          paneId: context.pane.paneId,
          gitRoot: context.inspection.gitRoot,
          foregroundCodex: context.pane.foregroundCodex,
          status: target ? "ready" : "codex-not-running",
          target,
        });
      } catch (error) {
        if (error instanceof GitWorkspaceError) sendJson(response, error.statusCode, { error: error.message });
        else sendDashboardError(response, error);
      }
      return;
    }
    const reviewRevalidateMatch = /^\/sessions\/([^/]+)\/git-review\/revalidate$/.exec(apiPath);
    if (request.method === "POST" && reviewRevalidateMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(reviewRevalidateMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(request); }
      catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid review request." });
        return;
      }
      try {
        const validated = await this.validateReviewRequest(sessionId, body.target, body.anchors);
        sendJson(response, 200, { ok: true, target: validated.target });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const gitFileMatch = /^\/sessions\/([^/]+)\/git-changes\/(content|download)$/.exec(apiPath);
    if (request.method === "GET" && gitFileMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(gitFileMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        assertExpectedSessionCreatedAt(request, session.createdAt);
        const directory = await this.sessionDashboardWorkingDirectory(sessionId, session);
        const path = url.searchParams.get("path") ?? "";
        const expectedGitRoot = url.searchParams.get("expectedGitRoot") ?? undefined;
        if (gitFileMatch[2] === "content") {
          sendJson(response, 200, await previewGitChangeFile(directory, path, expectedGitRoot));
        } else {
          const file = await openGitChangeFile(directory, path, expectedGitRoot);
          try {
            const fileName = basename(path);
            const fallbackName = fileName.replace(/[^\x20-\x7e]|[\\";]/g, "_") || "download";
            const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase());
            response.setHeader("Cache-Control", "private, no-store");
            response.setHeader("X-Content-Type-Options", "nosniff");
            response.setHeader("Referrer-Policy", "no-referrer");
            response.setHeader("Content-Type", "application/octet-stream");
            response.setHeader("Content-Length", String(file.sizeBytes));
            response.setHeader("Content-Disposition", "attachment; filename=\"" + fallbackName + "\"; filename*=UTF-8''" + encodedName);
            const stream = file.handle.createReadStream();
            stream.on("error", () => response.destroy());
            response.on("close", () => stream.destroy());
            stream.pipe(response);
          } catch (error) {
            await file.handle.close();
            throw error;
          }
        }
      } catch (error) {
        if (error instanceof GitWorkspaceError) sendJson(response, error.statusCode, { error: error.message });
        else sendSessionFileError(response, error);
      }
      return;
    }
    const gitChangesPrefix = "/sessions/";
    const gitChangesSuffix = "/git-changes";
    if (request.method === "GET" && apiPath.startsWith(gitChangesPrefix) && apiPath.endsWith(gitChangesSuffix)) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(apiPath.slice(gitChangesPrefix.length, -gitChangesSuffix.length)); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        assertExpectedSessionCreatedAt(request, session.createdAt);
        const directory = await this.sessionDashboardWorkingDirectory(sessionId, session);
        const inspection = await inspectGitChanges(directory);
        sendJson(response, 200, {
          sessionId,
          session: { id: session.id, name: session.name },
          ...inspection,
        });
      } catch (error) {
        if (error instanceof GitWorkspaceError) sendJson(response, error.statusCode, { error: error.message });
        else sendDashboardError(response, error);
      }
      return;
    }
    const codexAccountCheckMatch = /^\/sessions\/([^/]+)\/codex-account\/check$/.exec(apiPath);
    if (request.method === "POST" && codexAccountCheckMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(codexAccountCheckMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        assertExpectedSessionCreatedAt(request, session.createdAt);
        const inspection = this.operations.inspectCodexHome
          ? await this.operations.inspectCodexHome(sessionId)
          : { status: "unavailable" as const };
        if (inspection.status !== "running" || !inspection.path) {
          sendJson(response, 200, { status: inspection.status, home: null });
          return;
        }
        const home = this.codexHomeOptions().find((candidate) => resolve(candidate.path) === resolve(inspection.path!));
        if (!home || !home.available) {
          sendJson(response, 200, { status: "unmatched", home: null });
          return;
        }
        await this.operations.setCodexHomeForSession?.(sessionId, home.path);
        this.db.recordTmuxSession(session);
        const saved = this.db.setTmuxSessionCodexHome(sessionId, home.id);
        sendJson(response, 200, {
          status: "matched",
          home: { id: home.id, label: home.label },
          session: saved ? { id: session.id, codexHomeId: saved.codex_home_id } : null,
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const codexAccountMatch = /^\/sessions\/([^/]+)\/codex-account$/.exec(apiPath);
    if (request.method === "POST" && codexAccountMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(codexAccountMatch[1]!);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "Expected a JSON request body." });
        return;
      }
      const homeId = body.homeId === null || body.homeId === ""
        ? null
        : typeof body.homeId === "string" ? body.homeId.trim() : undefined;
      if (homeId === undefined || (homeId !== null && !homeId)) {
        sendJson(response, 400, { error: "Choose a Codex account or clear the account marker." });
        return;
      }
      const home = homeId === null ? null : this.codexHomeOptions().find((candidate) => candidate.id === homeId);
      if (homeId !== null && (!home || !home.available)) {
        sendJson(response, 400, { error: "The selected Codex Home is unavailable." });
        return;
      }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        assertExpectedSessionCreatedAt(request, session.createdAt);
        await this.operations.setCodexHomeForSession?.(sessionId, home?.path ?? null);
        this.db.recordTmuxSession(session);
        const saved = this.db.setTmuxSessionCodexHome(sessionId, homeId);
        if (!saved) throw new tmux.SessionNotFoundError("tmux session record not found.");
        sendJson(response, 200, {
          session: { id: session.id, codexHomeId: saved.codex_home_id },
          home: home ? { id: home.id, label: home.label } : null,
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    if (request.method === "POST" && apiPath === "/sessions") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "Expected a JSON request body." });
        return;
      }
      if (typeof body.name !== "string") {
        sendJson(response, 400, { error: "A session name is required." });
        return;
      }
      if (body.taskDescription !== undefined
        && (typeof body.taskDescription !== "string" || body.taskDescription.length > MAX_CODEX_WORKTREE_TASK_DESCRIPTION_LENGTH)) {
        sendJson(response, 400, { error: "taskDescription must contain up to 20000 characters." });
        return;
      }
      const taskDescription = typeof body.taskDescription === "string" ? body.taskDescription.trim() : "";
      if (taskDescription.includes("\0")) {
        sendJson(response, 400, { error: "taskDescription cannot contain NUL bytes." });
        return;
      }
      try {
        const projectKey = typeof body.projectKey === "string" ? body.projectKey.trim() : "";
        const project = this.db.getAvailableProject(projectKey);
        if (projectKey && !project) throw new tmux.ValidationError("所选项目不可用，请刷新项目列表。");
        const requestedWorkingDirectory = typeof body.workingDirectory === "string"
          ? body.workingDirectory.trim()
          : typeof body.cwd === "string" ? body.cwd.trim() : "";
        if (requestedWorkingDirectory.length > 4_096) {
          throw new tmux.ValidationError("工作目录路径不能超过 4096 个字符。");
        }
        const workingDirectory = requestedWorkingDirectory || project?.path;
        if (!workingDirectory) {
          throw new tmux.ValidationError("请选择项目或输入工作目录。");
        }
        const normalizedRequestedDirectory = requestedWorkingDirectory.replace(/^~(?=\/|$)/, homedir());
        const recordProjectKey = project && (!requestedWorkingDirectory || resolve(normalizedRequestedDirectory) === resolve(project.path))
          ? project.name
          : null;
        const session = await this.operations.createSession(body.name.trim(), workingDirectory);
        this.invalidateSessionList();
        this.db.recordTmuxSession(session, { projectKey: recordProjectKey, createdByDeviceId: deviceId });
        let initialTask: { status: "submitted" | "failed"; error?: string } | undefined;
        if (taskDescription) {
          try {
            await this.submitInitialCodexWorktreeTask(session, taskDescription);
            initialTask = { status: "submitted" };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger?.warn("could not submit initial Codex worktree task", {
              sessionId: session.id,
              error: message,
            });
            initialTask = { status: "failed", error: message };
          }
        }
        sendJson(response, 201, {
          session: { ...session, codexHomeId: null },
          ...(initialTask ? { initialTask } : {}),
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const workspaceSessionMatch = /^\/workspaces\/([^/]+)\/session$/.exec(apiPath);
    if (request.method === "POST" && workspaceSessionMatch) {
      let workspaceId: string;
      try { workspaceId = decodeURIComponent(workspaceSessionMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid workspace id." }); return; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(request); }
      catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "Expected a JSON request body." }); return; }
      try {
        const workspace = this.db.getTaskWorkspaceById(workspaceId);
        if (!workspace || workspace.status === "removed") { sendJson(response, 404, { error: "Task workspace not found." }); return; }
        if (workspace.followups_closed_at) {
          sendJson(response, 409, { error: "Task workspace is archived; create a new task to continue editing." });
          return;
        }
        if (workspace.status !== "ready" && workspace.status !== "retained") {
          sendJson(response, 409, { error: "Task workspace is not ready." });
          return;
        }
        const task = this.db.getTask(workspace.task_guid);
        if (!task) { sendJson(response, 404, { error: "Task for this workspace no longer exists." }); return; }
        if (task.state === "QUEUED" || task.state === "RUNNING") {
          sendJson(response, 409, { error: "任务仍在执行；请等待本轮结束后再打开可写 tmux session。" });
          return;
        }
        const existingRecords = this.db.listTmuxSessionsForWorkspace(workspaceId);
        for (const record of existingRecords) {
          if (record.ended_at) continue;
          const live = await this.operations.findSession(record.tmux_session_id);
          if (live) {
            sendJson(response, 200, { session: { ...live, codexHomeId: record.codex_home_id, workspaceId, taskGuid: workspace.task_guid, workspaceBranch: workspace.branch, workspaceStatus: workspace.status } });
            return;
          }
          this.db.markTmuxSessionEnded(record.tmux_session_id);
        }
        const requestedName = typeof body.name === "string" ? body.name.trim() : "";
        const name = requestedName || workspaceSessionName(workspace.branch, workspace.workspace_id);
        const workingDirectory = await verifyTaskWorkspace(workspace);
        const session = await this.operations.createSession(name, workingDirectory);
        this.invalidateSessionList();
        this.db.recordTmuxSession(session, {
          projectKey: workspace.project_key,
          createdByDeviceId: deviceId,
          workspaceId,
        });
        sendJson(response, 201, {
          session: { ...session, codexHomeId: null, workspaceId, taskGuid: workspace.task_guid, workspaceBranch: workspace.branch, workspaceStatus: workspace.status },
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const sessionTaskMatch = /^\/sessions\/([^/]+)\/tasks$/.exec(apiPath);
    if (request.method === "POST" && sessionTaskMatch) {
      if (!this.createTaskFromSession) { sendJson(response, 501, { error: "Bridge Task Desk task creation is unavailable." }); return; }
      let sessionId: string;
      try { sessionId = decodeURIComponent(sessionTaskMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(request); }
      catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "Expected a JSON request body." }); return; }
      if (typeof body.description !== "string" || !body.description.trim() || body.description.length > 20_000) {
        sendJson(response, 400, { error: "description must contain 1 to 20000 characters" });
        return;
      }
      if (body.summary !== undefined && (typeof body.summary !== "string" || body.summary.length > 300)) {
        sendJson(response, 400, { error: "summary must be a string up to 300 characters" });
        return;
      }
      if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim() || body.idempotencyKey.length > 200)) {
        sendJson(response, 400, { error: "idempotencyKey must contain 1 to 200 characters" });
        return;
      }
      if (typeof body.sourceDirectory !== "string" || !body.sourceDirectory.trim() || body.sourceDirectory.length > 4_096
        || typeof body.expectedBaseSha !== "string" || !/^[a-f\d]{40,64}$/i.test(body.expectedBaseSha)) {
        sendJson(response, 400, { error: "sourceDirectory and expectedBaseSha are required" });
        return;
      }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
        const panePath = this.operations.getCurrentPanePath
          ? await this.operations.getCurrentPanePath(sessionId, session)
          : session.cwd;
        const source = await inspectTaskSourceDirectory(panePath);
        const project = await this.projectForSession(sessionId, panePath);
        this.db.recordTmuxSession(session, { projectKey: project.name, createdByDeviceId: deviceId });
        const task = await this.createTaskFromSession({
          idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
          summary: typeof body.summary === "string" ? body.summary : undefined,
          description: body.description,
          projectKey: project.name,
          createWorktree: true,
        }, {
          directory: source.directory,
          tmuxSessionId: sessionId,
          expectedDirectory: body.sourceDirectory,
          expectedBaseSha: body.expectedBaseSha,
        });
        sendJson(response, 201, { task, latest_run: this.db.getLatestRun(task.task_guid) });
      } catch (error) {
        if (error instanceof GitWorkspaceError) {
          sendJson(response, error.statusCode, { error: error.message });
        } else {
          sendDashboardError(response, error);
        }
      }
      return;
    }
    const sessionOpenMatch = /^\/sessions\/([^/]+)\/open$/.exec(apiPath);
    if (request.method === "POST" && sessionOpenMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(sessionOpenMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("Session no longer exists.");
        const saved = this.db.recordTmuxSessionOpen(sessionId);
        if (!saved) throw new tmux.SessionNotFoundError("Session record no longer exists.");
        sendJson(response, 200, {
          session: {
            id: session.id,
            name: session.name,
            openCount: saved.open_count,
            lastOpenedAt: saved.last_opened_at,
          },
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    const sessionUpdateMatch = /^\/sessions\/([^/]+)$/.exec(apiPath);
    if (request.method === "PATCH" && sessionUpdateMatch) {
      let sessionId: string;
      try { sessionId = decodeURIComponent(sessionUpdateMatch[1]!); }
      catch { sendJson(response, 400, { error: "Invalid tmux session id." }); return; }
      let body: Record<string, unknown>;
      try { body = await readJsonBody(request); }
      catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : "Expected a JSON request body." }); return; }
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const requestedWorkingDirectory = typeof body.workingDirectory === "string"
        ? body.workingDirectory.trim()
        : typeof body.cwd === "string" ? body.cwd.trim() : "";
      if (!tmux.isValidSessionName(name)) {
        sendJson(response, 400, { error: "Session name must start with a letter or number and use only letters, numbers, dot, dash, or underscore." });
        return;
      }
      if (!requestedWorkingDirectory || requestedWorkingDirectory.length > 4_096) {
        sendJson(response, 400, { error: "workingDirectory must contain 1 to 4096 characters." });
        return;
      }
      try {
        const session = await this.operations.findSession(sessionId);
        if (!session) throw new tmux.SessionNotFoundError("Session no longer exists.");
        const workingDirectory = await tmux.resolveWorkingDirectory(requestedWorkingDirectory);
        const currentDirectory = this.operations.getCurrentPanePath
          ? await this.operations.getCurrentPanePath(sessionId, session)
          : session.cwd;
        const actualDirectory = await tmux.resolveWorkingDirectory(currentDirectory);
        const latest = this.db.getLatestTmuxSession(sessionId);
        const saved = latest?.tmux_created_at === session.createdAt && latest.ended_at === null && latest.suspended_at === null
          ? latest : null;
        const currentLogicalDirectory = saved?.working_directory_override ?? actualDirectory;
        const logicalDirectoryChanged = currentLogicalDirectory !== workingDirectory;
        if (logicalDirectoryChanged && saved?.workspace_id) {
          throw new DashboardBodyError("关联任务工作区的 Session 不能直接改工作目录；请从任务详情打开对应工作区。", 409);
        }
        const updateSession = this.operations.updateSession ?? tmux.updateSession;
        const updated = await updateSession(sessionId, name, workingDirectory);
        this.invalidateSessionList();
        const projectKey = this.projectKeyForExactDirectory(workingDirectory);
        const observed = this.db.recordTmuxSession(updated, { projectKey });
        const record = this.db.setTmuxSessionWorkingDirectory(
          observed.record_id,
          actualDirectory,
          workingDirectory === actualDirectory ? null : workingDirectory,
        );
        if (!record) throw new tmux.SessionNotFoundError("Session record no longer exists.");
        const workspace = record.workspace_id ? this.db.getTaskWorkspaceById(record.workspace_id) : null;
        sendJson(response, 200, {
          session: {
            ...updated,
            cwd: record.working_directory,
            endedAt: record.ended_at,
            suspendedAt: record.suspended_at,
            openCount: record.open_count,
            lastOpenedAt: record.last_opened_at,
            codexHomeId: record.codex_home_id,
            workspaceId: workspace?.workspace_id ?? null,
            taskGuid: workspace?.task_guid ?? null,
            workspaceBranch: workspace?.branch ?? null,
            workspaceStatus: workspace?.status ?? null,
            snapshot: this.resurrect.snapshotForSession(updated.name),
          },
        });
      } catch (error) {
        if (error instanceof GitWorkspaceError) sendJson(response, error.statusCode, { error: error.message });
        else sendDashboardError(response, error);
      }
      return;
    }
    const deleteMatch = /^\/sessions\/(.+)$/.exec(apiPath);
    if (request.method === "DELETE" && deleteMatch) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(deleteMatch[1]);
      } catch {
        sendJson(response, 400, { error: "Invalid tmux session id." });
        return;
      }
      try {
        await this.withSessionLifecycleLock(async () => {
          const live = await this.operations.findSession(sessionId);
          const expected = expectedSessionCreatedAt(request);
          const suspended = this.db.listTmuxSessionsForDashboard().filter((record) =>
            record.tmux_session_id === sessionId && record.ended_at === null && record.suspended_at !== null
              && (expected === undefined || record.tmux_created_at === expected));
          const liveMatches = live && (expected === undefined || live.createdAt === expected);
          const source = url.searchParams.get("source");
          if (source !== null && source !== "ssh-fallback") throw new DashboardBodyError("不支持的快照来源。", 400);
          const fallback = this.sshFallbackSnapshots
            ? (source === "ssh-fallback" ? await this.sshFallbackSnapshots.list() : await this.listSshFallbackSnapshots())
              .filter((record) => record.id === sessionId
              && (expected === undefined || record.createdAt === expected)) : [];
          if (fallback.length > 1 || (source === null && fallback.length > 0 && (liveMatches || suspended.length > 0))) {
            throw new DashboardBodyError("Session ID 有多个匹配项，请先核对快照来源。", 409);
          }
          if (source === "ssh-fallback" || (source === null && !liveMatches && suspended.length === 0 && fallback.length === 1)) {
            const item = fallback[0];
            if (!item || !this.sshFallbackSnapshots) throw new DashboardBodyError("SSH 降级快照不存在或已变化。", 409);
            const originals = this.db.listTmuxSessionsForDashboard().filter((record) =>
              record.tmux_session_id === item.id && record.tmux_created_at === item.createdAt);
            if (originals.length > 1 || originals.some((record) => record.ended_at !== null || record.suspended_at !== null)) {
              throw new DashboardBodyError("原 Session 的 Web 状态已变化，请先核对快照。", 409);
            }
            await this.sshFallbackSnapshots.endSuspended(item.id, item.createdAt);
            if (originals[0]) this.db.markTmuxSessionRecordEnded(originals[0].record_id);
            this.invalidateSessionList();
            sendEmpty(response, 204);
            return;
          }
          if ((liveMatches && suspended.length > 0) || suspended.length > 1) {
            throw new DashboardBodyError("Session ID 有多个匹配项，请刷新后重试。", 409);
          }
          let record: StoredTmuxSession;
          if (liveMatches) {
            this.assertNoSuspendedSnapshotConflict(live.name);
            record = this.db.observeTmuxSession(live);
            await this.operations.killSession(sessionId);
          } else {
            const candidate = suspended[0];
            if (!candidate) {
              assertExpectedSessionCreatedAt(request, live?.createdAt);
              throw new tmux.SessionNotFoundError("Session no longer exists.");
            }
            record = candidate;
            if ((await this.operations.listSessions()).some((session) => session.name === record.session_name)) {
              throw new DashboardBodyError("同名 Session 正在运行，请先改名后再终结挂起记录。", 409);
            }
          }
          this.invalidateSessionList();
          this.db.markTmuxSessionRecordEnded(record.record_id);
          if (this.manageSessionSnapshots) this.resurrect.disableSession(record.session_name);
          sendEmpty(response, 204);
        });
      } catch (error) {
        sendDashboardError(response, error);
      }
      return;
    }
    sendJson(response, 404, { error: "Not found." });
  }

  private async handleComposerTransferSessionRequest(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    deviceId: string | null,
    isAuthorized: () => boolean,
  ): Promise<void> {
    const apiPath = url.pathname.slice(API_PREFIX.length);
    const createMatch = /^\/sessions\/([^/]+)\/composer-transfer$/.exec(apiPath);
    const targetMatch = /^\/sessions\/([^/]+)\/composer-transfer\/([^/]+)$/.exec(apiPath);
    const itemMatch = /^\/sessions\/([^/]+)\/composer-transfer\/([^/]+)\/([^/]+)\/items\/([^/]+)$/.exec(apiPath);
    const consumeMatch = /^\/sessions\/([^/]+)\/composer-transfer\/([^/]+)\/([^/]+)\/(consume|adopt)$/.exec(apiPath);
    let sessionId: string;
    try {
      sessionId = decodeURIComponent((createMatch ?? targetMatch ?? itemMatch ?? consumeMatch)![1]!);
    } catch {
      sendJson(response, 400, { error: "Invalid tmux session id." });
      return;
    }
    try {
      const session = await this.operations.findSession(sessionId);
      if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
      assertExpectedSessionCreatedAt(request, session.createdAt);
      const record = this.db.observeTmuxSession(session);
      const targetDeviceId = deviceId ?? "local";
      if (createMatch && request.method === "POST") {
        await readJsonBody(request).catch(() => ({}));
        const result = await this.composerTransfers.createTarget({
          sessionRecordId: record.record_id,
          tmuxSessionId: session.id,
          sessionCreatedAt: session.createdAt,
          deviceId: targetDeviceId,
        });
        sendJson(response, 201, result);
        return;
      }
      if (targetMatch) {
        const targetId = decodeURIComponent(targetMatch[2]!);
        if (request.method === "GET") {
          sendJson(response, 200, {
            transfers: this.composerTransfers.listForTarget(targetId, session.id, session.createdAt, targetDeviceId).map(publicComposerTransfer),
          });
          return;
        }
        if (request.method === "DELETE") {
          await this.composerTransfers.cancelTarget(targetId, session.id, session.createdAt, targetDeviceId);
          await this.composerAssets.discardCancelledTarget(targetId);
          sendJson(response, 200, { ok: true });
          return;
        }
      }
      if (itemMatch && request.method === "GET") {
        const targetId = decodeURIComponent(itemMatch[2]!);
        const transferId = decodeURIComponent(itemMatch[3]!);
        const itemId = decodeURIComponent(itemMatch[4]!);
        const item = this.composerTransfers.getTargetItem(targetId, session.id, session.createdAt, targetDeviceId, transferId, itemId);
        const fileInfo = await stat(item.local_path);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Content-Type", item.content_type);
        response.setHeader("Content-Length", String(fileInfo.size));
        response.setHeader("Content-Disposition", `inline; filename="${item.file_name.replace(/[\"\\\r\n]/g, "_")}"`);
        const stream = createReadStream(item.local_path);
        stream.on("error", () => { if (!response.headersSent) sendJson(response, 404, { error: "传输文件已不存在。" }); else response.destroy(); });
        stream.pipe(response);
        return;
      }
      if (consumeMatch && request.method === "POST") {
        if (consumeMatch[4] === "adopt") {
          try { await readJsonBody(request); } catch { throw new DashboardBodyError("草稿附件请求无效。", 400); }
        } else await readJsonBody(request).catch(() => ({}));
        const targetId = decodeURIComponent(consumeMatch[2]!);
        const transferId = decodeURIComponent(consumeMatch[3]!);
        if (consumeMatch[4] === "adopt") {
          if (expectedSessionCreatedAt(request) !== session.createdAt) throw new DashboardBodyError("缺少或错误的 Session 标识。", 409);
          const context: ComposerAssetContext = { sessionId: session.id, sessionCreatedAt: session.createdAt, sessionRecordId: record.record_id, deviceId: targetDeviceId };
          sendJson(response, 200, await this.composerAssets.adopt(context, targetId, transferId, isAuthorized));
        } else {
          sendJson(response, 200, publicComposerTransfer(this.composerTransfers.consumeTargetTransfer(
            targetId, session.id, session.createdAt, targetDeviceId, transferId,
          )));
        }
        return;
      }
      sendJson(response, 404, { error: "手机传输接口不存在。" });
    } catch (error) {
      if (!response.destroyed) sendDashboardError(response, error);
    }
  }

  private async handleComposerAssetRequest(
    request: IncomingMessage, response: ServerResponse, url: URL, deviceId: string | null, isAuthorized: () => boolean,
  ): Promise<void> {
    const apiPath = url.pathname.slice(API_PREFIX.length);
    const match = /^\/sessions\/([^/]+)\/composer-assets(?:\/(.*))?$/.exec(apiPath);
    if (!match) return sendJson(response, 404, { error: "草稿附件接口不存在。" });
    try {
      if (!isAuthorized()) throw new DashboardBodyError("设备授权已失效。", 401);
      const sessionId = decodeURIComponent(match[1]!);
      const session = await this.operations.findSession(sessionId);
      if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
      if (expectedSessionCreatedAt(request) !== session.createdAt) throw new DashboardBodyError("缺少或错误的 Session 标识。", 409);
      const record = this.db.observeTmuxSession(session);
      const context: ComposerAssetContext = { sessionId: session.id, sessionCreatedAt: session.createdAt, sessionRecordId: record.record_id, deviceId: deviceId ?? "local" };
      const action = match[2] ?? "";
      if (request.method === "GET" && action === "pending") {
        sendJson(response, 200, this.composerAssets.listPending(context)); return;
      }
      const ack = /^adoptions\/([^/]+)\/ack$/.exec(action);
      if (request.method === "POST" && ack) {
        try { await readJsonBody(request); } catch { throw new DashboardBodyError("草稿附件请求无效。", 400); }
        this.composerAssets.acknowledge(context, decodeURIComponent(ack[1]!)); sendJson(response, 200, { ok: true }); return;
      }
      if (request.method === "POST" && (action === "resolve" || action === "touch")) {
        const body = await readJsonBody(request);
        const ids = body.assetIds;
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new DashboardBodyError("草稿附件引用无效。", 400);
        if (action === "resolve") sendJson(response, 200, { assets: await this.composerAssets.resolveForSend(context, ids as string[], isAuthorized) });
        else { this.composerAssets.touch(context, ids as string[]); sendJson(response, 200, { ok: true }); }
        return;
      }
      const content = /^([^/]+)\/content$/.exec(action);
      if (request.method === "GET" && content) {
        const assetId = decodeURIComponent(content[1]!);
        const { path, item } = await this.composerAssets.getFile(context, assetId);
        const thumbnail = url.searchParams.get("thumbnail") === "1" ? await this.composerAssets.getThumbnail(context, assetId) : null;
        if (thumbnail) await this.composerAssets.getFile(context, assetId);
        if (!isAuthorized()) throw new DashboardBodyError("设备授权已失效。", 401);
        if (url.searchParams.get("thumbnail") === "1" && !thumbnail) { sendEmpty(response, 204); return; }
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        response.setHeader("Content-Type", thumbnail ? "image/jpeg" : item.content_type);
        response.setHeader("Content-Length", String(thumbnail?.sizeBytes ?? item.size_bytes));
        response.setHeader("Content-Disposition", "attachment");
        const gate = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          if (!isAuthorized()) return callback(new Error("device authorization revoked"));
          callback(null, chunk);
        } });
        try { await pipeline(createReadStream(thumbnail?.path ?? path), gate, response); }
        catch { if (!response.destroyed) response.destroy(); }
        return;
      }
      if (request.method === "DELETE" && /^[^/]+$/.test(action)) {
        this.composerAssets.release(context, decodeURIComponent(action)); sendJson(response, 200, { ok: true }); return;
      }
      sendJson(response, 404, { error: "草稿附件接口不存在。" });
    } catch (error) {
      if (!response.destroyed) sendDashboardError(response, error);
    }
  }

  /** The trial page only addresses the verified foreground CLI. Do not change
   * the SSH Composer contract or attach a terminal to deliver a prompt. */
  private async handleLiveAction(
    request: IncomingMessage, response: ServerResponse, deviceId: string | null, context: LiveRequest,
    history?: SessionHistoryReader,
  ): Promise<void> {
    const body = await readJsonBody(request).catch(() => { throw new PaneReadError(400, "无效的对话操作。"); });
    const { target, controlId, idempotencyKey } = body;
    const keys = { interrupt: "Escape", previous: "Up", next: "Down", confirm: "Enter", cancel: "Escape" } as const;
    const action = body.action as SessionChatAction;
    if (typeof target !== "string" || !/^[\w-]{43}$/.test(target) || typeof controlId !== "string"
        || !/^[\w-]{43}$/.test(controlId) || typeof action !== "string" || (action !== "send" && !Object.hasOwn(keys, action))) {
      throw new PaneReadError(400, "缺少当前对话或操作无效。");
    }
    const { source, id, createdAt } = context;
    const historyContext = body.historyContext;
    if (historyContext !== undefined && (typeof historyContext !== "string" || !/^[\w-]{43}$/.test(historyContext))) {
      throw new PaneReadError(400, "对话绑定参数无效。");
    }
    const verifyBinding = async () => {
      if (historyContext === undefined) return;
      if (!this.paneReader || !history) throw new PaneReadError(503, "当前无法核对对话绑定，请刷新后重试。");
      await verifySessionBinding({ ...context, source: this.paneReader }, history, historyContext as string);
    };
    if (action !== "send") {
      const frame = await verifyLiveAction(context, target, controlId, action);
      ensureLiveAuthorization(context);
      await source.sendSessionKey(frame.paneId, keys[action]);
      ensureLiveAuthorization(context);
      sendJson(response, 200, { ok: true, status: "sent" });
      return;
    }

    if (typeof idempotencyKey !== "string" || !/^[\w-]{12,100}$/.test(idempotencyKey)) {
      throw new PaneReadError(400, "缺少消息标识。");
    }
    const session = await this.operations.findSession(id);
    if (!session || session.id !== id || session.createdAt !== createdAt) throw new PaneReadError(409, "会话已结束或重建。");
    const text = typeof body.text === "string"
      ? body.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "") : "";
    const files = await this.composerAttachments(body.attachments, deviceId, request, id, createdAt);
    const prompt = buildComposerPrompt(text, files);
    if (!prompt || Buffer.byteLength(prompt, "utf8") > MAX_SUBMISSION_BYTES) throw new PaneReadError(400, "请输入消息或添加附件，消息内容需在 32 KiB 以内。");
    const fingerprint = await submissionFingerprint(prompt, this.attachmentDirectories);
    const { frame } = await readLiveSession(context);
    if (frame.target !== target) throw new PaneReadError(409, "已切换窗格或进程，请重新打开对话。");
    ensureLiveAuthorization(context);
    const claim = this.db.beginTmuxComposerAction({
      sessionRecordId: this.db.observeTmuxSession(session).record_id, deviceId,
      idempotencyKey: "live:" + (deviceId ?? "local") + ":" + idempotencyKey,
      content: prompt, submissionFingerprint: fingerprint,
    });
    if (claim.kind === "conflict") throw new PaneReadError(409, "此消息标识已用于其他内容。");
    if (claim.kind === "existing") {
      const ok = claim.status === "sent" || claim.status === "confirmed";
      const resultUnknown = claim.status === "sending" || claim.status === "unconfirmed";
      sendJson(response, resultUnknown ? 202 : ok ? 200 : 409, { ok, duplicate: true, actionId: claim.actionId,
        status: claim.status, resultUnknown, error: claim.error });
      return;
    }
    let attempted = false;
    try {
      if (frame.state !== "ready" || frame.controlId !== controlId) {
        throw new PaneReadError(409, "当前输入框不可用或内容已变化，请检查终端。");
      }
      const pasted = /(?:^|\s)\$[^\s$]+$/u.test(prompt) ? prompt + " " : prompt;
      await source.pasteTextToPane(frame.paneId, pasted, async () => {
        await verifyBinding();
        await verifyLiveAction(context, target, controlId, "send");
        ensureLiveAuthorization(context);
        attempted = true;
      });
      await new Promise<void>(resolve => setTimeout(resolve, TERMINAL_PASTE_SETTLE_MS));
      await source.sendEnterToPane(frame.paneId, async () => {
        await verifyBinding();
        const current = await readLiveSession(context);
        if (current.frame.target !== target || current.frame.state !== "draft" || !pastedPromptMatches(current.draft, pasted)) {
          throw new PaneReadError(409, "粘贴后窗格或输入内容发生变化，没有发送回车。");
        }
        ensureLiveAuthorization(context);
      });
      this.db.finishTmuxSessionAction(claim.actionId, "sent");
      if (!response.destroyed) sendJson(response, 200, { ok: true, status: "sent", actionId: claim.actionId });
    } catch (error) {
      const message = attempted ? "可能已写入终端，请先检查输入和对话，避免重复发送。"
        : error instanceof PaneReadError ? error.message : "未能粘贴消息，请检查当前终端。";
      this.db.finishTmuxSessionAction(claim.actionId, attempted ? "unconfirmed" : "failed", message);
      if (!attempted) throw new PaneReadError(error instanceof PaneReadError ? error.status : 503, message);
      if (!response.destroyed) sendJson(response, 202, { ok: false, resultUnknown: true, status: "unconfirmed", error: message });
    }
  }

  private async handleComposerRequest(
    request: IncomingMessage,
    response: ServerResponse,
    sessionId: string,
    deviceId: string | null,
    isAuthorized: () => boolean,
  ): Promise<void> {
    try {
      const client = firstHeaderValue(request.headers["x-bridge-client"]);
      if (client !== "ios-native-ssh" && client !== "android-native-ssh") {
        throw new DashboardBodyError("Composer API 仅支持原生 SSH 客户端。", 400);
      }
      const createdAt = expectedSessionCreatedAt(request);
      if (createdAt === undefined) throw new DashboardBodyError("缺少 Session createdAt。", 400);
      validateNativeSshBindingHeaders(request);
      const session = await this.operations.findSession(sessionId);
      if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
      assertExpectedSessionCreatedAt(request, session.createdAt);
      if (session.createdAt !== createdAt) throw new DashboardBodyError("Session 已结束或重建，请刷新后重试。", 409);
      if (!isAuthorized()) throw new DashboardBodyError("设备授权已失效。", 401);

      const body = await readJsonBody(request);
      const idempotencyKey = body.idempotencyKey;
      if (typeof idempotencyKey !== "string" || idempotencyKey.length < 1 || idempotencyKey.length > 200
        || /[\u0000-\u001f\u007f]/.test(idempotencyKey)) {
        throw new DashboardBodyError("idempotencyKey 无效。", 400);
      }
      const text = typeof body.text === "string"
        ? body.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
        : "";
      const attachments = await this.composerAttachments(body.attachments, deviceId, request, sessionId, createdAt);
      const prompt = buildComposerPrompt(text, attachments);
      if (!prompt.trim()) throw new DashboardBodyError("Enter a message or attach a file.", 400);
      if (Buffer.byteLength(prompt, "utf8") > MAX_SUBMISSION_BYTES) {
        throw new DashboardBodyError("The message is too long.", 400);
      }
      const record = this.db.observeTmuxSession(session);
      const fingerprint = await submissionFingerprint(prompt, this.attachmentDirectories);
      const claim = this.db.beginTmuxComposerAction({
        sessionRecordId: record.record_id,
        deviceId,
        idempotencyKey,
        content: prompt,
        submissionFingerprint: fingerprint,
      });
      if (claim.kind === "conflict") {
        throw new DashboardBodyError("相同幂等键对应了不同消息或 Session 上下文。", 409);
      }
      if (claim.kind === "existing") {
        const resultUnknown = claim.status === "sending" || claim.status === "unconfirmed";
        sendJson(response, resultUnknown ? 202 : 200, {
          ok: claim.status === "sent" || claim.status === "confirmed",
          duplicate: true,
          actionId: claim.actionId,
          status: claim.status,
          resultUnknown,
          ...(claim.error ? { error: claim.error } : {}),
        });
        return;
      }

      const inspectReviewPane = this.operations.inspectReviewPane ?? tmux.inspectReviewPane;
      const pasteTextToPane = this.operations.pasteTextToPane ?? tmux.pasteTextToPane;
      const sendEnterToPane = this.operations.sendEnterToPane ?? tmux.sendEnterToPane;
      const pane = await inspectReviewPane(sessionId, session);
      let pasteAttempted = false;
      let pasted = false;
      let enterAttempted = false;
      try {
        await pasteTextToPane(pane.paneId, prompt, async () => {
          if (!isAuthorized()) throw new DashboardBodyError("设备授权已失效，消息结果未知。", 401);
          const current = await this.operations.findSession(sessionId);
          if (!current || current.createdAt !== createdAt) throw new DashboardBodyError("Session 已变化，消息结果未知。", 409);
          pasteAttempted = true;
        });
        pasted = true;
        await new Promise<void>((resolve) => setTimeout(resolve, TERMINAL_PASTE_SETTLE_MS));
        await sendEnterToPane(pane.paneId, async () => {
          if (!isAuthorized()) throw new DashboardBodyError("设备授权已失效，消息结果未知。", 401);
          const current = await this.operations.findSession(sessionId);
          if (!current || current.createdAt !== createdAt) throw new DashboardBodyError("Session 已变化，消息结果未知。", 409);
          enterAttempted = true;
        });
        this.db.finishTmuxSessionAction(claim.actionId, "sent");
        sendJson(response, 200, { ok: true, actionId: claim.actionId, status: "sent", resultUnknown: false });
      } catch (error) {
        const resultUnknown = pasted || pasteAttempted || enterAttempted;
        const message = error instanceof Error ? error.message : "Composer 发送失败。";
        this.db.finishTmuxSessionAction(claim.actionId, resultUnknown ? "unconfirmed" : "failed", message);
        if (resultUnknown) {
          sendJson(response, 202, { ok: false, actionId: claim.actionId, status: "unconfirmed", resultUnknown: true, error: message });
        } else {
          sendDashboardError(response, error);
        }
      }
    } catch (error) {
      if (!response.writableEnded) sendDashboardError(response, error);
    }
  }

  private async nativeAttachmentScope(
    request: IncomingMessage,
    expectedSessionId?: string,
    expectedCreatedAt?: number,
  ): Promise<string | undefined> {
    if (firstHeaderValue(request.headers["x-bridge-client"]) !== "ios-native-ssh") return undefined;
    const sessionId = firstHeaderValue(request.headers["x-bridge-ssh-session-id"]);
    const createdAt = expectedSessionCreatedAt(request);
    const host = firstHeaderValue(request.headers["x-bridge-ssh-host"]);
    const port = firstHeaderValue(request.headers["x-bridge-ssh-port"]);
    const username = firstHeaderValue(request.headers["x-bridge-ssh-username"]);
    if (!sessionId || !/^\$\d{1,16}$/.test(sessionId) || createdAt === undefined || !host || !port || !username) {
      throw new DashboardBodyError("iOS Composer 附件缺少完整 Session 上下文。", 400);
    }
    if ((expectedSessionId && expectedSessionId !== sessionId) || (expectedCreatedAt !== undefined && expectedCreatedAt !== createdAt)) {
      throw new DashboardBodyError("附件与当前 Session 上下文不一致。", 409);
    }
    if (host.length > 253 || /[\s\u0000-\u001f\u007f\/?#@]/.test(host)
      || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535
      || username.length > 255 || /[\s\u0000-\u001f\u007f]/.test(username)) {
      throw new DashboardBodyError("iOS Composer 附件 SSH 上下文无效。", 400);
    }
    const live = await this.operations.findSession(sessionId);
    if (!live) throw new tmux.SessionNotFoundError("tmux session not found.");
    if (live.createdAt !== createdAt) throw new DashboardBodyError("Session 已结束或重建，请重新上传附件。", 409);
    return [sessionId, String(createdAt), host.toLowerCase(), port, username].join("\u0000");
  }

  private async composerAttachments(
    value: unknown,
    deviceId: string | null,
    request: IncomingMessage,
    sessionId: string,
    createdAt: number,
  ): Promise<Array<{ name: string; contentType: string; path: string; isImage: boolean }>> {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 16) throw new DashboardBodyError("附件列表无效。", 400);
    const owner = deviceId ?? "local";
    const scope = await this.nativeAttachmentScope(request, sessionId, createdAt);
    const root = await realpath(this.attachmentDirectory).catch(() => null);
    if (!root) throw new DashboardBodyError("附件存储不可用。", 503);
    const result: Array<{ name: string; contentType: string; path: string; isImage: boolean }> = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) throw new DashboardBodyError("附件引用无效。", 400);
      const record = item as Record<string, unknown>;
      const uploadId = record.uploadId;
      if (typeof uploadId !== "string" || !/^[a-f0-9-]{36}$/i.test(uploadId)) throw new DashboardBodyError("附件上传 ID 无效。", 400);
      const status = this.attachmentUploads.status(uploadId, owner, scope) as { result?: { fileName?: unknown; filePath?: unknown } };
      const filePath = status.result?.filePath;
      if (typeof filePath !== "string") throw new DashboardBodyError("附件尚未上传完成。", 409);
      const canonical = await realpath(filePath).catch(() => null);
      const fileInfo = canonical ? await lstat(canonical).catch(() => null) : null;
      if (!canonical || !fileInfo?.isFile() || fileInfo.isSymbolicLink() || (canonical !== root && !canonical.startsWith(`${root}${sep}`))) {
        throw new DashboardBodyError("附件路径无效。", 400);
      }
      const name = normalizeComposerAttachmentName(record.name, typeof status.result?.fileName === "string" ? status.result.fileName : "attachment");
      const contentType = normalizeComposerContentType(record.contentType);
      result.push({ name, contentType, path: canonical, isImage: contentType.startsWith("image/") });
    }
    return result;
  }

  public async handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    deviceId: string | null,
    isAuthorized: () => boolean,
    verifiedMobileTicket = false,
  ): Promise<void> {
    if (!isAuthorized()) {
      rejectUpgrade(socket, 401, "pairing required");
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const shellTerminal = url.pathname === "/tmux-dashboard/shell"
      || (url.pathname === "/tmux-dashboard/terminal" && url.searchParams.get("mode") === "shell");
    if (!shellTerminal && url.pathname !== "/tmux-dashboard/terminal") {
      socket.destroy();
      return;
    }
    const origin = request.headers.origin;
    try {
      const nativeTicketOrigin = verifiedMobileTicket && (!origin || isNativeAppOrigin(origin));
      if (!nativeTicketOrigin && (!origin || new URL(origin).host !== request.headers.host)) {
        rejectUpgrade(socket, 403, "Cross-origin terminal connections are not allowed.");
        return;
      }
    } catch {
      rejectUpgrade(socket, 403, "Cross-origin terminal connections are not allowed.");
      return;
    }

    const sessionId = url.searchParams.get("session") || "";
    const session = tmux.isSessionId(sessionId) ? await this.operations.findSession(sessionId) : undefined;
    if (!isAuthorized()) {
      rejectUpgrade(socket, 401, "pairing required");
      return;
    }
    if (!session) {
      rejectUpgrade(socket, 404, "tmux session not found.");
      return;
    }
    const createdAt = url.searchParams.get("createdAt");
    if (createdAt !== null && (!/^\d+$/.test(createdAt) || Number(createdAt) !== session.createdAt)) {
      rejectUpgrade(socket, 409, "tmux session has changed.");
      return;
    }
    const cols = clampDimension(Number(url.searchParams.get("cols")), 20, 400) || 80;
    const rows = clampDimension(Number(url.searchParams.get("rows")), 5, 200) || 24;
    if (shellTerminal) {
      try {
        const workingDirectory = await this.sessionDashboardWorkingDirectory(sessionId, session);
        this.websocketServer.handleUpgrade(request, socket, head, (client) => {
          this.clients.add(client);
          this.openShellTerminal(client, {
            sessionId,
            workingDirectory,
            cols,
            rows,
            isAuthorized,
          });
        });
      } catch (error) {
        rejectUpgrade(socket, error instanceof DashboardBodyError ? error.statusCode : 404, error instanceof Error ? error.message : "Session 工作目录不可用。");
      }
      return;
    }
    const storedSession = this.db.observeTmuxSession(session);
    this.websocketServer.handleUpgrade(request, socket, head, (client) => {
      this.clients.add(client);
      this.openTerminal(client, {
        sessionId,
        sessionCreatedAt: session.createdAt,
        sessionRecordId: storedSession.record_id,
        deviceId,
        cols,
        rows,
        historyCache: url.searchParams.get("history") === "local-cache-v1",
        isAuthorized,
      });
    });
  }

  public get hasIncompleteUploads(): boolean { return this.attachmentUploads.hasIncompleteUploads; }
  public get hasActiveDevelopmentOperations(): boolean { return this.liveActions.size > 0; }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.filePreviews.clear();
    for (const controller of this.paneReads) controller.abort();
    this.sessionListController?.abort(new Error("Tmux Dashboard stopped"));
    for (const client of this.clients) client.close(1001, "Server shutting down");
    this.clients.clear();
    this.websocketServer.close();
    await this.composerAssets.dispose();
    await this.composerTransfers.dispose();
    await this.attachmentUploads.dispose();
  }

  public revalidateClients(): void {
    for (const check of this.clientAuthorizationChecks.values()) check();
  }

  private ensureAttachmentStorage(): Promise<void> {
    if (!this.attachmentStorageReady) {
      this.attachmentStorageReady = this.migrateAttachmentStorage().catch((error: unknown) => {
        this.attachmentStorageReady = null;
        throw error;
      });
    }
    return this.attachmentStorageReady;
  }

  private async migrateAttachmentStorage(): Promise<void> {
    if (this.attachmentDirectory !== ATTACHMENT_DIRECTORY) {
      await mkdir(this.attachmentDirectory, { recursive: true, mode: 0o700 });
      await chmod(this.attachmentDirectory, 0o700);
      return;
    }
    const dataDirectory = join(homedir(), ".feishu-codex-bridge");
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    await chmod(dataDirectory, 0o700);
    await mkdir(ATTACHMENT_DIRECTORY, { recursive: true, mode: 0o700 });
    await chmod(ATTACHMENT_DIRECTORY, 0o700);
    if (LEGACY_ATTACHMENT_DIRECTORY === ATTACHMENT_DIRECTORY) return;

    const legacyFiles = await readdir(LEGACY_ATTACHMENT_DIRECTORY).catch((error: unknown) => {
      const code = typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
      if (code === "ENOENT") return [];
      throw error;
    });
    for (const fileName of legacyFiles) {
      if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.[a-z\d]{1,12}$/i.test(fileName)) continue;
      const sourcePath = join(LEGACY_ATTACHMENT_DIRECTORY, fileName);
      const sourceInfo = await lstat(sourcePath).catch(() => null);
      if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink()) continue;
      const targetPath = join(ATTACHMENT_DIRECTORY, fileName);
      try {
        await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL);
        await chmod(targetPath, 0o600);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
        if (code !== "EEXIST") throw error;
      }
    }
  }

  private async findImageAttachmentPath(fileName: string): Promise<string | null> {
    for (const directory of this.attachmentDirectories) {
      const filePath = join(directory, fileName);
      const fileInfo = await lstat(filePath).catch(() => null);
      if (fileInfo?.isFile() && !fileInfo.isSymbolicLink()) return filePath;
    }
    return null;
  }

  private scheduleCodexSkillRefresh(
    codexHomePath: string,
    projectCwd: string,
    scopeKeys: string[],
  ): Promise<void> | null {
    const scopeKey = [...scopeKeys].sort().join("\u0000");
    if (!scopeKey) return null;
    const active = this.skillRefreshes.get(scopeKey);
    if (active) return active;

    const now = Date.now();
    const lastAttempt = this.skillRefreshAttempts.get(scopeKey) ?? 0;
    if (now - lastAttempt < CODEX_SKILL_REFRESH_RETRY_MS) return null;
    this.skillRefreshAttempts.set(scopeKey, now);

    const refresh = (async (): Promise<void> => {
      const discovery = await discoverCodexSkills({ codexHomePath, projectCwd });
      this.db.syncCodexSkills(discovery.sources, discovery.skills);
    })();
    this.skillRefreshes.set(scopeKey, refresh);
    void refresh.catch(() => undefined).finally(() => {
      if (this.skillRefreshes.get(scopeKey) === refresh) this.skillRefreshes.delete(scopeKey);
    });
    return refresh;
  }

  private async validateReviewRequest(
    sessionId: string,
    targetValue: unknown,
    rawAnchors: unknown,
  ): Promise<{ target: TmuxReviewTarget; anchors: TmuxReviewAnchor[]; pane: tmux.TmuxReviewPaneSnapshot }> {
    const target = parseTmuxReviewTarget(targetValue);
    if (!target || target.sessionId !== sessionId) {
      throw new DashboardBodyError("A valid original Session review target is required.", 400);
    }
    if (!Array.isArray(rawAnchors) || rawAnchors.length < 1 || rawAnchors.length > MAX_GIT_REVIEW_ANCHORS) {
      throw new DashboardBodyError("A review request requires 1..20 line anchors.", 400);
    }
    const parsedAnchors = rawAnchors.map(parseTmuxReviewAnchor);
    if (parsedAnchors.some((anchor) => anchor === null)) {
      throw new DashboardBodyError("A review anchor is invalid.", 400);
    }
    const anchors = parsedAnchors as TmuxReviewAnchor[];
    const context = await this.readReviewContext(sessionId);
    const mismatch = tmuxReviewTargetMismatch(target, {
      sessionExists: true,
      sessionId,
      paneId: context.pane.paneId,
      gitRoot: context.inspection.gitRoot,
      foregroundCodex: context.pane.foregroundCodex,
    });
    if (mismatch) throw new DashboardBodyError(mismatch, 409);

    for (const anchor of anchors) {
      let untrackedText: string | undefined;
      const file = context.inspection.files.find((candidate) => candidate.path === anchor.path);
      if (file?.status === "untracked") {
        const preview = await previewGitChangeFile(context.pane.cwd, file.path, target.gitRoot);
        if (preview.kind === "text" && !preview.truncated && typeof preview.text === "string") {
          untrackedText = preview.text;
        }
      }
      const anchorMismatch = reviewAnchorMismatch(
        anchor,
        context.inspection.files,
        context.inspection.patch,
        untrackedText,
      );
      if (anchorMismatch) throw new DashboardBodyError(`Review anchor is stale: ${anchorMismatch}`, 409);
    }
    return { target, anchors, pane: context.pane };
  }

  private async readReviewContext(sessionId: string): Promise<{
    session: tmux.TmuxSession;
    pane: tmux.TmuxReviewPaneSnapshot;
    inspection: Awaited<ReturnType<typeof inspectGitChanges>>;
  }> {
    const session = await this.operations.findSession(sessionId);
    if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
    if (!this.operations.inspectReviewPane) {
      throw new DashboardBodyError("Foreground tmux pane inspection is unavailable.", 503);
    }
    const pane = await this.operations.inspectReviewPane(sessionId, session);
    const inspection = await inspectGitChanges(pane.cwd);
    return { session, pane, inspection };
  }

  private sessionDirectoryOverride(sessionId: string, createdAt: number): string | null {
    const saved = this.db.getLatestTmuxSession(sessionId);
    return saved?.tmux_created_at === createdAt && saved.ended_at === null && saved.suspended_at === null
      ? saved.working_directory_override : null;
  }

  private async sessionDashboardWorkingDirectory(sessionId: string, session: tmux.TmuxSession): Promise<string> {
    const override = this.sessionDirectoryOverride(sessionId, session.createdAt);
    if (override) {
      try {
        return await tmux.resolveWorkingDirectory(override);
      } catch {
        throw new DashboardBodyError("Session 的 Git 工作目录不可用，请重新编辑工作目录。", 404);
      }
    }
    return this.operations.getCurrentPanePath
      ? await this.operations.getCurrentPanePath(sessionId, session)
      : session.cwd;
  }

  private assertNoSuspendedSnapshotConflict(sessionName: string): void {
    if (this.db.listTmuxSessionsForDashboard().some((record) =>
      record.session_name === sessionName && record.ended_at === null && record.suspended_at !== null)) {
      throw new DashboardBodyError("存在同名的挂起 Session，请先恢复或改名以保护快照。", 409);
    }
  }

  private async listSshFallbackSnapshots(liveSessions?: tmux.TmuxSession[]) {
    try { return await this.sshFallbackSnapshots?.list(liveSessions) ?? []; }
    catch (error) {
      this.logger?.warn("could not read SSH fallback snapshots", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private withSessionLifecycleLock<T>(action: () => Promise<T>, invalidate = true): Promise<T> {
    const next = this.sessionLifecycleQueue.then(async () => {
      if (invalidate) this.invalidateSessionList();
      return action();
    });
    this.sessionLifecycleQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private invalidateSessionList(): void {
    this.sessionListGeneration += 1;
    const controller = this.sessionListController;
    this.sessionListController = undefined;
    this.sessionListRefresh = null;
    // A query started before create/delete must not rewrite the newer Session state.
    controller?.abort(new DashboardBodyError("Session 列表已变化，请重新读取。", 503));
  }

  private async listLiveSessions(): Promise<tmux.TmuxSession[]> {
    if (this.sessionListRefresh) return this.sessionListRefresh;
    const generation = this.sessionListGeneration;
    const controller = new AbortController();
    this.sessionListController = controller;
    const started = performance.now();
    let phase = "tmux-enumeration";
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new DashboardBodyError("tmux Session 列表查询超时，请重试。", 503);
        reject(error);
        controller.abort(error);
      }, this.sessionListTimeoutMs);
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    const refresh = (async () => {
      let sessions = await Promise.race([this.operations.listSessions({ signal: controller.signal }), timeout]);
      const assertCurrent = () => {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (generation !== this.sessionListGeneration) throw new DashboardBodyError("Session 列表已变化，请重新读取。", 503);
      };
      assertCurrent();
      const elapsedMs = Math.round(performance.now() - started);
      if (elapsedMs >= 1_000) this.logger?.warn("tmux session list query was slow", {
        elapsedMs, enumerationMs: elapsedMs,
      });
      // Do not restore snapshots or reconcile SQLite from a page read. Both
      // are explicit lifecycle operations and are intentionally moved out of
      // the request path so a tmux-resurrect/plugin stall cannot block Web.
      return sessions;
    })();
    this.sessionListRefresh = refresh;
    try {
      return await refresh;
    } catch (error) {
      if (!this.stopped && generation === this.sessionListGeneration) this.logger?.warn("tmux session list query failed", {
        phase, elapsedMs: Math.round(performance.now() - started),
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      clearTimeout(timer!);
      if (this.sessionListRefresh === refresh) this.sessionListRefresh = null;
      if (this.sessionListController === controller) this.sessionListController = undefined;
    }
  }

  private codexHomeOptions(): CodexHistoryHome[] {
    const now = Date.now();
    if (this.codexHomeOptionsCache && now - this.codexHomeOptionsCache.at < CODEX_HOME_OPTIONS_CACHE_MS) {
      return this.codexHomeOptionsCache.homes;
    }
    const homes = this.discoverCodexHomes();
    this.codexHomeOptionsCache = { at: now, homes };
    return homes;
  }

  private async projectForSession(sessionId: string, directory: string): Promise<{ name: string; path: string }> {
    const sessionRecord = this.db.getLatestTmuxSession(sessionId);
    const registeredProject = sessionRecord?.project_key ? this.db.getAvailableProject(sessionRecord.project_key) : null;
    const sourceRoot = await resolveGitRoot(directory);
    const sourceCommonDirectory = await resolveGitCommonDirectory(sourceRoot);
    const matches: Array<{ name: string; path: string }> = [];
    for (const project of this.db.listAvailableProjects()) {
      try {
        const projectRoot = await resolveGitRoot(project.path);
        if (await resolveGitCommonDirectory(projectRoot) === sourceCommonDirectory) {
          matches.push({ name: project.name, path: project.path });
        }
      } catch {
        // A project can be registered while its Git checkout is unavailable.
      }
    }
    const preferred = registeredProject && matches.find((project) => project.name === registeredProject.name);
    if (preferred) return preferred;
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new GitWorkspaceError("此仓库登记了多个项目名称，请先为 tmux Session 指定项目。", 409);
    }
    throw new GitWorkspaceError("当前 Session 目录不属于任何可用的登记项目。", 409);
  }

  private projectKeyForExactDirectory(directory: string): string | null {
    const resolvedDirectory = resolve(directory);
    return this.db.listAvailableProjects().find((project) => resolve(project.path) === resolvedDirectory)?.name ?? null;
  }

  private async codexHomePathForSession(sessionId: string, session?: tmux.TmuxSession): Promise<string> {
    const sessionRecord = this.db.getLatestTmuxSession(sessionId);
    const savedHome = sessionRecord?.codex_home_id
      ? this.codexHomeOptions().find((home) => home.id === sessionRecord.codex_home_id)
      : undefined;
    if (savedHome) return resolve(savedHome.path);

    const inspection = this.operations.inspectCodexHome
      ? await this.operations.inspectCodexHome(sessionId, session).catch(() => null)
      : null;
    if (inspection?.status === "running" && inspection.path) return resolve(inspection.path);
    return resolve(process.env.CODEX_HOME ?? join(homedir(), ".codex"));
  }

  private async tmuxSessionActionView(item: StoredTmuxSessionAction): Promise<StoredTmuxSessionAction & {
    imageAttachments: Array<{ name: string; url: string }>;
  }> {
    const candidates: Array<{ name: string; fileName: string }> = [];
    const content = item.content.replace(IMAGE_ATTACHMENT_TAG, (_tag, index: string, path: string) => {
      const fileName = basename(path);
      if (IMAGE_ATTACHMENT_FILENAME.test(fileName)) candidates.push({ name: `Image #${index}`, fileName });
      return "";
    }).replace(/\n[\t ]*\n(?:[\t ]*\n)+/g, "\n\n").trim();
    const imageAttachments = (await Promise.all(candidates.map(async (candidate) => {
      if (!await this.findImageAttachmentPath(candidate.fileName)) return null;
      return {
        name: candidate.name,
        url: `${API_PREFIX}/attachments/images/${encodeURIComponent(candidate.fileName)}`,
      };
    }))).filter((candidate): candidate is { name: string; url: string } => candidate !== null);
    return { ...item, content, imageAttachments };
  }

  private async previewSessionFile(
    request: IncomingMessage, response: ServerResponse, sessionId: string,
    deviceId: string | null, authorized: () => boolean, ticket?: string,
  ): Promise<void> {
    if (!authorized()) throw new DashboardBodyError("设备授权已失效。", 401);
    const now = Date.now();
    for (const [key, entry] of this.filePreviews) {
      if (entry.expiresAt <= now) this.filePreviews.delete(key);
      else break;
    }
    const saved = ticket ? this.filePreviews.get(ticket) : undefined;
    if (ticket && (!saved || saved.sessionId !== sessionId || saved.deviceId !== deviceId)) {
      throw new DashboardBodyError("文件链接已失效，请刷新预览。", 404);
    }
    const createdAt = saved?.createdAt ?? expectedSessionCreatedAt(request);
    if (createdAt === undefined) throw new DashboardBodyError("缺少 Session 标识，请刷新后重试。", 409);
    const body: Record<string, unknown> = saved ? {} : await readJsonBody(request).catch(() => {
      throw new DashboardBodyError("文件预览请求无效。", 400);
    });
    const input = saved?.path ?? body.path;
    const root = saved?.root ?? body.expectedRoot;
    if (typeof input !== "string" || (root !== undefined && typeof root !== "string")) {
      throw new DashboardBodyError("文件路径无效。", 400);
    }
    const context = await this.getSessionFileContext(sessionId, "", createdAt, root);
    const file = await openPreviewFile(context.rootPath, input);
    try {
      if (saved) {
        if (file.version !== saved.version) throw new DashboardBodyError("文件已变化，请刷新预览。", 409);
        if (!authorized()) throw new DashboardBodyError("设备授权已失效。", 401);
        const encoded = encodeURIComponent(file.name).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        const requested = new URL(request.url!, "http://localhost").searchParams.get("inline");
        const destination = request.headers["sec-fetch-dest"];
        const html = saved.inline === "html" && requested === "html" && (!destination || destination === "iframe");
        const pdf = saved.inline === "pdf" && requested === "pdf";
        if (html || pdf) {
          // Interactive reports can contain inline JS/CSS and embedded images.
          // Apply the sandbox on the response too, independent of the embedding UI.
          const policy = html ? [
            "sandbox allow-scripts", "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
            "img-src data: blob:", "font-src data:", "media-src data: blob:", "connect-src 'none'",
            "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
          ].join("; ") : "frame-ancestors 'self'";
          response.setHeader("Content-Security-Policy", policy);
          response.setHeader("X-Frame-Options", "SAMEORIGIN");
        }
        response.setHeader("Content-Type", html ? "text/html; charset=utf-8" : pdf ? "application/pdf" : "application/octet-stream");
        response.setHeader("Content-Disposition", (html || pdf ? "inline" : "attachment") + "; filename*=UTF-8''" + encoded);
        response.setHeader("Content-Length", String(file.size));
        if (file.size === 0) response.end();
        else await pipeline(file.handle.createReadStream({ end: file.size - 1, autoClose: false }), response);
        return;
      }
      const description = await describePreview(file, body.imageOnly === true);
      if (!authorized()) throw new DashboardBodyError("设备授权已失效。", 401);
      // Only validated UTF-8 text within the existing preview size limit qualifies.
      const inlineHtml = description.type === "text" && /\.html?$/i.test(file.name);
      const id = randomUUID();
      if (this.filePreviews.size >= 512) this.filePreviews.delete(this.filePreviews.keys().next().value!);
      this.filePreviews.set(id, {
        sessionId, deviceId, createdAt, root: context.rootPath, path: file.path,
        version: file.version, inline: inlineHtml ? "html" : description.type === "pdf" ? "pdf" : null,
        expiresAt: Date.now() + 15 * 60_000,
      });
      sendJson(response, 200, {
        ...description, root: context.rootPath, name: file.name, path: file.path, relativePath: file.relativePath,
        size: file.size, modifiedAt: file.modifiedAt, inlineHtml: inlineHtml || undefined,
        downloadUrl: API_PREFIX + "/sessions/" + encodeURIComponent(sessionId) + "/file-preview/" + id,
      });
    } finally {
      await file.handle.close();
    }
  }

  private async projectTodoRoot(sessionId: string, createdAt: number): Promise<string> {
    // One display-message reads the identity and path together without listing
    // other Sessions. Injected tmux implementations may only expose findSession.
    const pane = this.paneReader
      ? await this.paneReader.readSessionPane(sessionId).catch(() => null)
      : await this.operations.findSession(sessionId).then(session => session && session.windows > 0
        ? { sessionId: session.id, createdAt: session.createdAt, cwd: session.cwd } : null);
    if (!pane) throw new DashboardBodyError("无法读取当前 Session，请刷新后重试。", 404);
    if (pane.sessionId !== sessionId || pane.createdAt !== createdAt) {
      throw new DashboardBodyError("Session 已结束或重建，请刷新后重试。", 409);
    }
    const directory = this.sessionDirectoryOverride(sessionId, createdAt) ?? pane.cwd;
    const root = directory.startsWith("/") ? await realpath(directory).catch(() => null) : null;
    if (!root || !await stat(root).then(info => info.isDirectory(), () => false)) {
      throw new DashboardBodyError("项目目录不可用，请检查 Session 工作目录。", 404);
    }
    return root;
  }

  private async handleProjectTodos(
    request: IncomingMessage, response: ServerResponse, url: URL, encodedSession: string,
    itemId: string | undefined, isAuthorized: () => boolean,
  ): Promise<void> {
    const method = request.method;
    if (itemId ? method !== "PATCH" && method !== "DELETE" : method !== "GET" && method !== "POST") {
      throw new DashboardBodyError("不支持该待办操作。", 405);
    }
    const createdAt = expectedSessionCreatedAt(request);
    if (!createdAt || !/^(?:%24|\$)\d{1,16}$/.test(encodedSession)) {
      throw new DashboardBodyError("请指定 Session 和创建时间。", 400);
    }
    // Read the entire mutation before resolving the live directory. The client
    // can assert the root it saw, but cannot select another project's list.
    const body = method === "GET" ? {} : await readJsonBody(request).catch(() => {
      throw new DashboardBodyError("待办请求必须是有效的 JSON 对象。", 400);
    });
    const root = await this.projectTodoRoot(decodeURIComponent(encodedSession), createdAt);
    if (!isAuthorized()) throw new DashboardBodyError("设备授权已失效。", 401);
    if (method === "GET") {
      sendJson(response, 200, url.searchParams.get("summary") === "1"
        ? { root, pendingCount: this.db.projectTodos.pendingCount(root) }
        : { root, items: this.db.projectTodos.list(root) });
      return;
    }
    if (typeof body.expectedRoot !== "string") throw new DashboardBodyError("缺少待办所属目录。", 400);
    if (body.expectedRoot !== root) throw new DashboardBodyError("工作目录已变化，请重新打开项目待办。", 409);
    const id = itemId ?? body.id;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new DashboardBodyError("待办标识无效。", 400);
    const text = () => {
      const value = typeof body.text === "string" ? body.text.trim() : "";
      if (!value || value.length > 2000 || value.includes("\0")) throw new DashboardBodyError("待办内容需为 1 至 2000 个字符。", 400);
      return value;
    };
    const store = this.db.projectTodos;
    let saved: boolean;
    if (method === "POST") {
      saved = store.create(root, id, text());
    } else {
      const version = body.version;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        throw new DashboardBodyError("待办版本无效。", 400);
      }
      if (method === "DELETE") saved = store.remove(root, id, version);
      else if ("text" in body && !("completed" in body)) saved = store.update(root, id, version, { text: text() });
      else if (typeof body.completed === "boolean" && !("text" in body)) saved = store.update(root, id, version, { completed: body.completed });
      else throw new DashboardBodyError("请单独修改待办内容或完成状态。", 400);
    }
    if (!saved) throw new DashboardBodyError("该待办已被修改或删除，请刷新后核对。", 409);
    sendJson(response, method === "POST" ? 201 : 200, { root, items: store.list(root) });
  }

  private async getSessionFileContext(
    sessionId: string, requestedPath: string, expectedCreatedAt?: number, expectedRoot?: string,
  ): Promise<SessionFileContext> {
    if (!tmux.isSessionId(sessionId)) throw new DashboardBodyError("Invalid tmux session id.", 400);
    const session = await this.operations.findSession(sessionId);
    if (!session) throw new tmux.SessionNotFoundError("tmux session not found.");
    if (expectedCreatedAt !== undefined && session.createdAt !== expectedCreatedAt) {
      throw new DashboardBodyError("Session 已结束或重建，请刷新后重试。", 409);
    }
    const workingDirectory = await this.sessionDashboardWorkingDirectory(sessionId, session);
    const rootPath = await realpath(workingDirectory).catch(() => {
      throw new DashboardBodyError("The session working directory is unavailable.", 404);
    });
    if (expectedRoot !== undefined && expectedRoot !== rootPath) {
      throw new DashboardBodyError("Session 目录已变化，请重新打开文件页。", 409);
    }
    const relativePath = normalizeSessionRelativePath(requestedPath);
    const candidatePath = resolve(rootPath, relativePath);
    if (!isPathInside(rootPath, candidatePath)) {
      throw new DashboardBodyError("The requested path is outside the session directory.", 400);
    }
    const absolutePath = await realpath(candidatePath);
    if (!isPathInside(rootPath, absolutePath)) {
      throw new DashboardBodyError("The requested path is outside the session directory.", 403);
    }
    return {
      session,
      rootPath,
      absolutePath,
      path: relative(rootPath, absolutePath).split(sep).join("/"),
    };
  }

  private async listSessionFiles(sessionId: string, requestedPath: string, expectedCreatedAt?: number, expectedRoot?: string): Promise<{
    session: { id: string; name: string; createdAt: number };
    root: string;
    path: string;
    entries: Array<{ name: string; type: "directory" | "file"; size: number; modifiedAt: number }>;
    truncated: boolean;
  }> {
    const context = await this.getSessionFileContext(sessionId, requestedPath, expectedCreatedAt, expectedRoot);
    if (!(await stat(context.absolutePath)).isDirectory()) {
      throw new DashboardBodyError("The selected path is not a directory.", 400);
    }
    const names = await readdir(context.absolutePath);
    const entries = [] as Array<{ name: string; type: "directory" | "file"; size: number; modifiedAt: number }>;
    for (const name of names.slice(0, 2_000)) {
      const entryPath = join(context.absolutePath, name);
      const entryStat = await lstat(entryPath).catch(() => null);
      if (!entryStat || entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        entries.push({ name, type: "directory", size: 0, modifiedAt: entryStat.mtimeMs });
      } else if (entryStat.isFile()) {
        entries.push({ name, type: "file", size: entryStat.size, modifiedAt: entryStat.mtimeMs });
      }
    }
    entries.sort((left, right) => Number(right.type === "directory") - Number(left.type === "directory")
      || left.name.localeCompare(right.name));
    return {
      session: { id: context.session.id, name: context.session.name, createdAt: context.session.createdAt },
      root: context.rootPath,
      path: context.path,
      entries,
      truncated: names.length > 2_000,
    };
  }

  private async openShellTerminal(client: WebSocket, data: ShellTerminalData): Promise<void> {
    let cleanedUp = false;
    let stopHeartbeat: (() => void) | null = null;
    let outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let outputBytes = 0;
    const outputQueue: string[] = [];
    const flushOutput = (): void => {
      if (outputFlushTimer) clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
      outputBytes = 0;
      if (!ensureAuthorized() || client.readyState !== WebSocket.OPEN || outputQueue.length === 0) {
        outputQueue.length = 0;
        return;
      }
      client.send(outputQueue.splice(0).join(""));
    };
    const queueOutput = (output: string): void => {
      if (cleanedUp || client.readyState !== WebSocket.OPEN) return;
      outputQueue.push(output);
      outputBytes += Buffer.byteLength(output);
      if (outputBytes >= 256 * 1024) {
        flushOutput();
        return;
      }
      if (!outputFlushTimer) outputFlushTimer = setTimeout(flushOutput, 16);
    };
    const clearIdleTimer = (): void => {
      if (data.idleTimer) clearTimeout(data.idleTimer);
      data.idleTimer = undefined;
    };
    const scheduleIdleDestroy = (): void => {
      clearIdleTimer();
      data.idleTimer = setTimeout(() => {
        data.idleTimer = undefined;
        if (cleanedUp || !data.minimized) return;
        cleanup();
        if (client.readyState === WebSocket.OPEN) client.close(1000, "shell terminal idle timeout");
      }, SHELL_TERMINAL_IDLE_TIMEOUT_MS);
    };
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.clients.delete(client);
      this.clientAuthorizationChecks.delete(client);
      stopHeartbeat?.();
      stopHeartbeat = null;
      clearIdleTimer();
      if (outputFlushTimer) clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
      outputQueue.length = 0;
      try {
        if (data.proc && !data.proc.killed) data.proc.kill("SIGTERM");
      } catch {
        // The shell may already have exited.
      }
      try { data.terminal?.close(); } catch { /* Already closed. */ }
    };
    const ensureAuthorized = (): boolean => {
      if (cleanedUp) return false;
      if (data.isAuthorized()) return true;
      cleanup();
      if (client.readyState === WebSocket.OPEN) client.close(1008, "Session authorization expired or revoked");
      return false;
    };
    this.clientAuthorizationChecks.set(client, ensureAuthorized);
    client.once("close", cleanup);
    client.once("error", cleanup);
    stopHeartbeat = startTerminalHeartbeat(client, this.heartbeatIntervalMs, setInterval, clearInterval, ensureAuthorized);
    client.on("message", (message, isBinary) => {
      if (!ensureAuthorized() || isBinary) return;
      let payload: unknown;
      try { payload = JSON.parse(message.toString()); } catch { return; }
      if (typeof payload !== "object" || payload === null) return;
      const control = payload as { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
      if (control.type === "minimize") {
        data.minimized = true;
        scheduleIdleDestroy();
        return;
      }
      if (control.type === "restore") {
        data.minimized = false;
        clearIdleTimer();
        return;
      }
      if (control.type === "destroy") {
        cleanup();
        if (client.readyState === WebSocket.OPEN) client.close(1000, "shell terminal closed");
        return;
      }
      if (control.type === "input") {
        data.minimized = false;
        clearIdleTimer();
        const input = validateTerminalInput(control.data);
        if (!input) {
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "input-error", message: "终端输入单次不能超过 32 KiB。" }));
          return;
        }
        try { data.terminal?.write(input); }
        catch {
          if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "input-error", message: "无法写入网页命令终端。" }));
        }
        return;
      }
      if (control.type === "resize") {
        const cols = clampDimension(control.cols, 20, 400);
        const rows = clampDimension(control.rows, 5, 200);
        if (!cols || !rows) return;
        data.cols = cols;
        data.rows = rows;
        data.terminal?.resize(cols, rows);
        try { if (data.proc && !data.proc.killed) data.proc.kill("SIGWINCH"); } catch { /* Best effort. */ }
      }
    });

    try {
      if (!ensureAuthorized()) return;
      const configuredShell = process.env.SHELL?.trim();
      const shell = configuredShell && configuredShell.startsWith("/") ? configuredShell : "/bin/zsh";
      const inheritedUtf8Locale = [process.env.LC_ALL, process.env.LC_CTYPE, process.env.LANG]
        .find((locale) => locale && /UTF-?8/i.test(locale));
      const terminalLocale = inheritedUtf8Locale ?? "C.UTF-8";
      const child = (this.terminalRuntime ?? getBunRuntime()).spawn([shell, "-il"], {
        cwd: data.workingDirectory,
        env: {
          ...process.env,
          LANG: terminalLocale,
          LC_CTYPE: terminalLocale,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
          TMUX: undefined,
          TMUX_PANE: undefined,
        },
        terminal: {
          cols: data.cols,
          rows: data.rows,
          name: "xterm-256color",
          data: (_terminal, output) => {
            if (ensureAuthorized()) queueOutput(output);
          },
        },
      });
      data.proc = child;
      data.terminal = child.terminal;
      if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "ready", workingDirectory: data.workingDirectory }));
      }
      void child.exited.then((exitCode) => {
        if (cleanedUp) return;
        if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
          flushOutput();
          client.send(JSON.stringify({ type: "exit", code: exitCode }));
          client.close();
        }
        cleanup();
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法启动网页命令终端。";
      if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "error", message }));
        client.close(1011, "Could not start shell terminal.");
      }
      cleanup();
    }
  }

  private async openTerminal(client: WebSocket, data: TerminalData): Promise<void> {
    let cleanedUp = false;
    const inputState = this.terminalInputStates.get(data.sessionRecordId) ?? { version: 0, clients: 0 };
    inputState.clients += 1;
    this.terminalInputStates.set(data.sessionRecordId, inputState);
    let stopHeartbeat: (() => void) | null = null;
    const capturePane = this.operations.capturePane ?? tmux.capturePane;
    let initialScreenReady = data.historyCache === true;
    let outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    let historyCapturePending = false;
    let historyDirty = false;
    let historyDirtySince = 0;
    let historyCapturedAt = 0;
    let outputBytes = 0;
    let immediateOutputFlushUntil = 0;
    const outputQueue: Array<string | Uint8Array> = [];
    const flushOutput = (): void => {
      if (outputFlushTimer) clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
      outputBytes = 0;
      if (!ensureAuthorized() || client.readyState !== WebSocket.OPEN || outputQueue.length === 0) {
        outputQueue.length = 0;
        return;
      }
      const chunks = outputQueue.splice(0);
      client.send(Buffer.concat(chunks.map((chunk) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))));
    };
    const queueOutput = (output: string | Uint8Array): void => {
      if (cleanedUp || client.readyState !== WebSocket.OPEN) return;
      outputQueue.push(output);
      outputBytes += typeof output === "string" ? Buffer.byteLength(output) : output.byteLength;
      if (Date.now() < immediateOutputFlushUntil) {
        immediateOutputFlushUntil = Math.max(immediateOutputFlushUntil, Date.now() + SUBMIT_FAST_FLUSH_IDLE_MS);
        flushOutput();
        return;
      }
      if (outputBytes >= 256 * 1024) {
        flushOutput();
        return;
      }
      if (!outputFlushTimer) outputFlushTimer = setTimeout(flushOutput, 16);
    };
    const scheduleHistory = (delayMs = TERMINAL_HISTORY_UPDATE_DELAY_MS): void => {
      if (cleanedUp || client.readyState !== WebSocket.OPEN) return;
      if (!historyDirty) historyDirtySince = Date.now();
      historyDirty = true;
      if (historyCapturePending) return;
      if (historyTimer) {
        // Preserve the first prefetch, then wait for output to settle before
        // rebuilding history rather than repainting it throughout a burst.
        if (!historyCapturedAt) return;
        clearTimeout(historyTimer);
      }
      const minimumDelay = historyCapturedAt ? Math.max(0, TERMINAL_HISTORY_MIN_INTERVAL_MS - (Date.now() - historyCapturedAt)) : 0;
      const maximumDelay = Math.max(0, TERMINAL_HISTORY_MAX_STALE_MS - (Date.now() - historyDirtySince));
      historyTimer = setTimeout(() => {
        historyTimer = null;
        void captureHistory();
      }, Math.min(Math.max(delayMs, minimumDelay), maximumDelay));
    };
    const captureHistory = async (): Promise<void> => {
      if (!ensureAuthorized() || client.readyState !== WebSocket.OPEN || historyCapturePending) return;
      historyDirty = false;
      historyDirtySince = 0;
      historyCapturePending = true;
      try {
        const content = await capturePane(data.sessionId, TERMINAL_HISTORY_ROWS, {
          includeEscapeSequences: true,
          preserveTrailingWhitespace: true,
          timeoutMs: TERMINAL_HISTORY_CAPTURE_TIMEOUT_MS,
        });
        if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: "terminal-history", content }));
        }
      } catch {
        // Live PTY output remains usable if the optional history capture fails.
        if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: "terminal-history-error" }));
        }
      } finally {
        historyCapturePending = false;
        historyCapturedAt = Date.now();
        if (historyDirty) scheduleHistory();
      }
    };
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.clients.delete(client);
      this.clientAuthorizationChecks.delete(client);
      inputState.clients -= 1;
      if (inputState.clients === 0) this.terminalInputStates.delete(data.sessionRecordId);
      stopHeartbeat?.();
      stopHeartbeat = null;
      if (outputFlushTimer) clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
      if (historyTimer) clearTimeout(historyTimer);
      historyTimer = null;
      outputQueue.length = 0;
      try {
        if (data.proc && !data.proc.killed) data.proc.kill("SIGTERM");
      } catch {
        // The attach client may already have exited; never kill the tmux session.
      }
      try { data.terminal?.close(); } catch { /* Already closed. */ }
    };
    const ensureAuthorized = (): boolean => {
      if (cleanedUp) return false;
      if (data.isAuthorized()) return true;
      cleanup();
      if (client.readyState === WebSocket.OPEN) client.close(1008, "Session authorization expired or revoked");
      return false;
    };
    const captureView = this.operations.capturePaneView ?? tmux.capturePaneView;
    const readNewTarget = async () => {
      const session = await this.operations.findSession(data.sessionId);
      if (!session || session.createdAt !== data.sessionCreatedAt) return null;
      const pane = await (this.operations.inspectReviewPane ?? tmux.inspectReviewPane)(data.sessionId, session);
      // tmux can name the foreground group leader (e.g. bash) while its
      // Codex child owns the TUI. Verify the child on this exact pane's TTY.
      const codex = pane.foregroundCodex ?? await this.liveSession?.liveCodexProcess({
        sessionId: session.id, createdAt: session.createdAt, paneId: pane.paneId,
        panePid: pane.panePid, tty: pane.paneTty, command: pane.currentCommand, cwd: pane.cwd,
      }, AbortSignal.timeout(2_500));
      return codex ? { session, pane, codex } : null;
    };
    const confirmNewCommand = async (target: NonNullable<Awaited<ReturnType<typeof readNewTarget>>>, canWrite: () => boolean) => {
      const { pane, session, codex } = target;
      const deadline = performance.now() + NEW_COMMAND_WATCH_MS;
      try {
        while (canWrite() && performance.now() < deadline) {
          await new Promise<void>(resolve => setTimeout(resolve, NEW_COMMAND_POLL_MS));
          if (!canWrite()) return false;
          const choice = newWorktreeChoice(await captureView(pane.paneId, session));
          if (!choice) continue;
          if (choice !== "current" || !canWrite()) return false;
          // Re-read the foreground process and selection immediately before sending.
          await (this.operations.sendEnterToPane ?? tmux.sendEnterToPane)(pane.paneId, async () => {
            const latest = await readNewTarget();
            if (!latest || latest.pane.paneId !== pane.paneId || latest.pane.panePid !== pane.panePid
              || latest.pane.paneTty !== pane.paneTty || latest.pane.currentCommand !== pane.currentCommand
              || latest.codex.pid !== codex.pid || latest.codex.startedAt !== codex.startedAt) throw new Error("Codex pane changed.");
            const view = await captureView(pane.paneId, session);
            if (!canWrite() || performance.now() >= deadline || newWorktreeChoice(view) !== "current") {
              throw new Error("Worktree choice changed.");
            }
          });
          return true;
        }
        // Some sessions complete /new without a worktree menu. Only the initial command was sent.
        return canWrite();
      } catch {
        return false;
      }
    };
    this.clientAuthorizationChecks.set(client, ensureAuthorized);
    client.once("close", cleanup);
    client.once("error", cleanup);
    stopHeartbeat = startTerminalHeartbeat(client, this.heartbeatIntervalMs, setInterval, clearInterval, ensureAuthorized);
    client.on("message", async (message, isBinary) => {
      if (!ensureAuthorized()) return;
      if (isBinary) return;
      let payload: unknown;
      try {
        payload = JSON.parse(message.toString());
      } catch {
        return;
      }
      if (typeof payload !== "object" || payload === null) return;
      const control = payload as { type?: unknown; data?: unknown; text?: unknown; key?: unknown; requestId?: unknown; cols?: unknown; rows?: unknown; review?: unknown };
      if (control.type === "history-refresh") {
        if (data.historyCache) scheduleHistory(0);
        return;
      }
      if (control.type === "input") {
        const input = validateTerminalInput(control.data);
        if (!input) {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
              type: "input-error",
              message: "终端输入单次不能超过 32 KiB。",
            }));
          }
          return;
        }
        if (!data.terminal) return;
        inputState.version += 1;
        try {
          // Raw terminal data intentionally bypasses the message history. It may
          // contain passwords and is emitted once per key stroke.
          data.terminal.write(input);
        } catch {
          if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
              type: "input-error",
              message: "无法写入当前 tmux Session。",
            }));
          }
        }
        return;
      }
      if (
        control.type === "scroll"
        && typeof control.data === "string"
        && /^(?:\u001b\[<6[45];\d{1,3};\d{1,3}M){1,32}$/.test(control.data)
      ) {
          data.terminal?.write(control.data);
        return;
      }
      if (control.type === "submit" || control.type === "command" || control.type === "key" || control.type === "sequence") {
        const inputVersion = ++inputState.version;
        const requestId = typeof control.requestId === "string" && control.requestId.length <= 80
          ? control.requestId
          : "";
        const reply = (ok: boolean, message?: string): void => {
          if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
              type: "submission-result",
              requestId,
              ok,
              ...(message ? { message } : {}),
            }));
          }
        };
        const beginHistory = (
          actionType: "task_submit" | "terminal_command" | "shortcut" | "control_sequence",
          content: string,
        ): string | null => {
          try {
            return this.db.beginTmuxSessionAction({
              sessionRecordId: data.sessionRecordId,
              deviceId: data.deviceId,
              actionType,
              requestId: requestId || null,
              content,
            }).actionId;
          } catch {
            reply(false, "Could not save session operation history.");
            return null;
          }
        };
        const finishHistory = (
          actionId: string,
          status: "sent" | "confirmed" | "unconfirmed" | "failed",
          error: string | null = null,
        ): void => {
          try {
            this.db.finishTmuxSessionAction(actionId, status, error);
          } catch {
            // Keep the durable "sending" record when the outcome cannot be saved.
          }
        };
        if (control.type === "key") {
          const sequence = typeof control.key === "string" && Object.hasOwn(TERMINAL_SHORTCUT_SEQUENCES, control.key)
            ? TERMINAL_SHORTCUT_SEQUENCES[control.key]
            : undefined;
          if (!sequence) {
            reply(false, "Unsupported terminal shortcut.");
            return;
          }
          if (!data.terminal) {
            reply(false, "The tmux session is not attached.");
            return;
          }
          const actionId = beginHistory("shortcut", String(control.key));
          if (!actionId) return;
          try {
            data.terminal.write(sequence);
            finishHistory(actionId, "sent");
            reply(true);
          } catch {
            finishHistory(actionId, "failed", "Could not send the shortcut to the tmux session.");
            reply(false, "Could not send the shortcut to the tmux session.");
          }
          return;
        }
        if (control.type === "sequence") {
          const sequence = typeof control.data === "string"
            && control.data.length <= 80
            && /^[\u0001-\u0009\u000B-\u001F\u0020-\u007E]+$/.test(control.data)
            ? control.data
            : undefined;
          if (!sequence) {
            reply(false, "Unsupported control-key sequence.");
            return;
          }
          if (!data.terminal) {
            reply(false, "The tmux session is not attached.");
            return;
          }
          const actionId = beginHistory("control_sequence", controlSequenceForHistory(sequence));
          if (!actionId) return;
          try {
            data.terminal.write(sequence);
            finishHistory(actionId, "sent");
            reply(true);
          } catch {
            finishHistory(actionId, "failed", "Could not send the control-key sequence to the tmux session.");
            reply(false, "Could not send the control-key sequence to the tmux session.");
          }
          return;
        }
        if (typeof control.text !== "string") {
          reply(false, "The message must be text.");
          return;
        }
        const text = control.text
          .replace(/\r\n?/g, "\n")
          .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");
        if (!text.trim()) {
          reply(false, "Enter a message or attach an image.");
          return;
        }
        if (Buffer.byteLength(text, "utf8") > MAX_SUBMISSION_BYTES) {
          reply(false, "The message is too long.");
          return;
        }
        if (!data.terminal) {
          reply(false, "The tmux session is not attached.");
          return;
        }
        if (Object.hasOwn(control, "review") && control.type !== "submit") {
          reply(false, "A Git review target is valid only for a Codex submit.");
          return;
        }
        if (control.type === "submit" && Object.hasOwn(control, "review")) {
          const review = typeof control.review === "object" && control.review !== null
            ? control.review as Record<string, unknown>
            : {};
          const pasteTextToPane = this.operations.pasteTextToPane;
          const sendEnterToPane = this.operations.sendEnterToPane;
          if (!pasteTextToPane || !sendEnterToPane) {
            reply(false, "Explicit tmux pane-targeted review delivery is unavailable.");
            return;
          }
          let initialReview: Awaited<ReturnType<typeof this.validateReviewRequest>>;
          try {
            initialReview = await this.validateReviewRequest(data.sessionId, review.target, review.anchors);
          } catch (error) {
            reply(false, error instanceof Error ? error.message : "The original Git review target is stale.");
            return;
          }
          if (!ensureAuthorized()) return;

          let actionId: string;
          try {
            const fingerprint = await submissionFingerprint(text, this.attachmentDirectories);
            if (!ensureAuthorized()) return;
            const claim = this.db.beginTmuxSessionAction({
              sessionRecordId: data.sessionRecordId,
              deviceId: data.deviceId,
              actionType: "task_submit",
              requestId: requestId || null,
              content: text,
              submissionFingerprint: fingerprint,
            });
            if (claim.duplicate) {
              reply(false, "相同消息近期已提交到此 Session，可能正在处理；请先查看终端或操作历史，避免重复发送。");
              return;
            }
            actionId = claim.actionId;
          } catch {
            reply(false, "Could not save session operation history.");
            return;
          }

          let pasteAttempted = false;
          let pasted = false;
          let enterAttempted = false;
          try {
            // The HTTP preflight is advisory. Re-read the original target after
            // buffering and immediately before the explicit pane-targeted paste.
            await pasteTextToPane(initialReview.target.paneId, text, async () => {
              if (!ensureAuthorized()) throw new Error("设备权限已失效，评论未粘贴。");
              await this.validateReviewRequest(data.sessionId, review.target, review.anchors);
              if (!ensureAuthorized()) throw new Error("设备权限已失效，评论未粘贴。");
              pasteAttempted = true;
            });
            pasted = true;
            if (!ensureAuthorized()) {
              finishHistory(actionId, "unconfirmed", "设备权限在评论粘贴后失效；未继续发送回车。");
              return;
            }

            await new Promise<void>((resolve) => setTimeout(resolve, TERMINAL_PASTE_SETTLE_MS));
            if (!ensureAuthorized()) {
              finishHistory(actionId, "unconfirmed", "设备权限在评论粘贴后失效；未继续发送回车。");
              return;
            }
            // Enter is targeted to the original pane as well. If Codex exited,
            // another pane became active, or any anchor moved during the paste,
            // leave the text unsubmitted and report the outcome as unconfirmed.
            await sendEnterToPane(initialReview.target.paneId, async () => {
              if (!ensureAuthorized()) throw new Error("设备权限在评论粘贴后失效；未发送回车。");
              const beforeEnter = await this.validateReviewRequest(data.sessionId, review.target, review.anchors);
              if (!ensureAuthorized()) throw new Error("设备权限在评论粘贴后失效；未发送回车。");
              if (beforeEnter.target.paneId !== initialReview.target.paneId) {
                throw new Error("The review pane changed during paste; Enter was withheld.");
              }
              enterAttempted = true;
            });
            if (!ensureAuthorized()) {
              finishHistory(actionId, "unconfirmed", "回车可能已发送，但设备权限在确认前失效。");
              return;
            }
            finishHistory(actionId, "sent");
            reply(true);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Could not send the Git review to its original pane.";
            const mayHaveReachedPane = pasted || pasteAttempted;
            finishHistory(actionId, mayHaveReachedPane ? "unconfirmed" : "failed", message);
            reply(false, enterAttempted
              ? `${message} 回车是否送达不确定，请检查原 pane 后再决定是否重试。`
              : mayHaveReachedPane
                ? `${message} 评论文本可能已粘贴，但没有发送回车。`
                : message);
          }
          return;
        }
        const isCommand = control.type === "command";
        let actionId: string;
        try {
          const fingerprint = isCommand ? undefined : await submissionFingerprint(text, this.attachmentDirectories);
          if (!ensureAuthorized()) return;
          const claim = this.db.beginTmuxSessionAction({
            sessionRecordId: data.sessionRecordId,
            deviceId: data.deviceId,
            actionType: isCommand ? "terminal_command" : "task_submit",
            requestId: requestId || null,
            content: text,
            submissionFingerprint: fingerprint,
          });
          if (claim.duplicate) {
            reply(false, "相同消息近期已提交到此 Session，可能正在处理；请先查看终端或操作历史，避免重复发送。");
            return;
          }
          actionId = claim.actionId;
        } catch {
          reply(false, "Could not save session operation history.");
          return;
        }
        const paneBefore = isCommand ? undefined : await capturePane(data.sessionId, 200).catch(() => null);
        if (!ensureAuthorized()) {
          finishHistory(actionId, "failed", "设备权限已失效，消息未发送。");
          return;
        }
        if (paneBefore === null) {
          finishHistory(actionId, "failed", "无法读取 session 当前状态。");
          reply(false, "消息未发送：无法读取 session 当前状态，请稍后重试。");
          return;
        }
        try {
          const isNew = text.trim() === "/new";
          const canWrite = () => ensureAuthorized() && (!isNew || inputState.version === inputVersion);
          const target = isNew ? await readNewTarget().catch(() => null) : null;
          if (target) {
            const before = await captureView(target.pane.paneId, target.session).catch(() => null);
            if (!before || newWorktreeChoice(before)) {
              const message = "/new 未发送，请先检查当前终端是否已在选择 worktree。";
              finishHistory(actionId, "failed", message);
              reply(false, message);
              return;
            }
          }
          flushOutput();
          immediateOutputFlushUntil = Date.now() + SUBMIT_FAST_FLUSH_WINDOW_MS;
          if (!await writePastedTextThenEnter(data.terminal, text, canWrite)) {
            finishHistory(actionId, "unconfirmed", "输入或设备授权已变化；消息可能已部分写入，未继续发送回车。");
            reply(false, "输入或设备授权已变化；请先检查终端。");
            return;
          }
          if (isNew && (!target || !await confirmNewCommand(target, canWrite))) {
            const message = target
              ? "/new 已写入，终端、输入或 worktree 选择已变化，请检查终端。"
              : "/new 已写入，无法确认目标 Codex，未自动发送第二次回车，请检查终端。";
            finishHistory(actionId, "unconfirmed", message);
            reply(false, message);
            return;
          }
          if (isNew || paneBefore === undefined) {
            finishHistory(actionId, "sent");
            reply(true);
            return;
          }
          const confirmed = await waitForPaneChange(data.sessionId, paneBefore, text, capturePane, ensureAuthorized);
          finishHistory(
            actionId,
            confirmed ? "confirmed" : "unconfirmed",
            confirmed ? null : "未能从终端屏幕确认处理状态；消息可能已被接收。",
          );
          reply(
            confirmed,
            confirmed
              ? undefined
              : "消息已写入终端，但无法从屏幕确认处理状态；可能已开始执行。请先查看 Session，避免直接重发。",
          );
        } catch {
          const message = isCommand ? "Could not send the command to the tmux session." : "Could not send the message to the tmux session.";
          finishHistory(actionId, "failed", message);
          reply(false, message);
        }
        return;
      }
      if (control.type === "resize") {
        const cols = clampDimension(control.cols, 20, 400);
        const rows = clampDimension(control.rows, 5, 200);
        if (!cols || !rows) return;
        data.cols = cols;
        data.rows = rows;
        data.terminal?.resize(cols, rows);
        if (data.historyCache) scheduleHistory(TERMINAL_HISTORY_INITIAL_DELAY_MS);
        if (data.proc && !data.proc.killed) {
          try {
            data.proc.kill("SIGWINCH");
          } catch {
            return;
          }
        }
      }
    });

    try {
      if (!ensureAuthorized()) return;
      if (data.historyCache) client.send(JSON.stringify({ type: "terminal-history-ready" }));
      // LaunchAgents may omit locale variables even when the tmux server is UTF-8.
      // Give this attach client a UTF-8 locale so CJK text is emitted correctly.
      const inheritedUtf8Locale = [process.env.LC_ALL, process.env.LC_CTYPE, process.env.LANG]
        .find((locale) => locale && /UTF-?8/i.test(locale));
      const terminalLocale = inheritedUtf8Locale ?? "C.UTF-8";
      const child = (this.terminalRuntime ?? getBunRuntime()).spawn(["tmux", "attach-session", "-t", data.sessionId], {
        env: {
          ...process.env,
          LC_ALL: process.env.LC_ALL && /UTF-?8/i.test(process.env.LC_ALL) ? process.env.LC_ALL : undefined,
          LANG: terminalLocale,
          LC_CTYPE: terminalLocale,
          TMUX: undefined,
          TMUX_PANE: undefined,
          TERM: "xterm-256color",
        },
        terminal: {
          cols: data.cols,
          rows: data.rows,
          name: "xterm-256color",
          data: (_terminal, output) => {
            if (initialScreenReady) queueOutput(output);
            if (data.historyCache) scheduleHistory();
          },
        },
      });
      data.proc = child;
      data.terminal = child.terminal;
      void child.exited.then((exitCode) => {
        if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
          flushOutput();
          client.send(JSON.stringify({ type: "exit", code: exitCode }));
          client.close();
        }
      });
      if (data.historyCache) {
        scheduleHistory(TERMINAL_HISTORY_INITIAL_DELAY_MS);
      } else {
        // Older pages expect the original single-buffer snapshot protocol.
        const initialScreen = await captureInitialScreen(data.sessionId, data.rows, capturePane);
        if (!ensureAuthorized() || client.readyState !== WebSocket.OPEN) return;
        initialScreenReady = true;
        client.send(Buffer.from(initialScreen));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not attach to tmux session.";
      if (ensureAuthorized() && client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "error", message }));
        client.close(1011, "Could not attach to tmux session.");
      }
    }
  }
}

async function captureInitialScreen(sessionId: string, rows: number, capturePane = tmux.capturePane): Promise<string> {
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
  const snapshotRows = Math.max(rows, 1_000);
  let captured: string;
  try {
    captured = await capturePane(sessionId, snapshotRows, { alternateScreen: true, includeEscapeSequences: true });
  } catch {
    captured = await capturePane(sessionId, snapshotRows, { includeEscapeSequences: true });
  }
  const screen = captured.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
  return "\u001b[3J\u001b[2J\u001b[H" + screen;
}

function workspaceSessionName(branch: string, workspaceId: string): string {
  const branchName = branch.split("/").at(-1)?.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "task";
  return `task-${branchName.slice(0, 46)}-${workspaceId.slice(0, 6)}`;
}

async function waitForPaneChange(sessionId: string, before: string, submittedText: string, capturePane = tmux.capturePane, shouldContinue = () => true): Promise<boolean> {
  for (const delay of [120, 280, 560, 1_120, 2_240]) {
    if (!shouldContinue()) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (!shouldContinue()) return false;
    try {
      const after = await capturePane(sessionId, 200);
      if (hasNewSubmissionEcho(before, after, submittedText)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function hasNewSubmissionEcho(before: string, after: string, submittedText: string): boolean {
  const messageForEcho = submittedText.split(/<image\s+name=/i, 1)[0].trim() || "请打开并查看我附上的图片";
  const expected = normalizePaneText(messageForEcho);
  const expectedCompact = expected.replace(/\s+/g, "");
  const expectedSnippet = expected.slice(0, 32);
  const expectedCompactSnippet = expectedCompact.slice(0, 32);
  const beforeNormalized = normalizePaneText(before);
  const beforeCompact = beforeNormalized.replace(/\s+/g, "");
  const afterNormalized = normalizePaneText(after);
  const afterCompact = afterNormalized.replace(/\s+/g, "");
  return after !== before && (
    countOccurrences(afterNormalized, expectedSnippet) > countOccurrences(beforeNormalized, expectedSnippet)
    || countOccurrences(afterCompact, expectedCompactSnippet) > countOccurrences(beforeCompact, expectedCompactSnippet)
  );
}

/** Match only the active /new menu. /fork has the same options with a different title. */
export function newWorktreeChoice(view: tmux.TmuxPaneView): "current" | "create" | null {
  const rows = stripVTControlCharacters(view.screen).split(/\r?\n/).slice(0, view.height)
    .map(row => row.trim().replace(/\s+/g, " ")).filter(Boolean);
  let title = rows.length - 1;
  while (title >= 0 && !/^Where should the new\b/i.test(rows[title]!)) title--;
  if (title < 0) return null;

  // Keep the numbered rows distinct even if the title, labels or hints wrap.
  const parts = rows.slice(title).join("\n").split(/\n(?=(?:[›❯>]\s*)?\d+\.\s)/);
  if (parts.length !== 3 || !/^Where should the new\s+conversation\s+run\??$/i.test(parts[0]!)) return null;
  const first = /^([›❯>]?)\s*1\.\s+Use\s+current\s+Git\s+worktree\b/i.exec(parts[1]!);
  const second = /^([›❯>]?)\s*2\.\s+Create\s+new\s+Git\s+worktree\b/i.exec(parts[2]!);
  if (!first || !second) return null;

  // A later input line, message or prompt makes the menu historical.
  const tail = parts[2]!.slice(second[0].length).split("\n");
  const footer = tail.findIndex(row => /^(?:press enter\b|↑|↓|enter\b|esc\b|↵)/i.test(row));
  const hint = (footer < 0 ? tail : tail.slice(0, footer)).join(" ").trim().replace(/(?:…|\.{3})$/, "");
  if (!"create a separate checkout of this repository in another directory".startsWith(hint.toLowerCase())) return null;
  if (footer >= 0 && tail.slice(footer + 1).some(row => !/^(?:or |to |go back|cancel|enter\b|esc\b|↵)/i.test(row))) return null;
  const currentSelected = !!first[1];
  const createSelected = !!second[1];
  if (currentSelected === createSelected) return null;
  return currentSelected ? "current" : "create";
}

export async function writePastedTextThenEnter(terminal: BunTerminal, text: string, shouldContinue = () => true): Promise<boolean> {
  // Codex handles bracketed paste asynchronously. Sending the paste terminator
  // and Enter in one PTY write, or inside its paste-burst suppression window,
  // can make the Enter part of the paste event, so the prompt remains visible
  // until the user presses Enter again.
  // A trailing skill token also opens Codex's own skill popup; the first Enter
  // would select that popup item instead of submitting the prompt. A trailing
  // space dismisses the token popup and is trimmed by Codex on submission.
  const pastedText = /(?:^|\s)\$[^\s$]+$/u.test(text) ? text + " " : text;
  if (!shouldContinue()) return false;
  terminal.write("\u001b[200~" + pastedText + "\u001b[201~");
  await new Promise<void>((resolve) => setTimeout(resolve, TERMINAL_PASTE_SETTLE_MS));
  if (!shouldContinue()) return false;
  terminal.write("\r");
  return true;
}

export function validateTerminalInput(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return Buffer.byteLength(value, "utf8") <= MAX_TERMINAL_INPUT_BYTES ? value : null;
}

function publicComposerTransfer(transfer: StoredComposerTransfer): Record<string, unknown> {
  return {
    transferId: transfer.transfer_id,
    targetId: transfer.target_id,
    text: transfer.text,
    status: transfer.status,
    error: transfer.error,
    expiresAt: transfer.expires_at,
    items: transfer.items.map((item) => ({
      itemId: item.item_id,
      fileName: item.file_name,
      contentType: item.content_type,
      sizeBytes: item.size_bytes,
      receivedBytes: item.received_bytes,
      status: item.status,
      error: item.error,
    })),
  };
}

function publicComposerTransferItem(item: { item_id: string; file_name: string; content_type: string; size_bytes: number; received_bytes: number; status: string; error: string | null }): Record<string, unknown> {
  return {
    itemId: item.item_id,
    fileName: item.file_name,
    contentType: item.content_type,
    sizeBytes: item.size_bytes,
    receivedBytes: item.received_bytes,
    offset: item.received_bytes,
    status: item.status,
    error: item.error,
  };
}

function countOccurrences(value: string, snippet: string): number {
  if (!snippet) return 0;
  return value.split(snippet).length - 1;
}

export async function submissionFingerprint(text: string, attachmentDirectories = [ATTACHMENT_DIRECTORY, LEGACY_ATTACHMENT_DIRECTORY]): Promise<string> {
  const hash = createHash("sha256");
  let offset = 0;
  for (const match of text.matchAll(SUBMISSION_ATTACHMENT_TAG)) {
    const tag = match[0];
    const path = match[1]!;
    const index = match.index;
    hash.update(text.slice(offset, index));
    const fileName = basename(path);
    const allowedDirectory = attachmentDirectories
      .find((directory) => path === join(directory, fileName));
    let contentDigest: string | null = null;
    if (allowedDirectory && /^[\da-f-]{36}\.[a-z0-9]{1,12}$/i.test(fileName)) {
      const fileInfo = await lstat(path).catch(() => null);
      if (fileInfo?.isFile() && !fileInfo.isSymbolicLink()) {
        const digest = createHash("sha256");
        for await (const chunk of createReadStream(path)) digest.update(chunk);
        contentDigest = digest.digest("hex");
      }
    }
    hash.update(contentDigest ? tag.replace(path, `sha256:${contentDigest}`) : tag);
    offset = index + tag.length;
  }
  hash.update(text.slice(offset));
  return hash.digest("hex");
}

function normalizePaneText(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function clampDimension(value: unknown, minimum: number, maximum: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLength = request.headers["content-length"];
  if (contentLength && Number(contentLength) > 64 * 1024) throw new Error("request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 64 * 1024) throw new Error("request body too large");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const normalized = raw?.split(",", 1)[0]?.trim();
  return normalized || undefined;
}

function validateNativeSshBindingHeaders(request: IncomingMessage): void {
  const host = firstHeaderValue(request.headers["x-bridge-ssh-host"]);
  const port = firstHeaderValue(request.headers["x-bridge-ssh-port"]);
  const username = firstHeaderValue(request.headers["x-bridge-ssh-username"]);
  if (!host || host.length > 253 || /[\s\u0000-\u001f\u007f\/?#@]/.test(host)) {
    throw new DashboardBodyError("SSH 主机上下文无效。", 400);
  }
  if (!port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    throw new DashboardBodyError("SSH 端口上下文无效。", 400);
  }
  if (!username || username.length > 255 || /[\s\u0000-\u001f\u007f]/.test(username)) {
    throw new DashboardBodyError("SSH 用户名上下文无效。", 400);
  }
}

function escapeComposerAttribute(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function normalizeComposerAttachmentName(value: unknown, fallback: string): string {
  const candidate = typeof value === "string" ? value : fallback;
  const normalized = candidate.replaceAll("\\", "/").split("/").pop()?.replace(/[\u0000-\u001f\u007f]/g, "").trim() ?? "";
  return normalized.slice(0, 180) || "attachment";
}

function normalizeComposerContentType(value: unknown): string {
  const raw = typeof value === "string" ? value.split(";", 1)[0]!.trim().toLowerCase() : "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(raw)
    ? raw : "application/octet-stream";
}

/** Composer appends attachment instructions and local paths. Keep both out of the overview. */
function submissionPreview(content: string): string {
  const text = content.split(/(?:请打开并查看我附上的图片|请读取我附上的文件)，再结合上面的文字处理：|<(?:image|file) name=/, 1)[0]!
    .replace(/\s+/g, " ").trim();
  if (!text) return content.trim() ? "提交了附件" : "暂无文字";
  const chars = Array.from(text);
  return chars.length > 140 ? chars.slice(0, 140).join("") + "…" : text;
}

function buildComposerPrompt(
  text: string,
  attachments: Array<{ name: string; contentType: string; path: string; isImage: boolean }>,
): string {
  const images = attachments.filter((attachment) => attachment.isImage)
    .map((attachment, index) => `<image name=[Image #${index + 1}] path="${escapeComposerAttribute(attachment.path)}">`);
  const files = attachments.filter((attachment) => !attachment.isImage)
    .map((attachment) => `<file name="${escapeComposerAttribute(attachment.name)}" path="${escapeComposerAttribute(attachment.path)}">`);
  const imageNote = images.length > 0 ? `请打开并查看我附上的图片，再结合上面的文字处理：\n${images.join("\n")}` : "";
  const fileNote = files.length > 0 ? `请读取我附上的文件，再结合上面的文字处理：\n${files.join("\n")}` : "";
  return [text.trim(), imageNote, fileNote].filter(Boolean).join("\n\n");
}

async function readBinaryBody(request: IncomingMessage, maxBytes: number, tooLargeMessage: string): Promise<Buffer> {
  const contentLength = request.headers["content-length"];
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new DashboardBodyError(tooLargeMessage, 413);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new DashboardBodyError(tooLargeMessage, 413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

function attachmentStorageName(fileName: string, contentType: string): string {
  const requestedExtension = extname(basename(fileName)).toLowerCase();
  const normalizedType = contentType.split(";", 1)[0]!.trim().toLowerCase();
  const extension = imageExtensionForContentType(normalizedType)
    ?? (/^\.[a-z0-9]{1,12}$/.test(requestedExtension) ? requestedExtension : ".bin");
  return randomUUID() + extension;
}

function sendDashboardError(response: ServerResponse, error: unknown): void {
  const status = error instanceof tmux.TmuxQueryTimeoutError || error instanceof TmuxResurrectUnavailableError ? 503 : error instanceof CodexProcessError ? error.statusCode : error instanceof DownloadUploadError ? error.statusCode : error instanceof ComposerTransferError ? error.statusCode : error instanceof DashboardBodyError
    ? error.statusCode
    : error instanceof GitWorkspaceError
      ? error.statusCode
      : error instanceof tmux.ValidationError ? 400 : error instanceof tmux.SessionNotFoundError ? 404 : 500;
  sendJson(response, status, { error: error instanceof Error ? error.message : "Unexpected server error." });
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(value));
}

function sendEmpty(response: ServerResponse, status: number): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.statusCode = status;
  response.end();
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const reason = status === 409 ? "Conflict" : status === 403 ? "Forbidden" : "Not Found";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
}

interface SessionFileContext {
  session: tmux.TmuxSession;
  rootPath: string;
  absolutePath: string;
  path: string;
}

function normalizeSessionRelativePath(value: string): string {
  const normalized = value.replaceAll(String.fromCharCode(92), "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.includes(String.fromCharCode(0))) {
    throw new DashboardBodyError("Use a path inside the session directory.", 400);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) {
    throw new DashboardBodyError("Parent directory traversal is not allowed.", 400);
  }
  return parts.filter((part) => part && part !== ".").join(sep);
}

function sanitizeSessionFileName(value: string): string {
  const fileName = basename(value.replaceAll(String.fromCharCode(92), "/"));
  if (
    !fileName
    || fileName === "."
    || fileName === ".."
    || fileName.includes(String.fromCharCode(0))
    || [...fileName].some((character) => character.charCodeAt(0) === 10 || character.charCodeAt(0) === 13)
    || Buffer.byteLength(fileName, "utf8") > 255
  ) {
    throw new DashboardBodyError("The uploaded file name is invalid.", 400);
  }
  return fileName;
}

function controlSequenceForHistory(value: string): string {
  return [...value].map((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : character;
  }).join("");
}

function imageContentType(fileName: string): string {
  const extension = extname(fileName).toLowerCase();
  const contentTypes: Record<string, string> = {
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
  };
  return contentTypes[extension] ?? "application/octet-stream";
}

function imageExtensionForContentType(contentType: string): string | null {
  const extensions: Readonly<Record<string, string>> = {
    "image/avif": ".avif",
    "image/bmp": ".bmp",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
  };
  return extensions[contentType] ?? null;
}

function sendSessionFileError(response: ServerResponse, error: unknown): void {
  if (error instanceof DashboardBodyError || error instanceof FilePreviewError) {
    sendJson(response, error.statusCode, { error: error.message });
    return;
  }
  if (error instanceof tmux.SessionNotFoundError) {
    sendJson(response, 404, { error: "tmux session not found." });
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
  if (code === "EEXIST") {
    sendJson(response, 409, { error: "A file with that name already exists." });
    return;
  }
  sendJson(response, 500, { error: "Could not access session files." });
}
