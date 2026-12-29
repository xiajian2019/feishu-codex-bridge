import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateDatabase } from "../src/db.js";
import { WorkbenchService } from "../src/workbench.js";
import { DatabaseSync } from "../src/sqlite.js";
import { RequirementsService, RequirementsStore, type RequirementObservation, type RequirementTarget, type RequirementTmux } from "../src/requirements-pool.js";
import { classifyCodexPane, createRequirementTmux } from "../src/tmux-requirements.js";
import type { TmuxPaneView } from "../src/tmux-dashboard.js";

const target: RequirementTarget = { sessionId: "$7", sessionCreatedAt: 123, sessionName: "fixture", paneId: "%7",
  cwd: "/private/tmp" };
const idleView = (): TmuxPaneView => ({
  screen: Array.from({ length: 36 }, (_, row) => row === 32 ? "\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m" : "").join("\n"),
  cursorX: 2, cursorY: 32, height: 36, width: 100,
});

function harness(now: () => number, db: StateDatabase) {
  let observation: RequirementObservation = { state: "idle" };
  const sent: string[] = [];
  const tmux: RequirementTmux = {
    bind: async () => target,
    inspect: async () => observation,
    send: async (_target, text, _attempt, isCurrent) => {
      if (!isCurrent()) return { state: "not_sent", reason: "claim changed" };
      sent.push(text); return { state: "sent" };
    },
  };
  const service = new RequirementsService(db.workbench.requirements, tmux);
  const schedule = (title: string) => {
    const item = db.workbench.requirements.create(title, title);
    return db.workbench.requirements.schedule(item.id, now() + 1_000, target);
  };
  return { service, sent, schedule, set: (value: RequirementObservation) => { observation = value; } };
}

describe("requirement pool scheduling", () => {
  it("adds attachment storage to the previous schema without losing drafts", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE TABLE workbench_requirements (
        requirement_id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
        scheduled_at INTEGER, target_key TEXT, target_json TEXT, reason TEXT, gate TEXT NOT NULL DEFAULT 'none',
        attempt_id TEXT, sending_at INTEGER, sent_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO workbench_requirements (requirement_id,title,body,state,created_at,updated_at)
        VALUES ('old', 'old title', 'old body', 'draft', 10, 10);`);
      const store = new RequirementsStore(db);
      expect(store.get("old")).toMatchObject({ title: "old title", text: "old body", attachments: [], state: "draft" });
      expect(store.edit("old", "", "updated")).toMatchObject({ title: "updated", text: "updated", attachments: [] });
    } finally { db.close(); }
  });

  it("releases legacy successful sends without releasing unconfirmed sends", () => {
    let now = 100_000; const db = new DatabaseSync(":memory:");
    try {
      const store = new RequirementsStore(db, () => now);
      const sent = store.create("sent", "sent"); const unknown = store.create("unknown", "unknown");
      store.schedule(sent.id, now + 1, target); store.schedule(unknown.id, now + 2, { ...target, sessionId: "$8", paneId: "%8" });
      now += 10;
      const a = store.claim(sent.id)!; store.finish(sent.id, a.attemptId, { state: "sent" });
      const b = store.claim(unknown.id)!; store.finish(unknown.id, b.attemptId, { state: "unconfirmed", reason: "uncertain" });
      db.prepare("UPDATE workbench_requirements SET gate='running' WHERE requirement_id=?").run(sent.id);
      const reopened = new RequirementsStore(db, () => now);
      expect(reopened.get(sent.id)).toMatchObject({ state: "sent", gate: "done" });
      expect(reopened.get(unknown.id)).toMatchObject({ state: "unconfirmed", gate: "awaiting_start" });
    } finally { db.close(); }
  });

  it("persists image-only requirements with an optional title, session scope, cancellation and idempotent creation", () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-requirements-")); let now = 100_000;
    const path = join(dir, "state.db"); let db = new StateDatabase(path, () => new Date(now));
    const attachments = [{ name: "截图.png", path: "/fixture/image.png", isImage: true }];
    try {
      const store = db.workbench.requirements;
      const item = store.createScheduled("scheduled-fixture123", "", attachments, now + 10_000, target);
      expect(item).toMatchObject({ text: "", title: "截图.png", attachments, state: "scheduled", target: { sessionId: "$7" } });
      expect(store.createScheduled(item.id, "", attachments, now + 10_000, target).id).toBe(item.id);
      expect(() => store.createScheduled(item.id, "changed", attachments, now + 10_000, target)).toThrow(/编号/);
      const legacy = store.create("", "old draft");
      const other = store.createScheduled("scheduled-fixture456", "another", [], now + 10_000, { ...target, sessionId: "$8" });
      expect(store.list("$7", 123).map((entry) => entry.id).sort()).toEqual([item.id, legacy.id].sort());
      expect(store.list("$7", 999).map((entry) => entry.id)).toEqual([legacy.id]);
      expect(store.list("$8", 123).some((entry) => entry.id === other.id)).toBe(true);
      store.cancel(item.id);
      expect(store.get(item.id)).toMatchObject({ state: "draft", target: { sessionId: "$7" }, attachments });
      expect(() => store.edit(item.id, "", "", [])).toThrow(/输入内容/);
      expect(store.edit(item.id, "", "new text", [])).toMatchObject({ title: "new text", text: "new text", attachments: [] });
      db.close(); db = new StateDatabase(path, () => new Date(now));
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "draft", target: { sessionId: "$7" }, text: "new text" });
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not paste if a scheduled attachment disappeared and sends the original Composer attachment format", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    const sent: string[] = []; let available = false;
    const tmux: RequirementTmux = { bind: async () => target, inspect: async () => ({ state: "idle" }),
      validateAttachments: async () => { if (!available) throw new Error("missing"); },
      send: async (_target, text) => { sent.push(text); return { state: "sent" }; } };
    try {
      const service = new RequirementsService(db.workbench.requirements, tmux);
      const attachments = [{ name: "截图.png", path: "/fixture/image.png", isImage: true }, { name: "a.txt", path: "/fixture/a.txt", isImage: false }];
      const item = db.workbench.requirements.createScheduled("scheduled-fixture789", "处理内容", attachments, now + 1, target);
      now += 2; await service.tick(); await service.tick();
      expect(sent).toEqual([]); expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "failed", reason: "附件不可用，请检查后重新安排。" });
      available = true; db.workbench.requirements.schedule(item.id, now + 1, target); now += 2;
      await service.tick(); await service.tick();
      expect(sent).toEqual(['处理内容\n\n请打开并查看我附上的图片，再结合上面的文字处理：\n<image name=[Image #1] path="/fixture/image.png">\n\n请读取我附上的文件，再结合上面的文字处理：\n<file name="a.txt" path="/fixture/a.txt">']);
    } finally { db.close(); }
  });

  it("sends due messages in order without waiting for a Codex lifecycle and never repeats a send", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const f = harness(() => now, db); const a = f.schedule("first"); now += 1; const b = f.schedule("second");
      await f.service.tick(); expect(f.sent).toEqual([]);
      now += 1_000; await f.service.tick();
      expect(f.sent).toEqual(["first"]);
      expect(db.workbench.requirements.get(a.id)).toMatchObject({ state: "sent", gate: "done" });
      await f.service.tick();
      expect(f.sent).toEqual(["first", "second"]);
      expect(db.workbench.requirements.get(b.id)).toMatchObject({ state: "sent", gate: "done" });
      await f.service.tick(); expect(f.sent).toHaveLength(2);
      expect(() => db.workbench.requirements.schedule(a.id, now + 5_000, target)).toThrow();
    } finally { db.close(); }
  });

  it("runs only the selected future plan, preserving its original time and preventing a later replay", async () => {
    let now = 100_000;
    const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const f = harness(() => now, db);
      const first = f.schedule("first");
      now += 1;
      const second = f.schedule("second");
      const sent = await f.service.runNow(second, () => true);
      expect(sent).toMatchObject({ id: second.id, state: "sent", gate: "done", scheduledAt: second.scheduledAt, sentAt: now });
      expect(f.sent).toEqual(["second"]);
      expect(db.workbench.requirements.get(first.id)).toEqual(first);
      expect(await f.service.runNow(second, () => true)).toBeNull();
      now += 2_000;
      await f.service.tick();
      await f.service.tick();
      expect(f.sent).toEqual(["second", "first"]);
    } finally { db.close(); }
  });

  it("shares one claim across manual clicks and the timer in different Bridge instances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-requirements-"));
    let now = 100_000;
    const a = new StateDatabase(join(dir, "state.db"), () => new Date(now));
    const b = new StateDatabase(join(dir, "state.db"), () => new Date(now));
    try {
      const first = harness(() => now, a);
      const second = harness(() => now, b);
      const item = first.schedule("one paste");
      now += 1_000;
      await Promise.all([first.service.runNow(item, () => true), second.service.tick(), second.service.runNow(item, () => true)]);
      await first.service.tick();
      expect([...first.sent, ...second.sent]).toEqual(["one paste"]);
      expect(b.workbench.requirements.get(item.id)?.state).toBe("sent");
    } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("blocks immediate sends to a busy or unconfirmed pane and refuses stale, cancelled or changed targets", async () => {
    let now = 100_000;
    const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const f = harness(() => now, db);
      const store = db.workbench.requirements;
      const first = f.schedule("in flight");
      now += 1_000;
      const claim = store.claim(first.id)!;
      const item = store.createScheduled("linked-plan", "later", [], now + 60_000, { ...target, sessionId: "$9" });
      expect(await f.service.runNow(item, () => true)).toBeNull();
      store.finish(first.id, claim.attemptId, { state: "unconfirmed", reason: "check the pane" });
      expect(await f.service.runNow(item, () => true)).toBeNull();
      expect(store.get(item.id)).toEqual(item);
      store.resolveGate(first.id);
      const edited = store.edit(item.id, "", "changed");
      expect(await f.service.runNow(item, () => true)).toBeNull();
      store.cancel(item.id);
      expect(await f.service.runNow(edited, () => true)).toBeNull();
      const changed = f.schedule("no longer available");
      f.set({ state: "invalid", reason: "pane changed" });
      expect(await f.service.runNow(changed, () => true)).toMatchObject({ state: "failed", reason: "pane changed" });
      expect(f.sent).toEqual([]);
    } finally { db.close(); }
  });

  it("checks authorization again after inspecting a plan and while verifying its attachments", async () => {
    const db = new StateDatabase(":memory:");
    let authorized = true, revokeDuringInspection = true, sends = 0;
    const service = new WorkbenchService({ db, requirementsTmux: {
      bind: async () => target,
      inspect: async () => { if (revokeDuringInspection) authorized = false; return { state: "idle" }; },
      validateAttachments: async () => { authorized = false; },
      send: async () => { sends += 1; return { state: "sent" }; },
    } });
    try {
      const item = db.workbench.requirements.createScheduled("revoke-plan", "test",
        [{ name: "demo.txt", path: "/fixture/demo.txt", isImage: false }], Date.now() + 60_000, target);
      const execute = () => service.request("POST", new URL(`/api/workbench/requirements/${item.id}/run-now`, "http://fixture"),
        { sessionId: target.sessionId, sessionCreatedAt: target.sessionCreatedAt, revision: item.revision }, () => authorized);
      await expect(execute()).rejects.toThrow(/授权已失效/);
      expect(db.workbench.requirements.get(item.id)).toEqual(item);
      authorized = true; revokeDuringInspection = false;
      await expect(execute()).rejects.toThrow(/授权已失效/);
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "scheduled", scheduledAt: item.scheduledAt });
      expect(sends).toBe(0);
    } finally { await service.stop(); db.close(); }
  });

  it("keeps the original schedule when a manual send cannot reach the pane", async () => {
    let now = 100_000;
    const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const f = harness(() => now, db);
      const item = f.schedule("later");
      f.set({ state: "unknown", reason: "temporarily unavailable" });
      expect(await f.service.runNow(item, () => true)).toMatchObject({
        state: "scheduled", scheduledAt: item.scheduledAt, reason: "temporarily unavailable", sentAt: null,
      });
      f.set({ state: "idle" });
      await f.service.tick();
      expect(f.sent).toEqual([]);
      now += 1_000;
      await f.service.tick();
      await f.service.tick();
      expect(f.sent).toEqual(["later"]);
    } finally { db.close(); }
  });

  it("stops before Enter on revocation after paste and never retries the uncertain manual send", async () => {
    let now = 100_000, pastes = 0, enters = 0;
    let authorized = true, checkingEnter = false;
    const db = new StateDatabase(":memory:", () => new Date(now));
    const session = { id: "$7", name: "fixture", createdAt: 123, windows: 1, cwd: "/private/tmp", attachedClients: 0 };
    const api = createRequirementTmux({ db, operations: {
      findSession: async () => session,
      getActivePaneId: async () => { if (checkingEnter) authorized = false; return target.paneId; },
      pasteTextToPane: async (_pane, _text, before) => { await before?.(); pastes += 1; },
      sendEnterToPane: async (_pane, before) => { checkingEnter = true; await before?.(); enters += 1; },
    } });
    try {
      const service = new RequirementsService(db.workbench.requirements, api);
      const item = db.workbench.requirements.createScheduled("manual-paste", "check me", [], now + 1_000, target);
      expect(await service.runNow(item, () => authorized)).toMatchObject({ state: "unconfirmed", gate: "awaiting_start" });
      now += 2_000; authorized = true; checkingEnter = false;
      await service.tick();
      expect(await service.runNow(item, () => authorized)).toBeNull();
      expect({ pastes, enters }).toEqual({ pastes: 1, enters: 0 });
      expect(db.workbench.requirements.get(item.id)?.state).toBe("unconfirmed");
    } finally { db.close(); }
  });

  it("runs the pool from the Workbench timer without an open browser", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    const sent: string[] = [];
    const tmux: RequirementTmux = { bind: async () => target, inspect: async () => ({ state: "idle" }),
      send: async (_target, text) => { sent.push(text); return { state: "sent" }; } };
    const service = new WorkbenchService({ db, requirementsTmux: tmux, now: () => now });
    try {
      const item = db.workbench.requirements.create("fixture", "background task");
      db.workbench.requirements.schedule(item.id, now + 1, target); now += 10;
      service.start();
      const deadline = Date.now() + 4_000;
      while (!sent.length && Date.now() < deadline) await Bun.sleep(50);
      expect(sent).toEqual(["background task"]);
      expect(db.workbench.requirements.get(item.id)?.state).toBe("sent");
    } finally { await service.stop(); db.close(); }
  });

  it("keeps a crashed send unconfirmed across restart and blocks later tasks until explicit resolution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-requirements-")); let now = 100_000;
    let db = new StateDatabase(join(dir, "state.db"), () => new Date(now));
    try {
      const first = db.workbench.requirements.create("first", "first");
      const second = db.workbench.requirements.create("second", "second");
      db.workbench.requirements.schedule(first.id, now + 1, target);
      db.workbench.requirements.schedule(second.id, now + 2, target);
      now += 10; expect(db.workbench.requirements.claim(first.id)).not.toBeNull(); db.close();
      now += 61_000; db = new StateDatabase(join(dir, "state.db"), () => new Date(now));
      const f = harness(() => now, db); f.set({ state: "idle" }); await f.service.tick(); await f.service.tick();
      expect(db.workbench.requirements.get(first.id)).toMatchObject({ state: "unconfirmed", gate: "awaiting_start" });
      expect(f.sent).toEqual([]); expect(db.workbench.requirements.due()).toEqual([]);
      db.workbench.requirements.resolveGate(first.id); await f.service.tick(); await f.service.tick();
      expect(f.sent).toEqual(["second"]);
      expect(db.workbench.requirements.get(first.id)?.state).toBe("unconfirmed");
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("claims a due item only once when two Bridge instances share the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-requirements-")); let now = 100_000;
    const a = new StateDatabase(join(dir, "state.db"), () => new Date(now));
    const b = new StateDatabase(join(dir, "state.db"), () => new Date(now));
    try {
      const first = harness(() => now, a); const second = harness(() => now, b);
      const item = first.schedule("only once"); now += 2_000; first.set({ state: "idle" }); second.set({ state: "idle" });
      await Promise.all([first.service.tick(), second.service.tick()]);
      await Promise.all([first.service.tick(), second.service.tick()]);
      expect([...first.sent, ...second.sent]).toEqual(["only once"]);
      expect(a.workbench.requirements.get(item.id)?.state).toBe("sent");
    } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("serializes different panes in one Session and a pane linked into another Session", () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const store = db.workbench.requirements;
      const first = store.create("first", "first");
      const sameSession = store.create("same session", "second");
      const linkedPane = store.create("linked pane", "third");
      const independent = store.create("independent", "fourth");
      store.schedule(first.id, now + 1, target);
      store.schedule(sameSession.id, now + 2, { ...target, paneId: "%8" });
      store.schedule(linkedPane.id, now + 3, { ...target, sessionId: "$8" });
      store.schedule(independent.id, now + 4, { ...target, sessionId: "$9", paneId: "%9" });
      now += 10;
      const claim = store.claim(first.id)!;
      expect(store.claim(sameSession.id)).toBeNull();
      expect(store.claim(linkedPane.id)).toBeNull();
      expect(store.claim(independent.id)).not.toBeNull();
      store.finish(first.id, claim.attemptId, { state: "sent" });
      // These two no longer overlap after the first send: one shares its Session,
      // while the other shares its pane, so they can proceed independently.
      expect(store.claim(sameSession.id)).not.toBeNull();
      expect(store.claim(linkedPane.id)).not.toBeNull();
    } finally { db.close(); }
  });

  it("does not starve another Session behind many waiting items for the same target", () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const store = db.workbench.requirements;
      for (let i = 0; i < 25; i += 1) {
        const item = store.create(`task ${i}`, "fixture");
        store.schedule(item.id, now + i + 1, target);
      }
      const independent = store.create("independent", "fixture");
      store.schedule(independent.id, now + 30, { ...target, sessionId: "$9", paneId: "%9" });
      now += 100;
      const due = store.due();
      expect(due).toHaveLength(2);
      expect(due.some((item) => item.id === independent.id)).toBe(true);
    } finally { db.close(); }
  });

  it("does not restore a cancelled schedule after asynchronous Session validation finishes", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    let release!: () => void; let signalStarted!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const tmux: RequirementTmux = { bind: async () => { signalStarted(); await waiting; return target; },
      inspect: async () => ({ state: "idle" }), send: async () => ({ state: "sent" }) };
    const service = new WorkbenchService({ db, requirementsTmux: tmux, now: () => now });
    try {
      const item = db.workbench.requirements.create("fixture", "fixture");
      db.workbench.requirements.schedule(item.id, now + 10_000, target);
      const pending = service.request("POST", new URL(`/api/workbench/requirements/${item.id}/schedule`, "http://fixture"),
        { sessionId: "$7", sessionCreatedAt: 123, scheduledAt: now + 20_000 });
      await started; db.workbench.requirements.cancel(item.id); release();
      await expect(pending).rejects.toThrow(/状态已变化/);
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "draft", scheduledAt: null });
    } finally { await service.stop(); db.close(); }
  });

  it("rejects scheduling when the device is revoked during Session validation", async () => {
    const db = new StateDatabase(":memory:"); let authorized = true;
    let release!: () => void; let signalStarted!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const tmux: RequirementTmux = { bind: async () => { signalStarted(); await waiting; return target; },
      inspect: async () => ({ state: "idle" }), send: async () => ({ state: "sent" }) };
    const service = new WorkbenchService({ db, requirementsTmux: tmux });
    try {
      const item = db.workbench.requirements.create("fixture", "fixture");
      const pending = service.request("POST", new URL(`/api/workbench/requirements/${item.id}/schedule`, "http://fixture"),
        { sessionId: "$7", sessionCreatedAt: 123, scheduledAt: Date.now() + 60_000 }, () => authorized);
      await started; authorized = false; release();
      await expect(pending).rejects.toThrow(/授权已失效/);
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "draft", scheduledAt: null });
    } finally { await service.stop(); db.close(); }
  });

  it("does not apply an old target observation after a requirement is rescheduled", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    let release!: () => void; let signalStarted!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const tmux: RequirementTmux = { bind: async () => target,
      inspect: async () => { signalStarted(); await waiting; return { state: "invalid", reason: "old target ended" }; },
      send: async () => ({ state: "sent" }) };
    const service = new RequirementsService(db.workbench.requirements, tmux);
    try {
      const item = db.workbench.requirements.create("fixture", "fixture");
      db.workbench.requirements.schedule(item.id, now + 1, target); now += 2;
      const tick = service.tick(); await started;
      const newTarget = { ...target, sessionId: "$8", paneId: "%8" };
      db.workbench.requirements.schedule(item.id, now + 1, newTarget); now += 2; release(); await tick;
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "scheduled", target: { sessionId: "$8" }, reason: null });
    } finally { db.close(); }
  });

  it("does not take the SQLite writer lock on idle or unchanged waiting polls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-requirements-")); let now = 100_000;
    const path = join(dir, "state.db"); const db = new StateDatabase(path, () => new Date(now));
    const writer = new DatabaseSync(path);
    try {
      const f = harness(() => now, db); f.schedule("waiting"); now += 2_000;
      f.set({ state: "unknown", reason: "Session temporarily unavailable" });
      await f.service.tick();
      writer.exec("BEGIN IMMEDIATE");
      await f.service.tick();
      expect(f.sent).toEqual([]);
      writer.exec("ROLLBACK");
    } finally { try { writer.exec("ROLLBACK"); } catch {} writer.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not write when the target is unknown or has changed, and refuses edits after claim", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    try {
      const f = harness(() => now, db); const item = f.schedule("safe"); now += 2_000;
      f.set({ state: "unknown", reason: "草稿" }); await f.service.tick(); await f.service.tick();
      expect(db.workbench.requirements.get(item.id)?.reason).toBe("草稿"); expect(f.sent).toEqual([]);
      f.set({ state: "invalid", reason: "Session changed" }); await f.service.tick();
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "failed", reason: "Session changed" });
      expect(f.sent).toEqual([]);
    } finally { db.close(); }
  });
});

describe("Codex pane recognition and delivery", () => {
  it("recognizes only a dimmed empty prompt and treats busy, drafts, menus, and unsupported screens conservatively", () => {
    const idle = idleView(); expect(classifyCodexPane(idle).state).toBe("idle");
    const busy = { ...idle, screen: idle.screen.replace(/^(?:.*\n){29}/, (prefix) => prefix + "◦ Working (1s • esc to interrupt)\n") };
    expect(classifyCodexPane(busy).state).toBe("busy");
    expect(classifyCodexPane({ ...idle, screen: idle.screen.replace("\x1b[2mAsk", "Ask"), cursorX: 8 }).state).toBe("unknown");
    expect(classifyCodexPane({ ...idle, screen: idle.screen.replace("\x1b[2mAsk", "Ask") }).state).toBe("unknown");
    expect(classifyCodexPane({ ...idle, cursorX: 1, cursorY: 24 }).state).toBe("unknown");
    const approval = { ...idle, screen: idle.screen.replace("Ask Codex to do anything", "1. Yes, proceed (y)"), cursorX: 3 };
    expect(classifyCodexPane(approval).state).toBe("unknown");
    const question = { ...idle, screen: idle.screen.replace("Ask Codex to do anything", "1. One").replace("\n\n", "\n  tab to add notes | enter to submit answer | esc to interrupt\n") };
    expect(classifyCodexPane(question).state).not.toBe("idle");
    expect(classifyCodexPane({ ...idle, screen: idle.screen.replace("Ask Codex to do anything", "Unknown version prompt") }).state).toBe("unknown");
  });

  it("binds a pane without Codex detection and still refuses a changed target or an ambiguous paste", async () => {
    const db = new StateDatabase(":memory:"); let enters = 0; let paneId = "%7";
    const session = { id: "$7", name: "fixture", createdAt: 123, windows: 1, cwd: "/private/tmp", attachedClients: 0 };
    const api = createRequirementTmux({ db, operations: {
      findSession: async () => session,
      getActivePaneId: async () => paneId,
      pasteTextToPane: async (_pane, _text, before) => { await before?.(); throw new Error("paste result unknown"); },
      sendEnterToPane: async () => { enters += 1; },
    } });
    try {
      const bound = await api.bind("$7", 123); expect(bound).toEqual(target);
      // Old saved targets may contain process and directory metadata; neither prevents delivery.
      const legacyTarget = { ...bound, cwd: "/old/directory", codexPid: 99, codexStartedAt: "old-process" };
      expect((await api.send(legacyTarget, "fixture", "attempt", () => true)).state).toBe("unconfirmed");
      expect(enters).toBe(0);
      paneId = "%8"; expect((await api.inspect(bound)).state).toBe("invalid");
    } finally { db.close(); }
  });

  it("schedules and sends through the real adapter without inspecting any foreground process or screen", async () => {
    let now = 100_000; const db = new StateDatabase(":memory:", () => new Date(now));
    const session = { id: "$7", name: "fixture", createdAt: 123, windows: 1, cwd: "/private/tmp", attachedClients: 0 };
    const sent: string[] = []; let enters = 0;
    const api = createRequirementTmux({ db, operations: {
      findSession: async () => session,
      getActivePaneId: async () => "%7",
      pasteTextToPane: async (pane, text, before) => { await before?.(); sent.push(`${pane}:${text}`); },
      sendEnterToPane: async (_pane, before) => { await before?.(); enters += 1; },
    } });
    try {
      const service = new RequirementsService(db.workbench.requirements, api);
      const bound = await service.bind(session.id, session.createdAt);
      const item = db.workbench.requirements.createScheduled("scheduled-no-codex-1234", "hello", [], now + 1, bound);
      await service.tick(); expect(sent).toEqual([]);
      now += 2; await service.tick(); await service.tick();
      expect(sent).toEqual(["%7:hello"]); expect(enters).toBe(1);
      expect(db.workbench.requirements.get(item.id)).toMatchObject({ state: "sent", gate: "done" });
    } finally { db.close(); }
  });
});
