import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateDatabase } from "../src/db.js";
import { SharedSpaceError } from "../src/shared-space-store.js";

describe("shared space persistence", () => {
  it("persists directed and broadcast messages with idempotent delivery receipts", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-space-store-"));
    const path = join(root, "bridge.db");
    let db = new StateDatabase(path);
    try {
      const id = randomUUID();
      const input = { id, senderId: "a", senderName: "Mac", recipientId: "b", text: "hello", attachmentId: null };
      const first = db.sharedSpace.createMessage(input, ["b"]);
      expect(first.delivery).toEqual({ total: 1, delivered: 0 });
      expect(db.sharedSpace.createMessage(input, ["b"]).seq).toBe(first.seq);
      expect(() => db.sharedSpace.createMessage({ ...input, text: "different" }, ["b"])).toThrow(SharedSpaceError);
      expect(db.sharedSpace.getMessage("c", id)).toBeNull();
      expect(db.sharedSpace.listMessages("b").map((message) => message.id)).toEqual([id]);
      expect(db.sharedSpace.acknowledge("c", id)).toBeNull();
      expect(db.sharedSpace.acknowledge("b", id)?.delivery).toEqual({ total: 1, delivered: 1 });
      db.sharedSpace.acknowledge("b", id);
      const broadcast = randomUUID();
      db.sharedSpace.createMessage({ ...input, id: broadcast, recipientId: null }, ["b", "c"]);
      db.close();
      db = new StateDatabase(path);
      expect(db.sharedSpace.listMessages("b").map((message) => message.id)).toEqual([id, broadcast]);
      expect(db.sharedSpace.listMessages("c").map((message) => message.id)).toEqual([broadcast]);
      expect(db.sharedSpace.getMessage("a", id)?.delivery).toEqual({ total: 1, delivered: 1 });
      expect(db.sharedSpace.acknowledge("c", broadcast)?.delivery).toEqual({ total: 2, delivered: 1 });
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("loads the newest 100 visible messages first and pages to older messages", () => {
    const db = new StateDatabase(":memory:");
    try {
      for (let index = 0; index < 105; index += 1) db.sharedSpace.createMessage({ id: randomUUID(), senderId: "a", senderName: "Mac", recipientId: null, text: String(index), attachmentId: null }, ["b"]);
      const latest = db.sharedSpace.listMessages("b");
      expect(latest).toHaveLength(100);
      expect(latest[0]?.text).toBe("5");
      expect(latest[99]?.text).toBe("104");
      expect(db.sharedSpace.listMessages("b", latest[0]!.seq).map((item) => item.text)).toEqual(["0", "1", "2", "3", "4"]);
    } finally { db.close(); }
  });

  it("binds upload IDs to their owner and one completed message", () => {
    const db = new StateDatabase(":memory:");
    try {
      const id = randomUUID();
      const input = { id, ownerId: "a", name: "photo.png", mime: "image/png", size: 7 };
      expect(db.sharedSpace.beginUpload(input).status).toBe("uploading");
      expect(db.sharedSpace.getUpload(id, "b")).toBeNull();
      expect(() => db.sharedSpace.beginUpload({ ...input, size: 9 })).toThrow(SharedSpaceError);
      db.sharedSpace.completeUpload(id, "a", "a".repeat(64));
      const message = db.sharedSpace.createMessage({ id: randomUUID(), senderId: "a", senderName: "Mac", recipientId: "b", text: "", attachmentId: id }, ["b"]);
      expect(message.attachment?.size).toBe(7);
      expect(() => db.sharedSpace.createMessage({ id: randomUUID(), senderId: "a", senderName: "Mac", recipientId: "b", text: "", attachmentId: id }, ["b"])).toThrow(SharedSpaceError);
    } finally { db.close(); }
  });
});
