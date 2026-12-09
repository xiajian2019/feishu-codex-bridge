import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./sqlite.js";

export class SharedSpaceError extends Error {
  constructor(public readonly statusCode: number, message: string) { super(message); }
}

export interface SharedSpaceMessage {
  seq: number;
  id: string;
  senderId: string;
  senderName: string;
  recipientId: string | null;
  text: string;
  createdAt: number;
  attachment: { id: string; name: string; mime: string; size: number; sha256: string } | null;
  delivery: { total: number; delivered: number };
  deliveredAt: number | null;
  revision: number;
  editedAt: number | null;
  hidden: boolean;
  visibilityRevision: number;
}

export interface SharedSpaceUpload {
  id: string;
  ownerId: string;
  name: string;
  mime: string;
  size: number;
  status: "uploading" | "complete";
  sha256: string | null;
  messageId: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shared_space_devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_space_uploads (
  upload_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  status TEXT NOT NULL CHECK(status IN ('uploading', 'complete')),
  sha256 TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_space_upload_locks (
  upload_id TEXT PRIMARY KEY,
  owner_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_space_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  recipient_id TEXT,
  text TEXT NOT NULL,
  attachment_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(attachment_id) REFERENCES shared_space_uploads(upload_id)
);
CREATE INDEX IF NOT EXISTS idx_shared_space_messages_sender ON shared_space_messages(sender_id, seq);
CREATE INDEX IF NOT EXISTS idx_shared_space_messages_recipient ON shared_space_messages(recipient_id, seq);
CREATE TABLE IF NOT EXISTS shared_space_message_edits (
  message_id TEXT PRIMARY KEY,
  original_text_sha256 TEXT NOT NULL,
  revision INTEGER NOT NULL,
  edited_at INTEGER NOT NULL,
  FOREIGN KEY(message_id) REFERENCES shared_space_messages(message_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS shared_space_message_visibility (
  message_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  hidden INTEGER NOT NULL CHECK(hidden IN (0, 1)),
  revision INTEGER NOT NULL,
  PRIMARY KEY(message_id, device_id),
  FOREIGN KEY(message_id) REFERENCES shared_space_messages(message_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS shared_space_receipts (
  message_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY(message_id, device_id),
  FOREIGN KEY(message_id) REFERENCES shared_space_messages(message_id) ON DELETE CASCADE
);
`;

const textDigest = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const MESSAGE_SELECT = `SELECT m.*,
  u.file_name, u.mime_type, u.size_bytes, u.sha256,
  (SELECT count(*) FROM shared_space_receipts r WHERE r.message_id = m.message_id) AS receipt_total,
  (SELECT count(*) FROM shared_space_receipts r WHERE r.message_id = m.message_id AND r.delivered_at IS NOT NULL) AS receipt_delivered,
  (SELECT r.delivered_at FROM shared_space_receipts r WHERE r.message_id = m.message_id AND r.device_id = ?) AS viewer_delivered_at,
  coalesce(e.revision, 0) AS edit_revision, e.edited_at,
  coalesce(v.hidden, 0) AS viewer_hidden, coalesce(v.revision, 0) AS visibility_revision
  FROM shared_space_messages m LEFT JOIN shared_space_uploads u ON u.upload_id = m.attachment_id
  LEFT JOIN shared_space_message_edits e ON e.message_id = m.message_id
  LEFT JOIN shared_space_message_visibility v ON v.message_id = m.message_id AND v.device_id = ?`;

export class SharedSpaceStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => number = Date.now) { db.exec(SCHEMA); }

  touchDevice(id: string, name: string): void {
    this.db.prepare(`INSERT INTO shared_space_devices(device_id, name, last_seen_at) VALUES (?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`)
      .run(id, name.slice(0, 120), this.now());
  }

  deviceName(id: string): string | null {
    const row = this.db.prepare("SELECT name FROM shared_space_devices WHERE device_id = ?").get(id) as { name: string } | undefined;
    return row?.name ?? null;
  }

  hasDevice(id: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM shared_space_devices WHERE device_id = ?").get(id));
  }

  listMessages(viewer: string, before: number | null = null, limit = 100): SharedSpaceMessage[] {
    const rows = this.db.prepare(`${MESSAGE_SELECT}
      WHERE (m.sender_id = ? OR m.recipient_id IS NULL OR m.recipient_id = ?)
        AND (? IS NULL OR m.seq < ?)
      ORDER BY m.seq DESC LIMIT ?`).all(viewer, viewer, viewer, viewer, before, before, Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
    return rows.reverse().map(mapMessage);
  }

  getMessage(viewer: string, id: string): SharedSpaceMessage | null {
    const row = this.db.prepare(`${MESSAGE_SELECT}
      WHERE m.message_id = ? AND (m.sender_id = ? OR m.recipient_id IS NULL OR m.recipient_id = ?)`)
      .get(viewer, viewer, id, viewer, viewer) as Record<string, unknown> | undefined;
    return row ? mapMessage(row) : null;
  }

  createMessage(input: { id: string; senderId: string; senderName: string; recipientId: string | null; text: string; attachmentId: string | null }, recipients: string[]): SharedSpaceMessage {
    const previous = this.getMessage(input.senderId, input.id);
    if (previous) {
      const edit = this.db.prepare("SELECT original_text_sha256 FROM shared_space_message_edits WHERE message_id = ?").get(input.id) as { original_text_sha256: string } | undefined;
      if (previous.senderId !== input.senderId || previous.recipientId !== input.recipientId
        || (edit ? edit.original_text_sha256 !== textDigest(input.text) : previous.text !== input.text) || (previous.attachment?.id ?? null) !== input.attachmentId) {
        throw new SharedSpaceError(409, "消息编号已用于其他内容。") ;
      }
      return previous;
    }
    const occupied = this.db.prepare("SELECT 1 FROM shared_space_messages WHERE message_id = ?").get(input.id);
    if (occupied) throw new SharedSpaceError(409, "消息编号已被占用。");
    if (input.attachmentId) {
      const upload = this.getUpload(input.attachmentId, input.senderId);
      if (!upload || upload.status !== "complete" || upload.messageId) throw new SharedSpaceError(409, "附件未上传完成或已被使用。");
    }
    this.db.exec("SAVEPOINT shared_space_create");
    try {
      this.db.prepare(`INSERT INTO shared_space_messages(message_id, sender_id, sender_name, recipient_id, text, attachment_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(input.id, input.senderId, input.senderName.slice(0, 120), input.recipientId, input.text, input.attachmentId, this.now());
      const insertReceipt = this.db.prepare("INSERT OR IGNORE INTO shared_space_receipts(message_id, device_id) VALUES (?, ?)");
      for (const device of new Set(recipients)) if (device !== input.senderId) insertReceipt.run(input.id, device);
      if (input.attachmentId) this.db.prepare("UPDATE shared_space_uploads SET message_id = ? WHERE upload_id = ?").run(input.id, input.attachmentId);
      this.db.exec("RELEASE SAVEPOINT shared_space_create");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT shared_space_create");
      this.db.exec("RELEASE SAVEPOINT shared_space_create");
      throw error;
    }
    return this.getMessage(input.senderId, input.id)!;
  }

  editMessage(viewer: string, id: string, text: string, expectedRevision: number): SharedSpaceMessage | null {
    const message = this.getMessage(viewer, id);
    if (!message) return null;
    if (!message.text || !text.trim()) throw new SharedSpaceError(400, "只能编辑非空文字消息。");
    if (message.revision !== expectedRevision) throw new SharedSpaceError(409, "消息已被其他设备修改，请重新打开编辑。");
    if (message.text === text) return message;
    this.db.exec("SAVEPOINT shared_space_edit");
    try {
      this.db.prepare(`INSERT OR IGNORE INTO shared_space_message_edits(message_id, original_text_sha256, revision, edited_at)
        VALUES (?, ?, 0, ?)`).run(id, textDigest(message.text), this.now());
      const updated = this.db.prepare(`UPDATE shared_space_message_edits SET revision = revision + 1, edited_at = ?
        WHERE message_id = ? AND revision = ?`).run(this.now(), id, expectedRevision);
      if (!updated.changes) throw new SharedSpaceError(409, "消息已被其他设备修改，请重新打开编辑。");
      this.db.prepare("UPDATE shared_space_messages SET text = ? WHERE message_id = ?").run(text, id);
      this.db.exec("RELEASE SAVEPOINT shared_space_edit");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT shared_space_edit");
      this.db.exec("RELEASE SAVEPOINT shared_space_edit");
      throw error;
    }
    return this.getMessage(viewer, id)!;
  }

  setMessageHidden(viewer: string, id: string, hidden: boolean): SharedSpaceMessage | null {
    const message = this.getMessage(viewer, id);
    if (!message) return null;
    if (message.hidden !== hidden) {
      this.db.prepare(`INSERT INTO shared_space_message_visibility(message_id, device_id, hidden, revision) VALUES (?, ?, ?, 1)
        ON CONFLICT(message_id, device_id) DO UPDATE SET hidden = excluded.hidden, revision = shared_space_message_visibility.revision + 1`)
        .run(id, viewer, hidden ? 1 : 0);
    }
    return this.getMessage(viewer, id)!;
  }

  acknowledge(viewer: string, id: string): SharedSpaceMessage | null {
    const message = this.getMessage(viewer, id);
    if (!message || message.senderId === viewer) return message;
    this.db.prepare(`INSERT INTO shared_space_receipts(message_id, device_id, delivered_at) VALUES (?, ?, ?)
      ON CONFLICT(message_id, device_id) DO UPDATE SET delivered_at = coalesce(shared_space_receipts.delivered_at, excluded.delivered_at)`)
      .run(id, viewer, this.now());
    return this.getMessage(viewer, id);
  }

  beginUpload(input: { id: string; ownerId: string; name: string; mime: string; size: number }): SharedSpaceUpload {
    const existing = this.getUpload(input.id, input.ownerId);
    if (existing) {
      if (existing.name !== input.name || existing.mime !== input.mime || existing.size !== input.size) throw new SharedSpaceError(409, "上传编号已用于其他文件。");
      return existing;
    }
    if (this.db.prepare("SELECT 1 FROM shared_space_uploads WHERE upload_id = ?").get(input.id)) throw new SharedSpaceError(409, "上传编号已被占用。");
    this.db.prepare(`INSERT INTO shared_space_uploads(upload_id, owner_id, file_name, mime_type, size_bytes, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'uploading', ?)`)
      .run(input.id, input.ownerId, input.name, input.mime, input.size, this.now());
    return this.getUpload(input.id, input.ownerId)!;
  }

  getUpload(id: string, owner: string): SharedSpaceUpload | null {
    const row = this.db.prepare("SELECT * FROM shared_space_uploads WHERE upload_id = ? AND owner_id = ?").get(id, owner) as Record<string, unknown> | undefined;
    return row ? mapUpload(row) : null;
  }

  acquireUploadLock(id: string, token: string): boolean {
    const now = this.now();
    const result = this.db.prepare(`INSERT INTO shared_space_upload_locks(upload_id, owner_token, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(upload_id) DO UPDATE SET owner_token = excluded.owner_token, expires_at = excluded.expires_at
      WHERE shared_space_upload_locks.expires_at < ?`).run(id, token, now + 60_000, now);
    return Boolean(result.changes);
  }

  renewUploadLock(id: string, token: string): boolean {
    return Boolean(this.db.prepare("UPDATE shared_space_upload_locks SET expires_at = ? WHERE upload_id = ? AND owner_token = ?")
      .run(this.now() + 60_000, id, token).changes);
  }

  releaseUploadLock(id: string, token: string): void {
    this.db.prepare("DELETE FROM shared_space_upload_locks WHERE upload_id = ? AND owner_token = ?").run(id, token);
  }

  completeUpload(id: string, owner: string, sha256: string): SharedSpaceUpload {
    const result = this.db.prepare("UPDATE shared_space_uploads SET status = 'complete', sha256 = ? WHERE upload_id = ? AND owner_id = ? AND status = 'uploading'")
      .run(sha256, id, owner);
    const upload = this.getUpload(id, owner);
    if (!upload || (!result.changes && upload.status !== "complete")) throw new SharedSpaceError(404, "上传记录不存在。");
    return upload;
  }
}

function mapMessage(row: Record<string, unknown>): SharedSpaceMessage {
  return {
    seq: Number(row.seq), id: String(row.message_id), senderId: String(row.sender_id), senderName: String(row.sender_name),
    recipientId: row.recipient_id == null ? null : String(row.recipient_id), text: String(row.text), createdAt: Number(row.created_at),
    attachment: row.attachment_id == null ? null : { id: String(row.attachment_id), name: String(row.file_name), mime: String(row.mime_type), size: Number(row.size_bytes), sha256: String(row.sha256) },
    delivery: { total: Number(row.receipt_total), delivered: Number(row.receipt_delivered) },
    deliveredAt: row.viewer_delivered_at == null ? null : Number(row.viewer_delivered_at),
    revision: Number(row.edit_revision), editedAt: row.edited_at == null ? null : Number(row.edited_at),
    hidden: Boolean(row.viewer_hidden), visibilityRevision: Number(row.visibility_revision),
  };
}

function mapUpload(row: Record<string, unknown>): SharedSpaceUpload {
  return { id: String(row.upload_id), ownerId: String(row.owner_id), name: String(row.file_name), mime: String(row.mime_type),
    size: Number(row.size_bytes), status: row.status as SharedSpaceUpload["status"],
    sha256: row.sha256 == null ? null : String(row.sha256), messageId: row.message_id == null ? null : String(row.message_id) };
}
