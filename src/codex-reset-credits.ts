import { randomUUID } from "node:crypto";

import type { CodexAccountResetCredit, CodexResetCreditConsumeOutcome } from "./codex-app-server.js";
import type { CodexHistoryUsageAccount } from "./codex-history.js";
import type { SqliteDatabase } from "./sqlite.js";

const GRACE_MS = 15 * 60_000;
const LEASE_MS = 2 * 60_000;
const RETRY_MS = 30_000;

type ResetQuota = NonNullable<CodexHistoryUsageAccount["quota"]>;
export interface ResetCreditHistory {
  readResetCreditState(homeId: string): Promise<{ accountKey: string; identityVerified: boolean; quota: ResetQuota }>;
  consumeResetCredit(homeId: string, creditId: string, idempotencyKey: string): Promise<{ outcome: CodexResetCreditConsumeOutcome }>;
}
export interface ResetCreditSnapshot {
  capturedAt: number;
  detailsCached?: boolean;
  detailsCapturedAt?: number;
  availableCount?: number | null;
  credits?: CodexAccountResetCredit[] | null;
}
type JobStatus = "scheduled" | "preparing" | "sending" | "retry_wait" | "success" | "nothing_to_reset"
  | "no_credit" | "failed" | "missed" | "cancelled" | "unconfirmed";
export interface ResetCreditJob {
  id: string;
  homeId: string;
  creditId: string;
  creditTitle: string;
  kind: "manual" | "scheduled";
  scheduledAt: number;
  expiresAt: number | null;
  status: JobStatus;
  canCancel: boolean;
  outcome: CodexResetCreditConsumeOutcome | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}
interface StoredJob extends ResetCreditJob {
  accountKey: string | null;
  idempotencyKey: string;
  sent: boolean;
  leaseOwner: string | null;
}

export class ResetCreditError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

/** Bridge-owned snapshots and action receipts; the Codex service remains authoritative. */
export class ResetCreditStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => number = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS codex_reset_credit_snapshots (
        home_id TEXT PRIMARY KEY, captured_at INTEGER NOT NULL, payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codex_reset_credit_jobs (
        id TEXT PRIMARY KEY, home_id TEXT NOT NULL, credit_id TEXT NOT NULL, credit_title TEXT NOT NULL,
        kind TEXT NOT NULL, scheduled_at INTEGER NOT NULL, expires_at INTEGER, account_key TEXT,
        idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, outcome TEXT, error TEXT,
        sent INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
        lease_owner TEXT, lease_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_reset_credit_active_card
        ON codex_reset_credit_jobs(home_id, credit_id)
        WHERE status IN ('scheduled', 'preparing', 'sending', 'retry_wait', 'unconfirmed');
      CREATE INDEX IF NOT EXISTS idx_reset_credit_due
        ON codex_reset_credit_jobs(kind, status, next_attempt_at);
    `);
  }

  saveSnapshot(homeId: string, quota: ResetQuota, capturedAt = this.now()): void {
    if (quota.resetCreditsAvailableCount === undefined && quota.resetCredits === undefined) return;
    const missingDetails = quota.resetCredits == null && (quota.resetCreditsAvailableCount ?? 0) > 0;
    const previous = missingDetails ? this.getSnapshot(homeId) : null;
    const retained = missingDetails && Array.isArray(previous?.credits) ? previous : null;
    const snapshot: ResetCreditSnapshot = {
      capturedAt,
      ...(quota.resetCreditsAvailableCount === undefined ? {} : { availableCount: quota.resetCreditsAvailableCount }),
      ...(retained ? { credits: retained.credits, detailsCached: true, detailsCapturedAt: retained.detailsCapturedAt ?? retained.capturedAt }
        : quota.resetCredits === undefined ? {} : { credits: quota.resetCredits }),
    };
    this.db.prepare(`INSERT INTO codex_reset_credit_snapshots (home_id, captured_at, payload_json) VALUES (?, ?, ?)
      ON CONFLICT(home_id) DO UPDATE SET captured_at=excluded.captured_at, payload_json=excluded.payload_json
      WHERE excluded.captured_at > codex_reset_credit_snapshots.captured_at`)
      .run(homeId, capturedAt, JSON.stringify(snapshot));
  }

  getSnapshot(homeId: string): ResetCreditSnapshot | null {
    const row = this.db.prepare("SELECT payload_json FROM codex_reset_credit_snapshots WHERE home_id=?").get(homeId) as { payload_json: string } | undefined;
    if (!row) return null;
    try {
      const snapshot = JSON.parse(row.payload_json) as ResetCreditSnapshot;
      const used = new Set((this.db.prepare("SELECT DISTINCT credit_id FROM codex_reset_credit_jobs WHERE home_id=? AND status='success'")
        .all(homeId) as Array<{ credit_id: string }>).map((item) => item.credit_id));
      let corrected = 0;
      if (Array.isArray(snapshot.credits)) snapshot.credits = snapshot.credits.map((credit) => {
        if (!used.has(credit.id) || credit.status !== "available") return credit;
        corrected += 1;
        return { ...credit, status: "redeemed" };
      });
      if (typeof snapshot.availableCount === "number") snapshot.availableCount = Math.max(0, snapshot.availableCount - corrected);
      return snapshot;
    } catch { return null; }
  }

  listSchedules(homeId: string): ResetCreditJob[] {
    return (this.db.prepare(`SELECT * FROM codex_reset_credit_jobs WHERE home_id=? AND kind='scheduled'
      ORDER BY CASE WHEN status IN ('scheduled','preparing','sending','retry_wait','unconfirmed') THEN 0 ELSE 1 END,
        created_at DESC LIMIT 30`).all(homeId) as Array<Record<string, unknown>>).map(publicJob);
  }

  findByKey(key: string): StoredJob | null {
    const row = this.db.prepare("SELECT * FROM codex_reset_credit_jobs WHERE idempotency_key=?").get(key) as Record<string, unknown> | undefined;
    return row ? storedJob(row) : null;
  }

  findManualAttempt(homeId: string, creditId: string): StoredJob | null {
    const row = this.db.prepare(`SELECT * FROM codex_reset_credit_jobs WHERE home_id=? AND credit_id=? AND kind='manual'
      AND status IN ('scheduled','preparing','sending','retry_wait','unconfirmed','success')
      ORDER BY created_at DESC LIMIT 1`).get(homeId, creditId) as Record<string, unknown> | undefined;
    return row ? storedJob(row) : null;
  }

  findReconcilableSchedule(homeId: string, creditId: string): StoredJob | null {
    const row = this.db.prepare(`SELECT * FROM codex_reset_credit_jobs WHERE home_id=? AND credit_id=?
      AND kind='scheduled' AND status IN ('unconfirmed','success') AND sent=1 ORDER BY created_at DESC LIMIT 1`).get(homeId, creditId) as Record<string, unknown> | undefined;
    return row ? storedJob(row) : null;
  }

  create(input: { homeId: string; creditId: string; title: string; kind: "manual" | "scheduled";
    scheduledAt: number; expiresAt: number | null; accountKey: string; idempotencyKey: string }): StoredJob {
    const now = this.now();
    const id = randomUUID();
    try {
      this.db.prepare(`INSERT INTO codex_reset_credit_jobs
        (id,home_id,credit_id,credit_title,kind,scheduled_at,expires_at,account_key,idempotency_key,status,next_attempt_at,created_at,updated_at)
        SELECT ?,?,?,?,?,?,?,?,?, 'scheduled',?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM codex_reset_credit_jobs WHERE home_id=? AND credit_id=? AND status='success')`)
        .run(id, input.homeId, input.creditId, input.title, input.kind, input.scheduledAt, input.expiresAt,
          input.accountKey, input.idempotencyKey, input.scheduledAt, now, now, input.homeId, input.creditId);
    } catch {
      throw new ResetCreditError(409, "该重置卡已有进行中的计划或使用请求，请先处理原请求。");
    }
    const job = this.findByKey(input.idempotencyKey);
    if (!job) throw new ResetCreditError(409, "这张重置卡已通过 Bridge 使用。");
    return job;
  }

  cancel(id: string, homeId: string): ResetCreditJob {
    const now = this.now();
    const row = this.db.prepare(`UPDATE codex_reset_credit_jobs SET status='cancelled', updated_at=?, lease_owner=NULL, lease_until=NULL
      WHERE id=? AND home_id=? AND kind='scheduled' AND sent=0 AND status IN ('scheduled','preparing') RETURNING *`)
      .get(now, id, homeId) as Record<string, unknown> | undefined;
    if (!row) throw new ResetCreditError(409, "计划不存在或已开始发送，无法取消。");
    return publicJob(row);
  }

  claim(id: string, owner: string): StoredJob | null {
    const now = this.now();
    try {
      const row = this.db.prepare(`UPDATE codex_reset_credit_jobs SET status='preparing', lease_owner=?, lease_until=?, updated_at=?
        WHERE id=? AND (status IN ('scheduled','retry_wait','unconfirmed') OR (status='failed' AND sent=0)
          OR (kind='manual' AND status IN ('preparing','sending') AND lease_until<=?)) RETURNING *`)
        .get(owner, now + LEASE_MS, now, id, now) as Record<string, unknown> | undefined;
      return row ? storedJob(row) : null;
    } catch { throw new ResetCreditError(409, "该重置卡已有进行中的计划或使用请求。"); }
  }

  claimDue(owner: string): StoredJob | null {
    const now = this.now();
    // A previous sender may have reached Codex. Preserve its key and sent flag.
    const stale = this.db.prepare(`SELECT 1 FROM codex_reset_credit_jobs WHERE kind='scheduled'
      AND status IN ('preparing','sending') AND lease_until<=? LIMIT 1`).get(now);
    if (stale) this.db.prepare(`UPDATE codex_reset_credit_jobs SET status=CASE WHEN sent=1 THEN 'retry_wait' ELSE 'scheduled' END,
      next_attempt_at=?, lease_owner=NULL, lease_until=NULL, updated_at=?
      WHERE kind='scheduled' AND status IN ('preparing','sending') AND lease_until<=?`).run(now, now, now);
    const due = this.db.prepare(`SELECT 1 FROM codex_reset_credit_jobs WHERE kind='scheduled'
      AND status IN ('scheduled','retry_wait') AND next_attempt_at<=? LIMIT 1`).get(now);
    if (!due) return null;
    const row = this.db.prepare(`UPDATE codex_reset_credit_jobs SET status='preparing', lease_owner=?, lease_until=?, updated_at=?
      WHERE id=(SELECT id FROM codex_reset_credit_jobs WHERE kind='scheduled' AND status IN ('scheduled','retry_wait')
        AND next_attempt_at<=? ORDER BY next_attempt_at, created_at LIMIT 1)
      AND status IN ('scheduled','retry_wait') RETURNING *`).get(owner, now + LEASE_MS, now, now) as Record<string, unknown> | undefined;
    return row ? storedJob(row) : null;
  }

  markSending(job: StoredJob, owner: string): boolean {
    const now = this.now();
    const row = this.db.prepare(`UPDATE codex_reset_credit_jobs SET status='sending', sent=1, updated_at=?, lease_until=?
      WHERE id=? AND status='preparing' AND lease_owner=? RETURNING id`).get(now, now + LEASE_MS, job.id, owner);
    return Boolean(row);
  }

  finish(job: StoredJob, owner: string, status: JobStatus, outcome: CodexResetCreditConsumeOutcome | null, error: string | null): void {
    const now = this.now();
    this.db.prepare(`UPDATE codex_reset_credit_jobs SET status=?, outcome=?, error=?, updated_at=?,
      next_attempt_at=?, lease_owner=NULL, lease_until=NULL WHERE id=? AND lease_owner=? AND status IN ('preparing','sending')`)
      .run(status, outcome, error, now, now + RETRY_MS, job.id, owner);
  }
}

function storedJob(row: Record<string, unknown>): StoredJob {
  return { ...publicJob(row), accountKey: typeof row.account_key === "string" ? row.account_key : null,
    idempotencyKey: String(row.idempotency_key), sent: Number(row.sent) === 1,
    leaseOwner: typeof row.lease_owner === "string" ? row.lease_owner : null };
}
function publicJob(row: Record<string, unknown>): ResetCreditJob {
  return { id: String(row.id), homeId: String(row.home_id), creditId: String(row.credit_id), creditTitle: String(row.credit_title),
    kind: row.kind as ResetCreditJob["kind"], scheduledAt: Number(row.scheduled_at), expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    status: row.status as JobStatus, canCancel: row.kind === "scheduled" && Number(row.sent) === 0 && (row.status === "scheduled" || row.status === "preparing"),
    outcome: row.outcome == null ? null : row.outcome as CodexResetCreditConsumeOutcome,
    error: row.error == null ? null : String(row.error), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}

export class ResetCreditService {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopping = true;
  private active?: Promise<void>;
  constructor(private readonly store: ResetCreditStore, private readonly history?: ResetCreditHistory,
    private readonly now: () => number = Date.now) {}

  get isIdleForDevelopmentRotation(): boolean { return !this.running && !this.active; }

  start(): void {
    if (!this.stopping || !this.history) return;
    this.stopping = false;
    const launch = (): void => {
      if (this.running || this.stopping) return;
      const active = this.tick();
      this.active = active;
      void active.catch((error) => console.error("Reset credit scheduler failed", error)).finally(() => {
        if (this.active === active) this.active = undefined;
      });
    };
    this.timer = setInterval(launch, 5_000);
    this.timer.unref?.();
    launch();
  }
  async stop(): Promise<void> { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.active?.catch(() => undefined); }

  decorate(account: CodexHistoryUsageAccount): CodexHistoryUsageAccount & {
    resetCreditsUpdatedAt?: string; resetCreditsCached?: boolean; resetCreditSchedules: ResetCreditJob[];
  } {
    const quota = account.quota;
    const fresh = Boolean(quota && (quota.resetCreditsAvailableCount !== undefined || quota.resetCredits !== undefined));
    if (fresh && quota) this.store.saveSnapshot(account.homeId, quota, Date.parse(account.checkedAt) || this.now());
    const snapshot = this.store.getSnapshot(account.homeId);
    const schedules = this.store.listSchedules(account.homeId);
    if (!snapshot) return { ...account, resetCreditSchedules: schedules };
    return { ...account,
      quota: { ...(quota ?? { buckets: [] }),
        ...(snapshot.availableCount === undefined ? {} : { resetCreditsAvailableCount: snapshot.availableCount }),
        ...(snapshot.credits === undefined ? {} : { resetCredits: snapshot.credits }) },
      ...(!quota && account.errors?.quota ? { stale: { ...account.stale, quota: true } } : {}),
      resetCreditsUpdatedAt: new Date(snapshot.detailsCached ? snapshot.detailsCapturedAt ?? snapshot.capturedAt : snapshot.capturedAt).toISOString(),
      resetCreditsCached: !fresh || snapshot.detailsCached === true,
      resetCreditSchedules: schedules };
  }

  async schedule(homeId: string, creditId: string, scheduledAt: number, authorized: () => boolean = () => true): Promise<ResetCreditJob> {
    validateIds(homeId, creditId);
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt <= this.now()) throw new ResetCreditError(400, "请选择未来的执行时间。");
    const state = await this.readState(homeId);
    if (!state.identityVerified) throw new ResetCreditError(409, "Codex 未提供可核对的账户身份，暂不能设置定时使用。");
    const credit = availableCredit(state.quota, creditId, this.now());
    if (credit.expiresAt != null && scheduledAt >= credit.expiresAt * 1_000) throw new ResetCreditError(400, "执行时间必须早于重置卡到期时间。");
    if (!authorized()) throw new ResetCreditError(401, "设备授权已失效，请重新连接。");
    const job = this.store.create({ homeId, creditId, title: credit.title || "Codex 用量重置卡", kind: "scheduled",
      scheduledAt, expiresAt: credit.expiresAt == null ? null : credit.expiresAt * 1_000,
      accountKey: state.accountKey, idempotencyKey: randomUUID() });
    const { accountKey: _accountKey, idempotencyKey: _idempotencyKey, sent: _sent, leaseOwner: _leaseOwner, ...schedule } = job;
    return schedule;
  }

  cancel(id: string, homeId: string): ResetCreditJob { return this.store.cancel(id, homeId); }

  async consumeNow(homeId: string, creditId: string, key: string, authorized: () => boolean = () => true): Promise<{ outcome: CodexResetCreditConsumeOutcome }> {
    validateIds(homeId, creditId);
    if (!key.trim() || key.length > 200) throw new ResetCreditError(400, "请求编号无效。");
    let job = this.store.findByKey(key);
    if (job && (job.homeId !== homeId || job.creditId !== creditId || job.kind !== "manual")) throw new ResetCreditError(409, "请求编号已用于其他操作。");
    // A different paired device can explicitly resume the original uncertain
    // manual attempt without inventing a second provider idempotency key.
    job ??= this.store.findManualAttempt(homeId, creditId);
    // An explicit immediate action may reconcile an uncertain scheduled request,
    // but must use the original provider key rather than spend a second time.
    job ??= this.store.findReconcilableSchedule(homeId, creditId);
    if (job?.outcome && job.outcome !== "unknown") return { outcome: job.outcome };
    if (!job) {
      const state = await this.readState(homeId);
      const credit = availableCredit(state.quota, creditId, this.now());
      if (!authorized()) throw new ResetCreditError(401, "设备授权已失效，请重新连接。");
      job = this.store.create({ homeId, creditId, title: credit.title || "Codex 用量重置卡", kind: "manual",
        scheduledAt: this.now(), expiresAt: credit.expiresAt == null ? null : credit.expiresAt * 1_000,
        accountKey: state.accountKey, idempotencyKey: key });
    }
    const owner = randomUUID();
    const claimed = this.store.claim(job.id, owner);
    if (!claimed) throw new ResetCreditError(409, "该请求正在处理，请稍后重试。");
    return this.execute(claimed, owner, authorized, claimed.kind === "scheduled");
  }

  async tick(): Promise<void> {
    if (this.stopping || this.running || !this.history) return;
    this.running = true;
    try {
      const owner = randomUUID();
      const job = this.store.claimDue(owner);
      if (job) await this.execute(job, owner, () => true);
    } finally { this.running = false; }
  }

  private async readState(homeId: string): Promise<{ accountKey: string; identityVerified: boolean; quota: ResetQuota }> {
    if (!this.history) throw new ResetCreditError(501, "Codex 用量未配置。");
    const state = await this.history.readResetCreditState(homeId);
    this.store.saveSnapshot(homeId, state.quota);
    return state;
  }

  private async execute(job: StoredJob, owner: string, authorized: () => boolean, manualRetry = false): Promise<{ outcome: CodexResetCreditConsumeOutcome }> {
    const deadline = Math.min((manualRetry ? this.now() : job.scheduledAt) + GRACE_MS, job.expiresAt ?? Infinity);
    const expire = (): boolean => this.now() >= deadline;
    if (expire()) {
      this.store.finish(job, owner, job.sent ? "unconfirmed" : "missed", null,
        job.sent ? "使用结果未确认，请刷新账户检查。" : "已错过执行时间或卡片已到期。");
      return { outcome: "unknown" };
    }
    try {
      const state = await this.readState(job.homeId);
      if (state.accountKey !== job.accountKey) {
        this.store.finish(job, owner, job.sent ? "unconfirmed" : "failed", null, "Codex 账户已变化，未继续发送。");
        if (job.kind === "manual" && !job.sent) throw new ResetCreditError(409, "Codex 账户已变化，未发送使用请求。");
        return { outcome: "unknown" };
      }
      if (!job.sent) availableCredit(state.quota, job.creditId, this.now());
      if (!authorized()) {
        this.store.finish(job, owner, job.sent ? "unconfirmed" : "failed", null, "设备授权已失效，未继续发送使用请求。");
        throw new ResetCreditError(401, "设备授权已失效，请重新连接。");
      }
      if (expire()) {
        this.store.finish(job, owner, job.sent ? "unconfirmed" : "missed", null, "已超过可执行时间。");
        return { outcome: "unknown" };
      }
      if (!this.store.markSending(job, owner)) return { outcome: "unknown" }; // Cancelled before dispatch.
      let result: { outcome: CodexResetCreditConsumeOutcome };
      try { result = await this.history!.consumeResetCredit(job.homeId, job.creditId, job.idempotencyKey); }
      catch {
        this.store.finish(job, owner, !manualRetry && job.kind === "scheduled" && !expire() ? "retry_wait" : "unconfirmed", null, "使用结果未确认，保留原请求编号。");
        return { outcome: "unknown" };
      }
      const status: JobStatus = result.outcome === "reset" || result.outcome === "alreadyRedeemed" ? "success"
        : result.outcome === "nothingToReset" ? "nothing_to_reset" : result.outcome === "noCredit" ? "no_credit"
          : !manualRetry && job.kind === "scheduled" && !expire() ? "retry_wait" : "unconfirmed";
      this.store.finish(job, owner, status, result.outcome, status === "unconfirmed" || status === "retry_wait" ? "使用结果未确认，保留原请求编号。" : null);
      if (status === "success") await this.readState(job.homeId).catch(() => undefined);
      return result;
    } catch (error) {
      if (error instanceof ResetCreditError && error.status === 401) throw error;
      const message = error instanceof Error ? error.message : "无法读取重置卡状态。";
      const uncertain = job.sent;
      const retry = !manualRetry && job.kind === "scheduled" && !expire() && !(error instanceof ResetCreditError && error.status === 409);
      this.store.finish(job, owner, retry ? (uncertain ? "retry_wait" : "scheduled") : uncertain ? "unconfirmed" : "failed", null, message);
      if (job.kind === "manual" && !uncertain) throw new ResetCreditError(409, message);
      return { outcome: "unknown" };
    }
  }
}

function validateIds(homeId: string, creditId: string): void {
  if (!homeId.trim() || homeId.length > 200 || !creditId.trim() || creditId.length > 500) throw new ResetCreditError(400, "账号或重置卡编号无效。");
}
function availableCredit(quota: ResetQuota, creditId: string, now: number): CodexAccountResetCredit {
  const credit = quota.resetCredits?.find((item) => item.id === creditId);
  if (!credit || credit.status !== "available" || quota.resetCreditsAvailableCount === 0) {
    throw new ResetCreditError(409, "无法确认该卡当前可用，请刷新后重试。");
  }
  if (typeof credit.expiresAt === "number" && credit.expiresAt * 1_000 <= now) throw new ResetCreditError(409, "重置卡已到期。");
  return credit;
}
