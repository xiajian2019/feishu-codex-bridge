import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "./sqlite.js";

export type RequirementState = "draft" | "scheduled" | "sending" | "sent" | "failed" | "unconfirmed";
export type RequirementGate = "none" | "awaiting_start" | "running" | "done";

export interface RequirementTarget {
  sessionId: string;
  sessionCreatedAt: number;
  sessionName: string;
  paneId: string;
  cwd: string;
  codexPid?: number;
  codexStartedAt?: string;
}

export interface RequirementAttachment {
  name: string;
  path: string;
  isImage: boolean;
}

export interface Requirement {
  id: string;
  title: string;
  text: string;
  attachments: RequirementAttachment[];
  state: RequirementState;
  scheduledAt: number | null;
  target: RequirementTarget | null;
  reason: string | null;
  gate: RequirementGate;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
  revision: number;
}

export type RequirementObservation =
  | { state: "idle" | "busy"; reason?: string }
  | { state: "unknown" | "invalid"; reason: string };
export type RequirementSendResult =
  | { state: "sent" }
  | { state: "not_sent" | "invalid" | "unconfirmed"; reason: string };

export interface RequirementTmux {
  bind(sessionId: string, createdAt: number): Promise<RequirementTarget>;
  inspect(target: RequirementTarget): Promise<RequirementObservation>;
  validateAttachments?(attachments: RequirementAttachment[]): Promise<void>;
  send(target: RequirementTarget, text: string, attemptId: string, isCurrent: () => boolean): Promise<RequirementSendResult>;
}

type DeliveryMode = "due" | "now";
type Row = Record<string, unknown>;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS workbench_requirements (
  requirement_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('draft','scheduled','sending','sent','failed','unconfirmed')),
  scheduled_at INTEGER,
  target_key TEXT,
  target_json TEXT,
  reason TEXT,
  gate TEXT NOT NULL DEFAULT 'none' CHECK (gate IN ('none','awaiting_start','running','done')),
  attempt_id TEXT,
  sending_at INTEGER,
  sent_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_workbench_requirements_due ON workbench_requirements(state, scheduled_at, created_at);
CREATE INDEX IF NOT EXISTS idx_workbench_requirements_target ON workbench_requirements(target_key, state, gate);
`;

function textValue(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string") throw new Error(`${label}不能为空。`);
  const result = value.replace(/\r\n?/g, "\n");
  if (!result.trim() || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(result) || Buffer.byteLength(result, "utf8") > maxBytes) {
    throw new Error(`${label}为空、包含控制字符或超过长度限制。`);
  }
  return result;
}

function contentValue(value: unknown, attachments: RequirementAttachment[]): string {
  if (typeof value !== "string") throw new Error("需求内容无效。");
  const text = value.replace(/\r\n?/g, "\n");
  if ((!text.trim() && !attachments.length) || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text) || Buffer.byteLength(text, "utf8") > 32 * 1024) {
    throw new Error("请输入内容或添加附件，并检查内容长度和控制字符。");
  }
  return text;
}

function headingValue(title: unknown, body: string, attachments: RequirementAttachment[]): string {
  return typeof title === "string" && title.trim() ? textValue(title.trim(), "标题", 500)
    : body.trim().split("\n")[0]?.slice(0, 100) || attachments[0]?.name || "附件";
}

export function buildRequirementPrompt(text: string, attachments: RequirementAttachment[]): string {
  const escape = (value: string): string => value.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const images = attachments.filter((item) => item.isImage)
    .map((item, index) => `<image name=[Image #${index + 1}] path="${item.path}">`);
  const files = attachments.filter((item) => !item.isImage)
    .map((item) => `<file name="${escape(item.name)}" path="${item.path}">`);
  return [text.trim(), images.length ? `请打开并查看我附上的图片，再结合上面的文字处理：\n${images.join("\n")}` : "",
    files.length ? `请读取我附上的文件，再结合上面的文字处理：\n${files.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

function targetKey(target: RequirementTarget): string {
  return JSON.stringify([target.sessionId, target.sessionCreatedAt, target.paneId]);
}

// A linked tmux window can appear in multiple Sessions. Serialize both all
// panes in one Session and the same pane linked from another Session.
function overlapsTarget(alias: "b" | "q"): string {
  return `(${alias}.target_key=r.target_key
    OR json_extract(${alias}.target_json, '$.paneId')=json_extract(r.target_json, '$.paneId')
    OR (json_extract(${alias}.target_json, '$.sessionId')=json_extract(r.target_json, '$.sessionId')
      AND json_extract(${alias}.target_json, '$.sessionCreatedAt')=json_extract(r.target_json, '$.sessionCreatedAt')))`;
}

function mapRow(row: Row): Requirement {
  return {
    id: String(row.requirement_id), title: String(row.title), text: String(row.body),
    attachments: JSON.parse(String(row.attachments_json ?? "[]")) as RequirementAttachment[],
    state: row.state as RequirementState, scheduledAt: row.scheduled_at === null ? null : Number(row.scheduled_at),
    target: row.target_json === null ? null : JSON.parse(String(row.target_json)) as RequirementTarget,
    reason: row.reason === null ? null : String(row.reason), gate: row.gate as RequirementGate,
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    sentAt: row.sent_at === null ? null : Number(row.sent_at), revision: Number(row.revision),
  };
}

export class RequirementsStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => number = Date.now) {
    this.db.exec(SCHEMA);
    const columns = this.db.prepare("PRAGMA table_info(workbench_requirements)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "revision")) this.db.exec("ALTER TABLE workbench_requirements ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((column) => column.name === "attachments_json")) this.db.exec("ALTER TABLE workbench_requirements ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'");
    // Successful older sends no longer wait for an inferred Codex lifecycle.
    // Keep unconfirmed sends gated so they cannot be repeated accidentally.
    if (this.db.prepare("SELECT 1 FROM workbench_requirements WHERE state='sent' AND gate!='done' LIMIT 1").get()) {
      this.db.prepare("UPDATE workbench_requirements SET gate='done' WHERE state='sent' AND gate!='done'").run();
    }
  }

  /** Count only unresolved scheduled sends. Do not read prompts or attachment paths. */
  sessionAttention() {
    return this.db.prepare(`SELECT json_extract(target_json, '$.sessionId') AS id,
        json_extract(target_json, '$.sessionCreatedAt') AS createdAt,
        sum(state = 'failed') AS failed, sum(state = 'unconfirmed') AS unconfirmed
      FROM workbench_requirements
      WHERE target_json IS NOT NULL AND (state = 'failed' OR (state = 'unconfirmed' AND gate <> 'done'))
      GROUP BY 1, 2`).all() as unknown as Array<{
      id: string; createdAt: number; failed: number; unconfirmed: number;
    }>;
  }

  list(sessionId?: string, createdAt?: number): Requirement[] {
    const rows = sessionId === undefined
      ? this.db.prepare("SELECT * FROM workbench_requirements ORDER BY created_at DESC, requirement_id DESC").all()
      : this.db.prepare(`SELECT * FROM workbench_requirements WHERE target_json IS NULL OR
          (json_extract(target_json, '$.sessionId')=? AND json_extract(target_json, '$.sessionCreatedAt')=?)
          ORDER BY created_at DESC, requirement_id DESC`).all(sessionId, createdAt ?? null);
    return (rows as Row[]).map(mapRow);
  }

  get(id: string): Requirement | null {
    const row = this.db.prepare("SELECT * FROM workbench_requirements WHERE requirement_id=?").get(id) as Row | undefined;
    return row ? mapRow(row) : null;
  }

  create(title: unknown, text: unknown): Requirement {
    const body = contentValue(text, []);
    const heading = headingValue(title, body, []);
    const id = randomUUID(); const now = this.now();
    this.db.prepare(`INSERT INTO workbench_requirements
      (requirement_id,title,body,state,created_at,updated_at) VALUES (?,?,?,'draft',?,?)`).run(id, heading, body, now, now);
    return this.get(id)!;
  }

  createScheduled(id: string, text: unknown, attachments: RequirementAttachment[], at: number, target: RequirementTarget): Requirement {
    const existing = this.get(id);
    if (existing) {
      if (existing.text !== text || JSON.stringify(existing.attachments) !== JSON.stringify(attachments)
        || existing.scheduledAt !== at || existing.target?.sessionId !== target.sessionId
        || existing.target?.sessionCreatedAt !== target.sessionCreatedAt) throw new Error("提交编号已用于其他需求，请检查需求列表。");
      return existing;
    }
    const now = this.now();
    if (!Number.isSafeInteger(at) || at <= now) throw new Error("请选择未来的执行时间。");
    const body = contentValue(text, attachments);
    if (Buffer.byteLength(buildRequirementPrompt(body, attachments), "utf8") > 32 * 1024) throw new Error("需求内容超过终端提交上限。");
    this.db.prepare(`INSERT INTO workbench_requirements
      (requirement_id,title,body,attachments_json,state,scheduled_at,target_key,target_json,created_at,updated_at)
      VALUES (?,?,?,?,'scheduled',?,?,?,?,?)`).run(id, headingValue(undefined, body, attachments), body,
      JSON.stringify(attachments), at, targetKey(target), JSON.stringify(target), now, now);
    return this.get(id)!;
  }

  edit(id: string, title: unknown, text: unknown, paths?: unknown): Requirement {
    const existing = this.get(id);
    if (!existing) throw new Error("需求不存在。");
    let attachments = existing.attachments;
    if (paths !== undefined) {
      if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")
        || new Set(paths).size !== paths.length || paths.some((path) => !attachments.some((item) => item.path === path))) throw new Error("附件引用无效。");
      attachments = attachments.filter((item) => paths.includes(item.path));
    }
    const body = contentValue(text, attachments);
    if (Buffer.byteLength(buildRequirementPrompt(body, attachments), "utf8") > 32 * 1024) throw new Error("需求内容超过终端提交上限。");
    const heading = headingValue(title, body, attachments);
    const result = this.db.prepare(`UPDATE workbench_requirements SET title=?, body=?, attachments_json=?, updated_at=?, revision=revision+1
      WHERE requirement_id=? AND state IN ('draft','scheduled','failed') AND revision=?`).run(heading, body, JSON.stringify(attachments), this.now(), id, existing.revision);
    if (!result.changes) throw new Error("需求不存在或已经开始提交，不能修改。");
    return this.get(id)!;
  }

  schedule(id: string, at: number, target: RequirementTarget, expectedRevision?: number): Requirement {
    const now = this.now();
    if (!Number.isSafeInteger(at) || at <= now) throw new Error("请选择未来的执行时间。");
    const result = this.db.prepare(`UPDATE workbench_requirements SET state='scheduled', scheduled_at=?, target_key=?,
      target_json=?, reason=NULL, gate='none', attempt_id=NULL, sending_at=NULL, sent_at=NULL, updated_at=?, revision=revision+1
      WHERE requirement_id=? AND state IN ('draft','scheduled','failed') AND (? IS NULL OR revision=?)`)
      .run(at, targetKey(target), JSON.stringify(target), now, id, expectedRevision ?? null, expectedRevision ?? null);
    if (!result.changes) throw new Error("需求不存在或状态已变化，请刷新后重新安排。");
    return this.get(id)!;
  }

  cancel(id: string): Requirement {
    const result = this.db.prepare(`UPDATE workbench_requirements SET state='draft', scheduled_at=NULL,
      reason=NULL, gate='none', updated_at=?, revision=revision+1 WHERE requirement_id=? AND state IN ('scheduled','failed')`).run(this.now(), id);
    if (!result.changes) throw new Error("需求不存在或已经开始提交，不能取消。");
    return this.get(id)!;
  }

  remove(id: string): boolean {
    const result = this.db.prepare(`DELETE FROM workbench_requirements WHERE requirement_id=?
      AND (state IN ('draft','scheduled','failed') OR (state IN ('sent','unconfirmed') AND gate='done'))`).run(id);
    if (!result.changes) throw new Error("需求不存在或提交结果尚需核对，不能删除。");
    return true;
  }

  resolveGate(id: string): Requirement {
    const result = this.db.prepare(`UPDATE workbench_requirements SET gate='done', updated_at=?, revision=revision+1
      WHERE requirement_id=? AND state IN ('sent','unconfirmed') AND gate!='done'`).run(this.now(), id);
    if (!result.changes) throw new Error("需求不存在或不需要解除等待。");
    return this.get(id)!;
  }

  due(): Requirement[] {
    const now = this.now();
    return (this.db.prepare(`SELECT * FROM workbench_requirements r WHERE state='scheduled' AND scheduled_at<=?
      AND NOT EXISTS (SELECT 1 FROM workbench_requirements b WHERE ${overlapsTarget("b")} AND b.requirement_id!=r.requirement_id
        AND (b.state='sending' OR (b.state='unconfirmed' AND b.gate!='done')))
      AND NOT EXISTS (SELECT 1 FROM workbench_requirements q WHERE ${overlapsTarget("q")} AND q.state='scheduled'
        AND q.scheduled_at<=? AND (q.scheduled_at<r.scheduled_at OR (q.scheduled_at=r.scheduled_at AND q.created_at<r.created_at)
          OR (q.scheduled_at=r.scheduled_at AND q.created_at=r.created_at AND q.requirement_id<r.requirement_id)))
      ORDER BY scheduled_at, created_at, requirement_id LIMIT 20`).all(now, now) as Row[]).map(mapRow);
  }

  gates(): Requirement[] {
    return (this.db.prepare(`SELECT * FROM workbench_requirements WHERE state='sent' AND gate IN ('awaiting_start','running')
      ORDER BY sent_at LIMIT 100`).all() as Row[]).map(mapRow);
  }

  setReason(id: string, reason: string | null, revision: number): void {
    this.db.prepare(`UPDATE workbench_requirements SET reason=?, updated_at=? WHERE requirement_id=? AND state='scheduled'
      AND revision=? AND reason IS NOT ?`).run(reason, this.now(), id, revision, reason);
  }

  updateGate(id: string, from: RequirementGate, to: RequirementGate): void {
    this.db.prepare("UPDATE workbench_requirements SET gate=?,updated_at=? WHERE requirement_id=? AND state='sent' AND gate=?")
      .run(to, this.now(), id, from);
  }

  recoverStaleSending(): void {
    const now = this.now();
    // Idle polling must not take SQLite's writer lock when there is no stale sender.
    if (!this.db.prepare("SELECT 1 FROM workbench_requirements WHERE state='sending' AND sending_at<=? LIMIT 1").get(now - 60_000)) return;
    // A stale sender may already have pasted text. Never requeue or release its target automatically.
    this.db.prepare(`UPDATE workbench_requirements SET state='unconfirmed', gate='awaiting_start',
      reason='提交过程中服务中断或超时，请检查 Session 后确认。', updated_at=?
      WHERE state='sending' AND sending_at<=?`).run(now, now - 60_000);
  }

  claim(id: string, expectedRevision?: number, mode: DeliveryMode = "due"): { item: Requirement; attemptId: string } | null {
    const attemptId = randomUUID(); const now = this.now();
    // A manual send skips the clock and scheduled ordering, never the target lock or revision check.
    const result = this.db.prepare(`UPDATE workbench_requirements AS r SET state='sending', attempt_id=?, sending_at=?,
      reason=NULL, updated_at=?, revision=revision+1 WHERE requirement_id=? AND state='scheduled'
      AND (? IS NULL OR revision=?)
      AND NOT EXISTS (SELECT 1 FROM workbench_requirements b WHERE ${overlapsTarget("b")} AND b.requirement_id!=r.requirement_id
        AND (b.state='sending' OR (b.state='unconfirmed' AND b.gate!='done')))
      AND (?='now' OR (scheduled_at<=? AND NOT EXISTS (
        SELECT 1 FROM workbench_requirements q WHERE ${overlapsTarget("q")} AND q.state='scheduled'
          AND (q.scheduled_at<r.scheduled_at OR (q.scheduled_at=r.scheduled_at AND q.created_at<r.created_at)
            OR (q.scheduled_at=r.scheduled_at AND q.created_at=r.created_at AND q.requirement_id<r.requirement_id)))))`)
      .run(attemptId, now, now, id, expectedRevision ?? null, expectedRevision ?? null, mode, now);
    return result.changes ? { item: this.get(id)!, attemptId } : null;
  }

  isSending(id: string, attemptId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM workbench_requirements WHERE requirement_id=? AND state='sending' AND attempt_id=?").get(id, attemptId));
  }

  finish(id: string, attemptId: string, result: RequirementSendResult): void {
    const now = this.now();
    const state: RequirementState = result.state === "sent" ? "sent" : result.state === "not_sent" ? "scheduled"
      : result.state === "invalid" ? "failed" : "unconfirmed";
    const gate: RequirementGate = state === "sent" ? "done" : state === "unconfirmed" ? "awaiting_start" : "none";
    const reason = result.state === "sent" ? null : result.reason.slice(0, 1000);
    this.db.prepare(`UPDATE workbench_requirements SET state=?,gate=?,reason=?,sent_at=?,updated_at=?,revision=revision+1
      WHERE requirement_id=? AND state='sending' AND attempt_id=?`)
      .run(state, gate, reason, state === "sent" ? now : null, now, id, attemptId);
  }
}

export class RequirementsService {
  private ticking = false;
  constructor(private readonly store: RequirementsStore, private readonly tmux?: RequirementTmux) {}

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.store.recoverStaleSending();
      if (!this.tmux) return;
      for (const item of this.store.due()) await this.dispatch(item, "due");
    } finally { this.ticking = false; }
  }

  async runNow(item: Requirement, isAuthorized: () => boolean): Promise<Requirement | null> {
    if (!this.tmux) throw new Error("当前服务没有配置 tmux。");
    if (item.state !== "scheduled" || !isAuthorized()) return null;
    const handled = await this.dispatch(item, "now", isAuthorized);
    return handled ? this.store.get(item.id) : null;
  }

  private async dispatch(item: Requirement, mode: DeliveryMode, isAuthorized: () => boolean = () => true): Promise<boolean> {
    if (!this.tmux || !item.target) return false;
    const observation = await this.tmux.inspect(item.target).catch((): RequirementObservation => ({ state: "unknown", reason: "无法读取目标状态。" }));
    if (!isAuthorized()) return false;
    if (observation.state === "unknown" || observation.state === "busy") {
      const reason = observation.reason ?? "无法读取目标 Session。";
      if (mode === "now" && this.store.get(item.id)?.revision !== item.revision) return false;
      if (item.reason !== reason) this.store.setReason(item.id, reason, item.revision);
      return true;
    }
    const claim = this.store.claim(item.id, item.revision, mode);
    if (!claim || !claim.item.target) return false;
    const guard = () => isAuthorized() && this.store.isSending(item.id, claim.attemptId);
    let result: RequirementSendResult;
    if (observation.state === "invalid") {
      result = { state: "invalid", reason: observation.reason };
    } else {
      try {
        await this.validateAttachments(claim.item.attachments);
      } catch {
        this.store.finish(item.id, claim.attemptId, { state: "invalid", reason: "附件不可用，请检查后重新安排。" });
        return true;
      }
      try {
        result = guard()
          ? await this.tmux.send(claim.item.target, buildRequirementPrompt(claim.item.text, claim.item.attachments), claim.attemptId, guard)
          : { state: "not_sent", reason: "授权或调度状态已变化。" };
      } catch {
        result = { state: "unconfirmed", reason: "提交过程异常，请检查 Session 后确认。" };
      }
    }
    this.store.finish(item.id, claim.attemptId, result);
    return true;
  }

  bind(sessionId: string, createdAt: number): Promise<RequirementTarget> {
    if (!this.tmux) throw new Error("当前服务没有配置 tmux。");
    return this.tmux.bind(sessionId, createdAt);
  }

  async validateAttachments(attachments: RequirementAttachment[]): Promise<void> {
    if (!attachments.length) return;
    if (!this.tmux?.validateAttachments) throw new Error("当前服务不能验证需求附件。");
    await this.tmux.validateAttachments(attachments);
  }
}
