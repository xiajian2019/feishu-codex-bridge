import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeBackup, restoreBridgeBackup } from "../src/bridge-backup.js";
import { StateDatabase } from "../src/db.js";
import type { ProjectTodoList } from "../src/project-todo-types.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { WebPairingAuth } from "../src/web-auth.js";
import { DashboardServer } from "../src/web.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const first = "a".repeat(32);
const second = "b".repeat(32);
async function fixture(atomic = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "project-todos-")));
  const root = join(dir, "项目 A");
  const other = join(root, "subdirectory");
  mkdirSync(other, { recursive: true });
  const alias = join(dir, "alias");
  symlinkSync(root, alias);
  const path = join(dir, "bridge.db");
  const db = new StateDatabase(path);
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  const sessions = [root, root, other, alias].map((cwd, i) => ({
    id: "$" + i, createdAt: 10 + i, name: "test-" + i, cwd, windows: 1, attachedClients: 0,
  }));
  const pane = { beforeRead: () => {}, reads: 0 };
  const tmuxDashboard = new TmuxDashboardApi({ db, attachmentDirectory: join(dir, "attachments"),
    paneReader: atomic ? {
      readSessionPane: async id => {
        pane.beforeRead();
        pane.reads++;
        const session = sessions.find(session => session.id === id)!;
        return { sessionId: id, createdAt: session.createdAt, paneId: "%2", panePid: 123,
          tty: "/dev/ttys001", command: "zsh", cwd: session.cwd };
      },
      captureSessionPane: async () => { throw Error("unexpected capture"); },
      foregroundWriter: async () => { throw Error("unexpected process lookup"); },
    } : undefined,
    operations: {
      listSessions: async () => { throw Error("unexpected list"); },
      findSession: async id => {
        if (atomic) throw Error("unexpected find");
        return sessions.find(session => session.id === id);
      },
      createSession: async () => { throw Error("unexpected create"); },
      killSession: async () => { throw Error("unexpected kill"); },
    },
  });
  const server = new DashboardServer({ db, tmuxDashboard, auth, host: "127.0.0.1", port: 0, modes: [],
    databasePath: path, webRoot: dir, cleanupExpiredStagedAttachments: false, taskAttachmentsDirectory: join(dir, "tasks") });
  cleanup.push(async () => { await server.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = await server.start();
  const remote = { headers: {}, socket: { remoteAddress: "203.0.113.1" } } as IncomingMessage;
  const cookie = { Cookie: "bridge_session=" + auth.claimPairing(remote, auth.startPairing().code) };
  const { actionToken } = await (await fetch(base + "/api/session", { headers: cookie })).json() as { actionToken: string };
  const headers = { ...cookie, Origin: base, "X-Bridge-Action-Token": actionToken, "Content-Type": "application/json" };
  const endpoint = (i: number) => base + "/tmux-dashboard/api/sessions/%24" + i + "/project-todos";
  function request(i: number, method = "GET", suffix = "", body?: object, extra?: Record<string, string>) {
    return fetch(endpoint(i) + suffix, {
      method, headers: { ...headers, "X-Bridge-Session-Created-At": String(10 + i), ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function list(i: number) {
    const response = await request(i);
    expect(response.status).toBe(200);
    return await response.json() as ProjectTodoList;
  }
  const add = (i: number, id = first, text = "  复查移动端\n和桌面端  ") =>
    request(i, "POST", "", { expectedRoot: root, id, text });
  return { db, auth, root, other, sessions, endpoint, request, cookie, headers, list, add, pane };
}

describe("Session project todos", () => {
  it("shares the canonical path across Sessions, normalizes aliases and isolates nested paths", async () => {
    const { root, other, list, add, request, db } = await fixture();
    expect(await list(0)).toEqual({ root, items: [] });
    expect((await add(0)).status).toBe(201);
    expect((await add(1)).ok).toBe(true);
    expect((await add(1, first, "另一件事")).status).toBe(409);
    expect((await add(3, second, "继续跟进")).ok).toBe(true);
    const shared = await list(1);
    expect(shared.items.map(row => row.text)).toEqual(["继续跟进", "复查移动端\n和桌面端"]);
    expect(await list(3)).toEqual(shared);
    expect(await list(2)).toEqual({ root: other, items: [] });
    expect(await (await request(0, "GET", "?summary=1")).json()).toEqual({ root, pendingCount: 2 });
    expect(await (await request(2, "GET", "?root=" + encodeURIComponent(root))).json()).toEqual({ root: other, items: [] });
    expect((await add(2)).status).toBe(409);
    expect((await request(2, "PATCH", "/" + first, { expectedRoot: other, version: 1, text: "越界" })).status).toBe(409);
    expect((await request(2, "DELETE", "/" + first, { expectedRoot: other, version: 1 })).status).toBe(409);
    expect(await list(0)).toEqual(shared);
    expect(db.getLatestTmuxSession("$0")).toBeNull();
  });

  it("edits, completes, reopens and deletes with optimistic concurrency across Sessions", async () => {
    const { root, list, add, request } = await fixture();
    await add(0);
    const id = "/" + first;
    const edits = await Promise.all(["改动 A", "改动 B"].map((text, i) =>
      request(i, "PATCH", id, { expectedRoot: root, version: 1, text })));
    expect(edits.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = (await list(1)).items[0];
    expect(winner).toMatchObject({ text: edits[0].ok ? "改动 A" : "改动 B", version: 2, completedAt: null });
    expect((await request(1, "PATCH", id, { expectedRoot: root, version: 2, completed: true })).ok).toBe(true);
    expect((await list(0)).items[0].completedAt).toBeNumber();
    expect(await (await request(0, "GET", "?summary=1")).json()).toEqual({ root, pendingCount: 0 });
    expect((await request(0, "DELETE", id, { expectedRoot: root, version: 2 })).status).toBe(409);
    expect((await request(0, "PATCH", id, { expectedRoot: root, version: 3, completed: false })).ok).toBe(true);
    expect((await list(1)).items[0]).toMatchObject({ text: winner.text, version: 4, completedAt: null });
    expect((await request(1, "DELETE", id, { expectedRoot: root, version: 4 })).ok).toBe(true);
    expect((await list(0)).items).toHaveLength(0);
  });

  it("honors the Dashboard directory override and rejects stale roots, reused IDs and ended Sessions", async () => {
    const { root, other, sessions, db, list, add, request } = await fixture();
    await add(0);
    const record = db.recordTmuxSession(sessions[0]);
    db.setTmuxSessionWorkingDirectory(record.record_id, root, other);
    expect(await list(0)).toEqual({ root: other, items: [] });
    expect((await add(0, second)).status).toBe(409);
    expect((await request(0, "PATCH", "/" + first, { expectedRoot: root, version: 1, completed: true })).status).toBe(409);
    sessions[0].createdAt++;
    expect((await request(0)).status).toBe(409);
    expect((await add(0)).status).toBe(409);
    const replacement = await request(0, "GET", "", undefined, { "X-Bridge-Session-Created-At": "11" });
    expect(await replacement.json()).toEqual(await list(1));
    sessions.splice(0, 1);
    expect((await request(0)).status).toBe(404);
    expect((await list(1)).items).toHaveLength(1);
  });

  it("rechecks live directory and device authorization just before writing", async () => {
    const { add, auth, db, list, other, pane, root, sessions } = await fixture();
    expect((await list(0)).root).toBe(root);
    sessions[0].cwd = other;
    expect((await add(0)).status).toBe(409);
    sessions[0].cwd = join(root, "missing");
    expect((await add(0)).status).toBe(404);
    pane.beforeRead = () => auth.revokeAll();
    expect((await add(1)).status).toBe(401);
    expect(pane.reads).toBe(4);
    expect(db.projectTodos.list(other)).toEqual([]);
    expect(db.projectTodos.list(root)).toEqual([]);
  });

  it("uses a supplied live Session when a pane reader is unavailable", async () => {
    const { list, add, sessions, request } = await fixture(false);
    expect((await add(0)).ok).toBe(true);
    expect((await list(1)).items).toHaveLength(1);
    sessions[1].windows = 0;
    expect((await request(1)).status).toBe(404);
  });

  it("enforces pairing, creation time, action token, origin and payload validation", async () => {
    const { root, endpoint, cookie, request, headers, auth, list } = await fixture();
    expect((await fetch(endpoint(0))).status).toBe(401);
    expect((await fetch(endpoint(0), { headers: cookie })).status).toBe(400);
    const body = { expectedRoot: root, id: first, text: "测试" };
    for (const method of ["POST", "PATCH", "DELETE"]) {
      const suffix = method === "POST" ? "" : "/" + first;
      expect((await request(0, method, suffix, body, { "X-Bridge-Action-Token": "" })).status).toBe(403);
      expect((await request(0, method, suffix, body, { Origin: "https://other.example" })).status).toBe(403);
    }
    for (const text of [" \n ", null, true, "a".repeat(2001), "bad\0input"]) {
      expect((await request(0, "POST", "", { ...body, text })).status).toBe(400);
    }
    expect((await request(0, "POST", "", { text: "test", id: first })).status).toBe(400);
    expect((await request(0, "PATCH", "/" + first, { ...body, completed: true, version: 1 })).status).toBe(400);
    expect((await request(0, "PATCH", "/" + first, { ...body, version: "1" })).status).toBe(400);
    expect((await fetch(endpoint(0), { method: "POST", headers: { ...headers, "X-Bridge-Session-Created-At": "10" }, body: "{" })).status).toBe(400);
    expect((await list(0)).items).toHaveLength(0);
    auth.revokeAll();
    expect((await request(0)).status).toBe(401);
  });

  it("restores pending and completed items with their original paths from a live Bridge backup", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "project-todos-backup-")));
    const databasePath = join(dir, "data", "bridge.db");
    const db = new StateDatabase(databasePath);
    try {
      const root = join(dir, "project");
      db.projectTodos.create(root, first, "已完成的事项");
      db.projectTodos.update(root, first, 1, { completed: true });
      db.projectTodos.create(root, second, "仍需处理");
      const snapshot = db.projectTodos.list(root);
      const backupDirectory = join(dir, "backup");
      await createBridgeBackup({ databasePath, outputDirectory: backupDirectory, programVersion: "fixture" });
      db.projectTodos.remove(root, first, 2);
      const restored = await restoreBridgeBackup({ backupDirectory, outputDirectory: join(dir, "restored") });
      const copy = new StateDatabase(restored.databasePath);
      try {
        expect(copy.projectTodos.list(root)).toEqual(snapshot);
        expect(copy.projectTodos.pendingCount(root)).toBe(1);
        expect(copy.projectTodos.list(dir)).toHaveLength(0);
      } finally { copy.close(); }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("retains todos after closing the last Session and reopening an existing Bridge database", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "project-todos-reopen-")));
    const path = join(dir, "bridge.db");
    let db = new StateDatabase(path);
    try {
      const session = db.recordTmuxSession({ id: "$1", name: "temporary", createdAt: 8, cwd: dir });
      db.close();
      db = new StateDatabase(path);
      db.projectTodos.create(dir, first, "下次继续");
      db.markTmuxSessionRecordEnded(session.record_id);
      db.close();
      db = new StateDatabase(path);
      expect(db.getTmuxSession(session.record_id)?.ended_at).toBeString();
      expect(db.projectTodos.list(dir)).toMatchObject([{ text: "下次继续", version: 1, completedAt: null }]);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
