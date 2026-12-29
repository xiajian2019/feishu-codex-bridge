import { afterEach, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const supervisor = resolve(import.meta.dir, "../scripts/dev-api-supervisor.mjs");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no fixture port");
  await new Promise<void>((ok, fail) => server.close((error) => error ? fail(error) : ok()));
  return address.port;
}

async function until(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 30));
  }
}

async function fixture(maxReloads = 2) {
  const root = await mkdtemp(join(tmpdir(), "bridge-dev-supervisor-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dep = join(root, "dep.mjs"), busy = join(root, "busy"), unhealthy = join(root, "unhealthy"), silent = join(root, "silent");
  await writeFile(dep, "export const value = 0;\n");
  await writeFile(join(root, "entry.mjs"), `
import { createServer } from "node:http";
import { createReadStream, existsSync, writeSync } from "node:fs";
import { value } from "./dep.mjs";
const port = Number(process.argv[process.argv.indexOf("--web-port") + 1]);
const generation = process.env.FEISHU_CODEX_BRIDGE_DEV_WATCH_GENERATION;
const emit = (type) => writeSync(3, JSON.stringify({type, pid:process.pid, generation}) + "\\n");
const server = createServer((_req,res) => {res.statusCode=existsSync(${JSON.stringify(unhealthy)}) ? 503 : 200; res.setHeader("X-Bridge-Dev-Watcher-Pid",String(process.pid)); res.end("ok");});
const control = createReadStream("", {fd:4,autoClose:false}); let buffer="";
control.on("data", data => {buffer+=data.toString(); let i; while((i=buffer.indexOf("\\n"))>=0) {const line=buffer.slice(0,i);buffer=buffer.slice(i+1);try {const msg=JSON.parse(line);if(msg.type==="prepare" && msg.generation===generation && !existsSync(${JSON.stringify(silent)})) emit(existsSync(${JSON.stringify(busy)}) ? "busy" : "rotation-ready");}catch {}}});
server.listen(port,"127.0.0.1",()=>{emit("ready"); console.log("FIXTURE_READY", process.pid, value)});
process.once("SIGTERM",()=>{control.destroy();server.close(()=>emit("rotation-stopped"));});
`);
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [supervisor, "--", join(root, "entry.mjs"), "--web-port", String(port)], {
    cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env,
      FEISHU_CODEX_BRIDGE_DEV_MAX_RELOADS: String(maxReloads), FEISHU_CODEX_BRIDGE_DEV_HEALTH_INTERVAL_MS: "150",
      FEISHU_CODEX_BRIDGE_DEV_HEALTH_GRACE_MS: "300", FEISHU_CODEX_BRIDGE_DEV_HEALTH_FAILURES: "3",
      FEISHU_CODEX_BRIDGE_DEV_RETRY_MS: "300" },
  });
  let output = "";
  child.stdout?.on("data", (value) => { output += value.toString(); });
  child.stderr?.on("data", (value) => { output += value.toString(); });
  cleanups.push(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
      await Promise.race([new Promise<void>((done) => child.once("exit", () => done())), new Promise<void>((done) => setTimeout(done, 2_000))]);
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  });
  const pids = () => [...output.matchAll(/FIXTURE_READY (\d+)/g)].map((match) => Number(match[1]));
  await until(() => pids().length >= 1, "first API readiness");
  return { child, dep, busy, unhealthy, silent, pids, output: () => output };
}

it("rotates after the configured reloads only after the API reports it is safe", async () => {
  const f = await fixture();
  const original = f.pids()[0]!;
  await writeFile(f.busy, "busy");
  for (let value = 1; value <= 2; value++) {
    await writeFile(f.dep, `export const value = ${value};\n`);
    await until(() => f.pids().length >= value + 1, `reload ${value}`);
  }
  await until(() => f.output().includes("rotation deferred"), "busy deferral");
  expect(new Set(f.pids())).toEqual(new Set([original]));
  await rm(f.busy);
  await until(() => f.pids().some((pid) => pid !== original), "replacement watcher").catch((error) => { throw new Error(`${error.message}\n${f.output()}`); });
  expect(f.output()).toContain("rotating watcher PID");
}, 20_000);

it("restarts an unexpectedly exited watcher and preserves the supervisor", async () => {
  const f = await fixture();
  const oldPid = f.pids()[0]!;
  process.kill(oldPid, "SIGKILL");
  await until(() => f.pids().some((pid) => pid !== oldPid), "crash recovery");
  expect(f.child.exitCode).toBeNull();
  expect(f.output()).toContain("guarded replacement");
}, 20_000);

it("asks the API for a safe rotation after sustained health failures", async () => {
  const f = await fixture();
  const oldPid = f.pids()[0]!;
  await writeFile(f.busy, "busy");
  await writeFile(f.unhealthy, "unhealthy");
  await until(() => f.output().includes("health checks failed"), "health warning").catch((error) => { throw new Error(`${error.message}\n${f.output()}`); });
  await until(() => f.output().includes("rotation deferred"), "health restart deferral");
  expect(new Set(f.pids())).toEqual(new Set([oldPid]));
  await rm(f.unhealthy);
  await until(() => f.output().includes("health recovered"), "health recovery cancellation");
  await rm(f.busy);
  await new Promise((done) => setTimeout(done, 700));
  expect(new Set(f.pids())).toEqual(new Set([oldPid]));
  await writeFile(f.unhealthy, "unhealthy again");
  await until(() => f.pids().some((pid) => pid !== oldPid), "safe health recovery");
  await rm(f.unhealthy);
}, 20_000);

it("does not force-kill an unresponsive watcher without its safe-shutdown acknowledgement", async () => {
  const f = await fixture();
  const oldPid = f.pids()[0]!;
  await writeFile(f.silent, "silent");
  await writeFile(f.unhealthy, "unhealthy");
  await until(() => f.output().includes("did not confirm a safe restart"), "unresponsive safety fallback");
  expect(new Set(f.pids())).toEqual(new Set([oldPid]));
  await rm(f.unhealthy);
  await until(() => f.output().includes("health recovered"), "health recovery");
  await rm(f.silent);
}, 20_000);

it("backs off repeated unexpected watcher exits", async () => {
  const f = await fixture();
  const first = f.pids()[0]!;
  process.kill(first, "SIGKILL");
  await until(() => f.pids().some((pid) => pid !== first), "first replacement");
  const second = f.pids().find((pid) => pid !== first)!;
  process.kill(second, "SIGKILL");
  await until(() => f.pids().some((pid) => pid !== first && pid !== second), "second replacement", 10_000);
  expect(f.output()).toContain("in 1000ms");
  expect(f.output()).toContain("in 2000ms");
}, 20_000);

it("keeps a failed-to-compile watcher alive until the source is fixed", async () => {
  const f = await fixture(100);
  const first = f.pids()[0]!;
  await writeFile(f.dep, "export const = ;\n");
  await until(() => f.output().includes("API is not ready"), "syntax error wait");
  expect(new Set(f.pids())).toEqual(new Set([first]));
  await writeFile(f.dep, "export const value = 1;\n");
  await until(() => f.pids().length >= 2, "reload after syntax fix");
  expect(new Set(f.pids())).toEqual(new Set([first]));
}, 20_000);
