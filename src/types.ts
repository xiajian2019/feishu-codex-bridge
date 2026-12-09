export const TASK_STATES = [
  "DISCOVERED",
  "BLOCKED_CONFIG",
  "QUEUED",
  "RUNNING",
  "WAITING_REVIEW",
  "ACCEPTED",
  "FAILED",
  "CANCELED",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TASK_ORIGINS = ["feishu", "web"] as const;
export type TaskOrigin = (typeof TASK_ORIGINS)[number];

export type ExecutionBackend = "codex-sdk";
export type StoredExecutionBackend = ExecutionBackend | "tmux-session";

export const SANDBOX_MODES = ["read-only", "workspace-write"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export const EXECUTION_MODES = [
  "aamp-relay",
  "legacy-polling",
  "feishu-sqlite-codex",
  // Kept as a compatibility alias for the earlier design proposal. It uses
  // the native Codex SDK implementation and does not start ACP/ACPX.
  "feishu-sqlite-acp",
] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const DIRECT_TASK_STATUSES = [
  "QUEUED",
  "RUNNING",
  "CANCEL_REQUESTED",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
] as const;
export type DirectTaskStatus = (typeof DIRECT_TASK_STATUSES)[number];

export const DIRECT_CARD_STATES = [
  "PENDING",
  "STREAMING",
  "COMPLETED",
  "DELIVERY_FAILED",
] as const;
export type DirectCardState = (typeof DIRECT_CARD_STATES)[number];

export const DIRECT_ATTACHMENT_TYPES = ["image", "file", "audio", "video", "sticker"] as const;
export type DirectAttachmentType = (typeof DIRECT_ATTACHMENT_TYPES)[number];

export const AAMP_TASK_STATUSES = [
  "pending",
  "running",
  "done",
  "failed",
  "cancelled",
] as const;
export type AampTaskStatus = (typeof AAMP_TASK_STATUSES)[number];

export interface ProjectConfig {
  optionGuid: string;
  repo: string;
}

export const PROJECT_STATUSES = ["available", "disabled"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export interface StoredProject {
  name: string;
  path: string;
  status: ProjectStatus;
  created_at: string;
  updated_at: string;
}

export interface StoredIosTestflightApp {
  id: string;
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
  created_at: string;
  updated_at: string;
}

export interface StoredMobileIosConfig {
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
  internal_only: boolean;
}

export interface StoredMobileAndroidConfig {
  package_name: string;
  apk_path: string;
  snapshot_directory: string;
  source_path?: string;
  build_script?: string;
}

/** One product can expose either native platform or both platform actions. */
export interface StoredMobileApp {
  id: string;
  name: string;
  enabled: boolean;
  ios: StoredMobileIosConfig | null;
  android: StoredMobileAndroidConfig | null;
  created_at: string;
  updated_at: string;
}

export interface StoredMobileAppInput {
  name: string;
  enabled: boolean;
  ios: StoredMobileIosConfig | null;
  android: StoredMobileAndroidConfig | null;
}

export const SHORTCUT_KINDS = ["terminal", "insert", "send", "sequence"] as const;
export type ShortcutKind = (typeof SHORTCUT_KINDS)[number];
export const SHORTCUT_SURFACES = ["palette", "composer"] as const;
export type ShortcutSurface = (typeof SHORTCUT_SURFACES)[number];
export const SHORTCUT_DISPLAY_MODES = ["closed", "expanded", "both"] as const;
export type ShortcutDisplayMode = (typeof SHORTCUT_DISPLAY_MODES)[number];
export const SHORTCUT_GROUP_LAYOUTS = ["grid", "keyboard"] as const;
export type ShortcutGroupLayout = (typeof SHORTCUT_GROUP_LAYOUTS)[number];

export interface StoredShortcutGroup {
  id: string;
  title: string;
  icon: string;
  description: string;
  surface: ShortcutSurface;
  layout: ShortcutGroupLayout;
  sort_order: number;
  enabled: boolean;
  built_in: boolean;
  created_at: string;
  updated_at: string;
}

export interface StoredShortcut {
  id: string;
  group_id: string;
  title: string;
  detail: string;
  kind: ShortcutKind;
  value: string;
  enabled: boolean;
  built_in: boolean;
  dangerous: boolean;
  action_key: string | null;
  display_mode: ShortcutDisplayMode;
  sort_order: number;
  operation_count: number;
  created_at: string;
  updated_at: string;
}

export interface StoredWebTaskAttachment {
  attachment_id: string;
  task_guid: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  local_path: string;
  created_at: string;
}

export interface ModeConfig {
  optionGuid: string;
  sandboxMode: SandboxMode;
}

export interface BridgeConfig {
  pollIntervalSeconds: number;
  maxConcurrency: 1;
  runTimeoutSeconds: number;
  execution: {
    mode: ExecutionMode;
  };
  aamp: {
    /** Let the official AAMP runtime own Feishu Task/IM/card processing. */
    enabled: boolean;
    /** Stop the package-managed background service when this bridge exits. */
    stopOnShutdown: boolean;
    /** Optional per-task Git worktree isolation for local ACP agents. */
    worktree?: {
      enabled: boolean;
      projectMapPath?: string;
      globalAgentsPath: string;
      taskDir: string;
      worktreeRoot: string;
      baseRef: string;
      branchPrefix: string;
    };
  };
  relay: {
    /** Route AAMP traffic to the internal Relay instead of the public default. */
    enabled: boolean;
    /** AAMP service base URL consumed by the official SDK/ACP bridge. */
    aampHost?: string;
    /** Optional HTTP endpoint used only by the startup compensation scan. */
    statusUrl?: string;
    /** Optional bearer token for the internal status endpoint. */
    authToken?: string;
  };
  direct: {
    projectKey?: string;
    mode?: string;
    retry: {
      /** Total Codex attempts, including the initial attempt. */
      maxAttempts: number;
      /** Initial delay before retrying a transient Codex/runtime error. */
      initialDelaySeconds: number;
      /** Upper bound for exponential retry delay. */
      maxDelaySeconds: number;
    };
    feishu: {
      /** Optional; defaults to the selected AAMP Codex binding in direct mode. */
      appId?: string;
      /** Optional; defaults to the selected AAMP Codex binding in direct mode. */
      appSecret?: string;
      appIdEnv: string;
      appSecretEnv: string;
      domain?: string;
      groupAllowlist: string[];
      dmMode: "open" | "allowlist" | "disabled";
      dmAllowlist: string[];
      allowedSenderOpenIds: string[];
      requireMention: boolean;
      replyInThread: boolean;
    };
    permissions: DirectPermissions;
  };
  localNotifications: {
    /** Emit macOS Notification Center alerts for Codex App/CLI thread completion. */
    enabled: boolean;
    /** Use the official Codex notify hook instead of thread polling. */
    mode: "poll" | "hook";
    /** Poll interval for the local notification watcher. */
    intervalSeconds: number;
  };
  web: {
    enabled: boolean;
    host: "127.0.0.1";
    port: number;
  };
  lark: {
    /** Passed verbatim to every lark-cli invocation; never silently falls back. */
    profile: string;
    /** Optional lark-cli config directory, useful for AAMP's isolated profile store. */
    configDir?: string;
    /** Optional absolute path to the lark-cli executable. */
    cliPath?: string;
    tasklistGuid: string;
    projectFieldGuid: string;
    modeFieldGuid: string;
    allowedCreatorOpenIds?: string[];
  };
  codex: {
    cliPath: string;
    /** Opt-in MCP access for Bridge-owned Codex runs; never changes a Codex home. */
    openViking?: {
      taskDesk: boolean;
      direct: boolean;
      mcpUrl: string;
      bearerTokenEnvVar?: string;
    };
    env: {
      HTTP_PROXY?: string;
      HTTPS_PROXY?: string;
    };
  };
  projects: Record<string, ProjectConfig>;
  modes: Record<string, ModeConfig>;
}

export interface TaskInput {
  projectKey: string;
  mode: string;
  summary: string;
  description: string;
}

export interface WebTaskSubmission {
  /** Optional for compatibility with older API clients. */
  idempotencyKey?: string;
  summary?: string;
  description: string;
  projectKey: string;
  mode?: string;
  attachmentIds?: string[];
  createWorktree?: boolean;
}

export const TASK_WORKSPACE_STATUSES = ["provisioning", "ready", "failed", "retained", "removed"] as const;
export type TaskWorkspaceStatus = (typeof TASK_WORKSPACE_STATUSES)[number];

export interface StoredTaskWorkspace {
  workspace_id: string;
  task_guid: string;
  project_key: string;
  project_root: string;
  project_git_root: string;
  git_common_directory: string;
  working_directory: string;
  worktree_path: string;
  branch: string;
  base_ref: string;
  base_sha: string;
  source_tmux_session_id: string | null;
  status: TaskWorkspaceStatus;
  followups_closed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
}

export type TmuxSessionActionType = "task_submit" | "terminal_command" | "shortcut" | "control_sequence";
export type TmuxSessionActionStatus = "sending" | "sent" | "confirmed" | "unconfirmed" | "failed";

export interface StoredTmuxSession {
  record_id: string;
  tmux_session_id: string;
  session_name: string;
  project_key: string | null;
  codex_home_id: string | null;
  working_directory: string;
  working_directory_override: string | null;
  tmux_created_at: number;
  first_seen_at: string;
  last_seen_at: string;
  open_count: number;
  last_opened_at: string | null;
  suspended_at: string | null;
  ended_at: string | null;
  created_by_device_id: string | null;
  workspace_id: string | null;
}

export interface StoredTmuxSessionAction {
  action_id: string;
  session_record_id: string;
  tmux_session_id: string;
  session_name: string;
  project_key: string | null;
  working_directory: string;
  session_ended_at: string | null;
  device_id: string | null;
  device_name: string | null;
  action_type: TmuxSessionActionType;
  request_id: string | null;
  content: string;
  status: TmuxSessionActionStatus;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface TmuxSessionActionQuery {
  search?: string;
  tmuxSessionId?: string;
  limit?: number;
  offset?: number;
}

export class WebTaskSubmissionConflictError extends Error {
  constructor() {
    super("相同幂等键已用于不同的任务内容，请刷新表单后重试。");
    this.name = "WebTaskSubmissionConflictError";
  }
}

export interface LarkCustomField {
  guid?: string;
  name?: string;
  type?: string;
  single_select_value?: string;
  multi_select_value?: unknown[];
  text_value?: string;
  [key: string]: unknown;
}

export interface LarkTaskListMembership {
  tasklist_guid?: string;
  section_guid?: string;
  [key: string]: unknown;
}

export interface LarkMember {
  id?: string;
  name?: string;
  [key: string]: unknown;
}

export interface LarkTaskSummary {
  guid: string;
  summary?: string;
  status?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface LarkTask {
  guid: string;
  summary?: string;
  description?: string;
  status?: string;
  completed_at?: string;
  updated_at?: string;
  creator?: LarkMember;
  custom_fields?: LarkCustomField[];
  tasklists?: LarkTaskListMembership[];
  url?: string;
  [key: string]: unknown;
}

export interface RoutedTask {
  taskGuid: string;
  summary: string;
  description: string;
  projectKey: string;
  mode: string;
  repo: string;
  sandboxMode: SandboxMode;
  inputHash: string;
  input: TaskInput;
  completed: boolean;
  origin?: TaskOrigin;
  url?: string;
}

export interface ConfigProblem {
  code:
    | "NOT_IN_TASKLIST"
    | "CREATOR_NOT_ALLOWED"
    | "PROJECT_MISSING"
    | "PROJECT_UNKNOWN"
    | "MODE_MISSING"
    | "MODE_UNKNOWN"
    | "PROJECT_CHANGED"
    | "TASK_INVALID";
  message: string;
}

export interface StoredTask {
  task_guid: string;
  origin: TaskOrigin;
  project_key: string;
  mode: string;
  repo: string;
  state: TaskState;
  input_text: string;
  input_hash: string;
  thread_id: string | null;
  active_run_id: string | null;
  completed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  worker_pid: number | null;
  service_instance_id: string | null;
  progress_event: string | null;
  progress_text: string | null;
  progress_updated_at: string | null;
}

export interface StoredAampTask {
  aamp_task_id: string;
  chat_id: string;
  user_text: string | null;
  image_local_paths: string[];
  card_id: string | null;
  card_message_id: string | null;
  status: AampTaskStatus;
  created_at: string;
  updated_at: string;
  error_msg: string | null;
  last_delta_text: string;
  approval_state: string | null;
  session_snapshot: string | null;
  relay_status_json: string | null;
  last_event_type: string | null;
  last_event_json: string | null;
}

export interface DirectMessageInput {
  sourceEventId: string;
  eventType: string;
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  senderName?: string;
  text: string;
  sessionKey: string;
  /** Feishu message relationship metadata used to attach replies to a task. */
  replyToMessageId?: string;
  rootMessageId?: string;
  threadId?: string;
  attachments?: DirectAttachmentInput[];
  payload?: unknown;
}

export interface DirectAttachmentInput {
  type: DirectAttachmentType;
  fileKey: string;
  fileName?: string;
  durationMs?: number;
  coverImageKey?: string;
}

export interface DirectPermissionRule {
  chatId?: string;
  senderOpenId?: string;
  chatType?: "p2p" | "group";
  allow?: boolean;
  allowAttachments?: boolean;
  allowCancel?: boolean;
}

export interface DirectPermissions {
  defaultAllow: boolean;
  allowAttachments: boolean;
  allowCancel: boolean;
  rules: DirectPermissionRule[];
}

export interface StoredInboundEvent {
  source_event_id: string;
  event_type: string;
  message_id: string;
  chat_id: string;
  sender_id: string;
  payload_json: string;
  received_at: string;
  processed_at: string | null;
}

export interface StoredBridgeTask {
  bridge_task_id: string;
  source_event_id: string;
  message_id: string;
  chat_id: string;
  chat_type: "p2p" | "group";
  sender_id: string;
  sender_name: string | null;
  text: string;
  session_key: string;
  status: DirectTaskStatus;
  thread_id: string | null;
  attempt: number;
  next_attempt_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  last_progress_event: string | null;
  last_progress_text: string | null;
  last_progress_at: string | null;
  card_message_id: string | null;
  card_state: DirectCardState;
  card_content: string | null;
  card_updated_at: string | null;
  cancel_requested_at: string | null;
  cancel_reason: string | null;
  recovery_count: number;
  last_recovered_at: string | null;
  initial_final_response: string | null;
  final_response: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export const DIRECT_FOLLOWUP_STATUSES = [
  "QUEUED",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
] as const;
export type DirectFollowupStatus = (typeof DIRECT_FOLLOWUP_STATUSES)[number];

export interface StoredBridgeTaskFollowup {
  followup_id: string;
  bridge_task_id: string;
  source_event_id: string;
  message_id: string;
  sender_id: string;
  sender_name: string | null;
  text: string;
  status: DirectFollowupStatus;
  attempt: number;
  final_response: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredBridgeTaskAttachment {
  attachment_id: string;
  bridge_task_id: string;
  followup_id: string | null;
  type: DirectAttachmentType;
  file_key: string;
  file_name: string | null;
  duration_ms: number | null;
  cover_image_key: string | null;
  local_path: string | null;
  status: "PENDING" | "DOWNLOADED" | "FAILED";
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredBridgeTaskEvent {
  id: number;
  bridge_task_id: string;
  event_type: string;
  payload_json: string;
  created_at: string;
}

export interface StoredRun {
  run_id: string;
  task_guid: string;
  input_hash: string;
  input_text: string;
  previous_input_text: string | null;
  prompt_text: string;
  thread_id: string | null;
  execution_backend: StoredExecutionBackend;
  tmux_session_id: string | null;
  state: TaskState;
  final_response: string | null;
  usage_json: string | null;
  started_at: string;
  finished_at: string | null;
  worker_pid: number | null;
  service_instance_id: string | null;
  progress_event: string | null;
  progress_text: string | null;
  progress_updated_at: string | null;
}

export interface StoredRunEvent {
  id: number;
  run_id: string;
  task_guid: string;
  event_type: string;
  item_type: string | null;
  item_id: string | null;
  message: string;
  usage_json: string | null;
  created_at: string;
}

export interface DatabaseChange {
  kind:
    | "task"
    | "run"
    | "run_event"
    | "outbox"
    | "aamp_task"
    | "inbound_event"
    | "bridge_task";
  taskGuid: string;
  aampTaskId?: string;
  runId?: string;
  eventId?: number;
  at: string;
}

export interface OutboxEntry {
  id: number;
  task_guid: string;
  operation: string;
  payload_json: string;
  attempts: number;
  next_attempt_at: string | null;
  completed_at: string | null;
}

export interface WorkerResult {
  status: "succeeded" | "failed" | "canceled";
  threadId?: string;
  finalResponse?: string;
  usage?: unknown;
  error?: string;
  errorKind?: "proxy" | "timeout" | "crash" | "canceled" | "unknown";
}

export interface WorkerProgress {
  eventType: string;
  message: string;
  itemType?: string;
  itemId?: string;
  usage?: unknown;
  at: string;
}

export interface WorkerHandle {
  pid: number | null;
  result: Promise<WorkerResult>;
  terminate(): Promise<void>;
}

export interface WorkerRunner {
  start(runId: string): WorkerHandle;
}

export interface Logger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}
