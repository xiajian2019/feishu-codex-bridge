import { afterEach, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../src/db.js";
import { hasUnsafeDevelopmentChildren } from "../src/main.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it("detects Task Desk and History work without changing its state", () => {
  const db = new StateDatabase(":memory:"); cleanup.push(() => db.close());
  expect(db.hasActiveDevelopmentRecovery()).toBe(false);
  const task = { taskGuid: "fixture-task", summary: "fixture", description: "fixture", projectKey: "fixture", mode: "read",
    repo: "/tmp", sandboxMode: "read-only" as const, inputHash: "fixture", completed: false, origin: "web" as const,
    input: { projectKey: "fixture", mode: "read", summary: "fixture", description: "fixture" } };
  const run = db.claimRun({ task, inputText: JSON.stringify(task.input), promptText: "fixture" });
  expect(run).not.toBeNull();
  expect(db.hasActiveDevelopmentRecovery()).toBe(true);
  db.markRunRunning(run!.runId, 42, "other-instance");
  expect(db.hasActiveDevelopmentRecovery()).toBe(true);
  expect(db.getRun(run!.runId)?.state).toBe("RUNNING");
  db.finishRun(run!.runId, { status: "succeeded" });
  const history = { runId: "history-fixture", homeId: "home", threadId: "thread", requestFingerprint: "fixture",
    turnIndex: 0, attachments: [], createdAt: Date.now(), updatedAt: Date.now(), state: "running" as const, cursor: 0 };
  db.createCodexHistoryRun(history);
  expect(db.hasActiveDevelopmentRecovery()).toBe(true);
  db.saveCodexHistoryRun({ ...history, state: "completed" });
  expect(db.hasActiveDevelopmentRecovery()).toBe(false);
});

it("recovers only queued or dead-worker runs belonging to this supervisor", () => {
  const db = new StateDatabase(":memory:"); cleanup.push(() => db.close());
  const owner = "dev-watch-owner", other = "dev-watch-other";
  const task = (taskGuid: string) => ({ taskGuid, summary: "fixture", description: "fixture", projectKey: "fixture", mode: "read",
    repo: "/tmp", sandboxMode: "read-only" as const, inputHash: taskGuid, completed: false, origin: "web" as const,
    input: { projectKey: "fixture", mode: "read", summary: "fixture", description: "fixture" } });
  const own = db.claimRun({ task: task("own"), inputText: "{}", promptText: "fixture", serviceInstanceId: owner })!;
  expect(db.getRun(own.runId)?.service_instance_id).toBe(owner);
  expect(db.hasActiveDevelopmentRecovery(owner)).toBe(false);
  expect(db.hasActiveDevelopmentRecovery(other)).toBe(true);
  db.markRunRunning(own.runId, process.pid, owner);
  expect(db.hasActiveDevelopmentRecovery(owner)).toBe(true);
  db.finishRun(own.runId, { status: "succeeded" });
  const dead = db.claimRun({ task: task("dead"), inputText: "{}", promptText: "fixture", serviceInstanceId: owner })!;
  db.markRunRunning(dead.runId, 99_999_999, owner);
  expect(db.hasActiveDevelopmentRecovery(owner)).toBe(false);
  db.transaction(() => {
    expect(db.hasActiveDevelopmentRecovery(owner)).toBe(false);
    expect(db.recoverInterruptedRuns()).toHaveLength(1);
  }, { immediate: true });
  expect(db.getRun(dead.runId)?.state).toBe("FAILED");
  const foreign = db.claimRun({ task: task("foreign"), inputText: "{}", promptText: "fixture", serviceInstanceId: other })!;
  expect(db.hasActiveDevelopmentRecovery(owner)).toBe(true);
  expect(db.getRun(foreign.runId)?.state).toBe("QUEUED");
});

it("holds an immediate SQLite transaction while inspecting shared recovery state", () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-dev-db-lock-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "bridge.db"), db = new StateDatabase(path), other = new Database(path);
  cleanup.push(() => db.close()); cleanup.push(() => other.close());
  other.exec("PRAGMA busy_timeout = 0");
  db.transaction(() => {
    expect(db.hasActiveDevelopmentRecovery()).toBe(false);
    expect(() => other.run("UPDATE bridge_instance_identity SET installation_id = installation_id WHERE id = 1")).toThrow();
  }, { immediate: true });
  expect(() => other.run("UPDATE bridge_instance_identity SET installation_id = installation_id WHERE id = 1")).not.toThrow();
});

it("ignores tmux and zombies but defers for unknown live child processes", () => {
  const safe = "10 5 Ss /opt/homebrew/bin/tmux\n11 5 Z <defunct>\n12 5 S /bin/ps\n";
  expect(hasUnsafeDevelopmentChildren(safe, 5, 12)).toBe(false);
  expect(hasUnsafeDevelopmentChildren(safe + "13 5 S /usr/bin/python3\n", 5, 12)).toBe(true);
});

it("defers for in-flight requests and demos, then blocks new requests during a safe drain", async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-dev-drain-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const db = new StateDatabase(":memory:"); cleanup.push(() => db.close());
  const auth = new WebPairingAuth({ db, allowLocalRequests: true });
  let started!: () => void, finish!: (value: never) => void;
  const didStart = new Promise<void>((resolve) => { started = resolve; });
  const snapshot = () => new Promise<never>((resolve) => { finish = resolve; started(); });
  const server = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [], developmentRotationEnabled: true,
    downloadsDirectory: root, hostProcessMonitor: { snapshot, detail: async () => { throw new Error("unused"); } }, cleanupExpiredStagedAttachments: false });
  cleanup.push(() => server.stop());
  const url = await server.start();
  const pending = fetch(`${url}/api/system/host-processes`);
  await didStart;
  expect(await server.prepareDevelopmentRotation(() => true, async () => true)).toBe(false);
  finish({ sampledAt: "fixture" } as never); await (await pending).json();
  const internal = server as unknown as {
    localDemoProcesses: Map<string, { exitCode: number | null; signalCode: string | null }>;
    downloadUploads: { create: (owner: string, name: string, size: number) => Promise<{ id: string }>; cancel: (id: string, owner: string) => Promise<void> };
    mobileIosTestflight: { betaGroupAssignments: Map<string, Promise<void>> };
    personal?: { readonly isIdleForDevelopmentRotation: boolean; pauseForDevelopmentRotation: () => boolean; start: () => void; close: () => Promise<void> };
  };
  internal.localDemoProcesses.set("demo", { exitCode: null, signalCode: null });
  expect(await server.prepareDevelopmentRotation(() => true, async () => true)).toBe(false);
  internal.localDemoProcesses.delete("demo");
  const upload = await internal.downloadUploads.create("fixture", "file.txt", 1);
  expect(await server.prepareDevelopmentRotation(() => true, async () => true)).toBe(false);
  await internal.downloadUploads.cancel(upload.id, "fixture");
  internal.mobileIosTestflight.betaGroupAssignments.set("fixture", new Promise(() => {}));
  expect(await server.prepareDevelopmentRotation(() => true, async () => true)).toBe(false);
  internal.mobileIosTestflight.betaGroupAssignments.delete("fixture");
  let personalBusy = true, personalRunning = true;
  internal.personal = {
    get isIdleForDevelopmentRotation() { return !personalBusy; },
    pauseForDevelopmentRotation: () => { if (personalBusy) return false; personalRunning = false; return true; },
    start: () => { personalRunning = true; }, close: async () => {},
  };
  expect(await server.prepareDevelopmentRotation(() => true, async () => true)).toBe(false);
  personalBusy = false;
  expect(await server.prepareDevelopmentRotation(() => false, async () => true)).toBe(false);
  expect(await server.prepareDevelopmentRotation(() => true, async () => false)).toBe(false);
  expect(personalRunning).toBe(true);
  let prepared = false;
  for (let i = 0; i < 50 && !prepared; i++) { prepared = await server.prepareDevelopmentRotation(() => true, async () => true); if (!prepared) await new Promise((done) => setTimeout(done, 20)); }
  expect(prepared).toBe(true);
  expect(personalRunning).toBe(false);
  const health = await fetch(`${url}/healthz`);
  expect(health.status).toBe(200);
  expect(health.headers.get("x-bridge-dev-watcher-pid")).toBe(String(process.pid));
  expect((await fetch(`${url}/api/system/host-processes`)).status).toBe(503);
  server.cancelDevelopmentRotation();
  expect(personalRunning).toBe(true);
  expect((await fetch(`${url}/healthz`)).status).toBe(200);
});
