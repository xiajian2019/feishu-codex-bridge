import { afterEach, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StateDatabase } from "../src/db.js";

const repository = resolve(import.meta.dir, "..");
const supervisor = join(repository, "scripts/dev-api-supervisor.mjs");
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture port");
  await new Promise<void>((ok, fail) => server.close((error) => error ? fail(error) : ok()));
  return address.port;
}
async function until(predicate: () => boolean | Promise<boolean>, label: string, output: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}\n${output()}`);
    await new Promise((done) => setTimeout(done, 75));
  }
}
async function apiPid(port: number): Promise<number | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
    return response.ok ? Number(response.headers.get("x-bridge-dev-watcher-pid")) || null : null;
  } catch { return null; }
}
async function fixture(maxReloads: number) {
  const root = await mkdtemp(join(tmpdir(), "bridge-dev-real-api-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await cp(join(repository, "src"), join(root, "src"), { recursive: true });
  await mkdir(join(root, "scripts"));
  await cp(join(repository, "scripts/aamp-command-patch.mjs"), join(root, "scripts/aamp-command-patch.mjs"));
  // The isolated API must never launch the user's actual Codex worker.
  await writeFile(join(root, "src/codex-worker.ts"), `import { existsSync } from "node:fs";
export function buildCodexEnvironment(_config: unknown, inherited = process.env) { return inherited; }
if (import.meta.main) {
  const timer = setInterval(() => { if (existsSync(${JSON.stringify(join(root, "allow-worker-finish"))})) {
    console.log(JSON.stringify({type:"worker.finished",result:{status:"succeeded",finalResponse:"fixture done"}}));
    clearInterval(timer); } }, 50);
}
`);
  await symlink(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  const path = join(root, "bridge.db"), db = new StateDatabase(path);
  cleanup.push(() => db.close());
  db.createProject({ name: "fixture", path: root });
  const config = { execution: { mode: "feishu-sqlite-codex" }, aamp: { enabled: false },
    lark: { profile: "fixture", tasklistGuid: "fixture", projectFieldGuid: "project", modeFieldGuid: "mode" },
    codex: { cliPath: "/bin/false", env: {} }, projects: {},
    modes: { read: { optionGuid: "read", sandboxMode: "read-only" } } };
  await writeFile(join(root, "config.json"), JSON.stringify(config));
  const watched = join(root, "watched.ts");
  await writeFile(watched, "export const value = 0;\n");
  await writeFile(join(root, "entry.ts"), 'import "./watched.ts"; import { main } from "./src/main.ts"; console.log("FIXTURE_INSTANCE", process.env.FEISHU_CODEX_BRIDGE_DEV_WATCH_INSTANCE); await main();\n');
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [supervisor, "--", join(root, "entry.ts"), "--web-only", "--web-port", String(port),
    "--config", join(root, "config.json"), "--db", path, "--once"], {
    cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env,
      FEISHU_CODEX_BRIDGE_INSTALL_ROOT: root, FEISHU_CODEX_BRIDGE_LAN_BIND: "0",
      FEISHU_CODEX_BRIDGE_DEV_MAX_RELOADS: String(maxReloads), FEISHU_CODEX_BRIDGE_DEV_HEALTH_INTERVAL_MS: "200",
      FEISHU_CODEX_BRIDGE_DEV_HEALTH_GRACE_MS: "1000", FEISHU_CODEX_BRIDGE_DEV_HEALTH_FAILURES: "3",
      FEISHU_CODEX_BRIDGE_DEV_RETRY_MS: "300" },
  });
  let output = "";
  child.stdout?.on("data", (value) => { output += value.toString(); });
  child.stderr?.on("data", (value) => { output += value.toString(); });
  cleanup.push(async () => {
    if (!child.pid) return;
    // The supervisor may already be dead; its isolated process group can still contain the fixture watcher.
    try { process.kill(-child.pid, "SIGTERM"); } catch { return; }
    await new Promise((done) => setTimeout(done, 250));
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
  });
  const getOutput = () => output;
  await until(async () => (await apiPid(port)) !== null, "real fixture API", getOutput);
  return { root, db, child, port, watched, output: getOutput };
}

it("rotates a real isolated Bridge API after a reload and restores its health", async () => {
  const f = await fixture(1);
  const first = await apiPid(f.port);
  await writeFile(f.watched, "export const value = 1;\n");
  await until(async () => { const next = await apiPid(f.port); return Boolean(next && next !== first); }, "safe API rotation", f.output, 20_000);
  expect(f.output()).toContain("rotating watcher PID");
  expect(f.child.exitCode).toBeNull();
}, 30_000);

it("waits for its recovered queued task to finish before rotating", async () => {
  const f = await fixture(1);
  const first = await apiPid(f.port);
  const owner = /FIXTURE_INSTANCE (dev-watch-[0-9a-f-]+)/i.exec(f.output())?.[1];
  if (!first || !owner) throw new Error(`missing fixture owner\n${f.output()}`);
  const task = { taskGuid: "owned-task", summary: "fixture", description: "fixture", projectKey: "fixture", mode: "read",
    repo: f.root, sandboxMode: "read-only" as const, inputHash: "owned", completed: false, origin: "web" as const,
    input: { projectKey: "fixture", mode: "read", summary: "fixture", description: "fixture" } };
  const run = f.db.claimRun({ task, inputText: JSON.stringify(task.input), promptText: "fixture", serviceInstanceId: owner })!;
  await writeFile(f.watched, "export const value = 1;\n");
  await until(() => f.db.getRun(run.runId)?.state === "RUNNING", "owned worker start", f.output, 15_000);
  await until(() => f.output().includes("rotation deferred"), "rotation deferral during task", f.output, 10_000);
  expect(await apiPid(f.port)).toBe(first);
  expect(f.db.getRun(run.runId)?.state).toBe("RUNNING");
  await writeFile(join(f.root, "allow-worker-finish"), "ok");
  await until(() => f.db.getRun(run.runId)?.state === "WAITING_REVIEW", "owned worker completion", f.output, 10_000);
  await until(async () => { const next = await apiPid(f.port); return Boolean(next && next !== first); }, "rotation after task", f.output, 15_000);
}, 40_000);

it("does not recover another instance's running Task Desk or History work after a crash", async () => {
  const f = await fixture(100);
  const first = await apiPid(f.port);
  if (!first) throw new Error("fixture API has no watcher PID");
  const task = { taskGuid: "foreign-task", summary: "fixture", description: "fixture", projectKey: "fixture", mode: "read",
    repo: f.root, sandboxMode: "read-only" as const, inputHash: "foreign", completed: false, origin: "web" as const,
    input: { projectKey: "fixture", mode: "read", summary: "fixture", description: "fixture" } };
  const run = f.db.claimRun({ task, inputText: JSON.stringify(task.input), promptText: "fixture" })!;
  f.db.markRunRunning(run.runId, process.pid, "other-instance");
  const history = { runId: "foreign-history", homeId: "home", threadId: "thread", requestFingerprint: "fixture",
    turnIndex: 0, attachments: [], createdAt: Date.now(), updatedAt: Date.now(), state: "running" as const, cursor: 0 };
  f.db.createCodexHistoryRun(history);
  process.kill(first, "SIGKILL");
  await until(() => f.output().includes("guarded startup deferred"), "shared work deferral", f.output, 15_000);
  expect(f.db.getRun(run.runId)?.state).toBe("RUNNING");
  expect(f.db.listCodexHistoryRuns(10).find((item) => item.runId === history.runId)?.state).toBe("running");
  f.db.finishRun(run.runId, { status: "succeeded" });
  f.db.saveCodexHistoryRun({ ...history, state: "completed" });
  await until(async () => { const next = await apiPid(f.port); return Boolean(next && next !== first); }, "API recovery after shared work", f.output, 15_000);
  expect(f.db.getRun(run.runId)?.state).toBe("WAITING_REVIEW");
}, 35_000);

it("waits for active work before an orphaned watcher exits after supervisor loss", async () => {
  const f = await fixture(100);
  const watcher = await apiPid(f.port);
  if (!watcher || !f.child.pid) throw new Error("fixture watcher not ready");
  const base = `http://127.0.0.1:${f.port}`;
  const session = await (await fetch(`${base}/api/session`)).json() as { actionToken: string };
  const created = await fetch(`${base}/api/tasks`, { method: "POST", headers: { "content-type": "application/json",
    "x-bridge-action-token": session.actionToken, origin: base },
    body: JSON.stringify({ projectKey: "fixture", mode: "read", description: "fixture task" }) });
  expect(created.status).toBe(201);
  await until(() => f.db.listTrackedTasks().some((task) => task.state === "RUNNING"), "fixture task start", f.output, 10_000);
  const task = f.db.listTrackedTasks().find((item) => item.state === "RUNNING")!;
  process.kill(f.child.pid, "SIGKILL");
  await new Promise((done) => setTimeout(done, 1_000));
  expect(await apiPid(f.port)).toBe(watcher);
  expect(f.db.getTask(task.task_guid)?.state).toBe("RUNNING");
  await writeFile(join(f.root, "allow-worker-finish"), "ok");
  await until(() => f.db.getTask(task.task_guid)?.state === "WAITING_REVIEW", "fixture task completion", f.output, 10_000);
  await until(async () => (await apiPid(f.port)) === null, "idle watcher exit after supervisor loss", f.output, 12_000);
}, 35_000);
