import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

const ROLE = "FEISHU_CODEX_BRIDGE_DEV_WATCH_CHILD";
const MANAGER_PID = "FEISHU_CODEX_BRIDGE_DEV_WATCH_MANAGER_PID";
const GENERATION = "FEISHU_CODEX_BRIDGE_DEV_WATCH_GENERATION";
const INSTANCE = "FEISHU_CODEX_BRIDGE_DEV_WATCH_INSTANCE";
const EVENT_FD = 3;
const CONTROL_FD = 4;

// Bun loads this same file before every watched execution, including syntax
// errors in the entry point. The pipe is private to this watcher and manager.
function preload() {
  const generation = randomUUID();
  process.env[GENERATION] = generation;
  try { writeSync(EVENT_FD, `${JSON.stringify({ type: "watch", generation, pid: process.pid })}\n`); }
  catch { /* No manager means no automatic rotation. */ }
  const parent = Number(process.env[MANAGER_PID]);
  if (Number.isSafeInteger(parent) && parent > 1) {
    const timer = setInterval(() => {
      if (process.ppid !== parent) {
        const handler = globalThis[Symbol.for("feishu-codex-bridge.dev-watch-manager-lost")];
        if (typeof handler === "function") handler();
        else console.error("[dev-api-watch] supervisor exited; no safe shutdown handler is available");
      }
    }, 5_000);
    timer.unref?.();
  }
}

function integerSetting(name, fallback, minimum, maximum) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function portFromArgs(args) {
  const index = args.indexOf("--web-port");
  const value = index < 0 ? 17310 : Number(args[index + 1]);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error("invalid --web-port");
  return value;
}

function probe(port, expectedPid, timeoutMs) {
  return new Promise((resolve) => {
    const req = request({ hostname: "127.0.0.1", port, path: "/healthz", method: "GET", timeout: timeoutMs,
      headers: { connection: "close" } }, (res) => {
      const matches = res.statusCode === 200 && res.headers["x-bridge-dev-watcher-pid"] === String(expectedPid);
      res.resume();
      resolve(matches);
    });
    req.once("timeout", () => req.destroy());
    req.once("error", () => resolve(false));
    req.end();
  });
}

async function supervise() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  if (!args.length) throw new Error("usage: bun scripts/dev-api-supervisor.mjs -- <entry> [args...]");
  const port = portFromArgs(args);
  const maxReloads = integerSetting("FEISHU_CODEX_BRIDGE_DEV_MAX_RELOADS", 100, 1, 100_000);
  const healthMs = integerSetting("FEISHU_CODEX_BRIDGE_DEV_HEALTH_INTERVAL_MS", 5_000, 100, 60_000);
  const graceMs = integerSetting("FEISHU_CODEX_BRIDGE_DEV_HEALTH_GRACE_MS", 30_000, 100, 300_000);
  const healthFailuresMax = integerSetting("FEISHU_CODEX_BRIDGE_DEV_HEALTH_FAILURES", 6, 1, 100);
  const retryMs = integerSetting("FEISHU_CODEX_BRIDGE_DEV_RETRY_MS", 10_000, 100, 300_000);
  const self = fileURLToPath(import.meta.url);
  let child = null;
  let generation = "";
  let starts = 0;
  let reloads = 0;
  let ready = false;
  let awaiting = false;
  let requestAt = 0;
  let pendingReason = "";
  let stopping = false;
  let rotating = false;
  let crashStreak = 0;
  let healthySince = 0;
  let startedAt = 0;
  let failedHealth = 0;
  let lastUnreadyLog = 0;
  let checkingHealth = false;
  let spawnTimer;
  let eventsBuffer = "";
  const instance = `dev-watch-${randomUUID()}`;
  const log = (message) => console.log(`[dev-api-watch] ${message}`);

  const askForRotation = () => {
    if (!child || !ready || !generation || awaiting || stopping || rotating || !pendingReason) return;
    if (Date.now() - requestAt < retryMs) return;
    const control = child.stdio[CONTROL_FD];
    if (!control || control.destroyed) return;
    awaiting = true;
    requestAt = Date.now();
    try { control.write(`${JSON.stringify({ type: "prepare", generation })}\n`); }
    catch { awaiting = false; }
  };

  const onEvent = (event, owned) => {
    if (owned !== child || event.pid !== owned.pid || typeof event.generation !== "string") return;
    if (event.type === "watch") {
      generation = event.generation;
      if (starts++ > 0) reloads++;
      try {
        owned.stdio[CONTROL_FD]?.write(`${JSON.stringify({ type: "startup", generation, guarded: true })}\n`);
      } catch { /* The child will fail closed if it cannot receive its startup mode. */ }
      ready = false;
      awaiting = false;
      healthySince = 0;
      failedHealth = 0;
      startedAt = Date.now();
      if (reloads >= maxReloads && pendingReason !== "reload limit") {
        pendingReason = "reload limit";
        log(`${reloads} reloads reached; waiting for a safe rotation`);
      }
      return;
    }
    if (event.generation !== generation) return;
    if (event.type === "ready") {
      ready = true;
      failedHealth = 0;
      startedAt = Date.now();
      askForRotation();
    } else if (event.type === "blocked") {
      log(`guarded startup deferred: ${typeof event.reason === "string" ? event.reason.slice(0, 120) : "shared work"}`);
    } else if (event.type === "busy") {
      awaiting = false;
      log(`rotation deferred: ${typeof event.reason === "string" ? event.reason.slice(0, 120) : "active work"}`);
    } else if (event.type === "rotation-ready" && pendingReason && awaiting && !rotating) {
      awaiting = false;
      rotating = true;
      log(`rotating watcher PID ${owned.pid} (${pendingReason})`);
      try { owned.kill("SIGTERM"); } catch { /* exit handler owns the next start */ }
    } else if (event.type === "rotation-stopped" && rotating) {
      // Bun's watch loop can survive SIGTERM after application handlers finish.
      // Only force the watcher out after the app has confirmed clean shutdown.
      setTimeout(() => {
        if (owned === child && owned.exitCode === null && owned.signalCode === null) {
          try { owned.kill("SIGKILL"); } catch { /* already exited */ }
        }
      }, 250);
    }
  };

  const launch = () => {
    if (stopping) return;
    starts = 0; reloads = 0; generation = ""; ready = false; awaiting = false;
    pendingReason = ""; rotating = false; startedAt = Date.now(); failedHealth = 0;
    healthySince = 0; requestAt = 0; eventsBuffer = "";
    const owned = spawn(process.execPath, ["--watch", "--preload", self, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, [ROLE]: "1", [MANAGER_PID]: String(process.pid), [INSTANCE]: instance },
      stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"],
    });
    child = owned;
    log(`started watcher PID ${owned.pid ?? "unknown"}; rotation threshold ${maxReloads}`);
    owned.stdio[EVENT_FD]?.on("data", (chunk) => {
      eventsBuffer += chunk.toString("utf8");
      if (eventsBuffer.length > 65_536) eventsBuffer = "";
      let newline;
      while ((newline = eventsBuffer.indexOf("\n")) >= 0) {
        const line = eventsBuffer.slice(0, newline);
        eventsBuffer = eventsBuffer.slice(newline + 1);
        try { onEvent(JSON.parse(line), owned); } catch { /* ignore malformed watcher messages */ }
      }
    });
    owned.stdio[EVENT_FD]?.on("error", () => {});
    owned.stdio[CONTROL_FD]?.on("error", () => { awaiting = false; });
    owned.once("error", (error) => log(`watcher error: ${error.message}`));
    owned.once("exit", (code, signal) => {
      if (owned !== child) return;
      child = null;
      const wasRotation = rotating;
      rotating = false;
      if (stopping) return;
      if (wasRotation) crashStreak = 0;
      else crashStreak++;
      const delay = wasRotation ? 250 : Math.min(30_000, 1_000 * 2 ** Math.min(crashStreak - 1, 5));
      log(`watcher exited (code=${code ?? "null"}, signal=${signal ?? "none"}); starting a guarded replacement in ${delay}ms`);
      spawnTimer = setTimeout(launch, delay);
    });
  };

  const tick = async () => {
    if (!child || stopping) return;
    if (awaiting && Date.now() - requestAt >= retryMs) {
      awaiting = false;
      log("watcher did not confirm a safe restart; leaving it running");
    }
    askForRotation();
    if (checkingHealth) return;
    checkingHealth = true;
    const owned = child;
    try {
      const ok = await probe(port, owned.pid, Math.min(healthMs, 2_000));
      if (owned !== child || stopping) return;
      if (ok) {
        failedHealth = 0;
        if (pendingReason === "health check failed" && !rotating) {
          pendingReason = "";
          awaiting = false;
          try { owned.stdio[CONTROL_FD]?.write(`${JSON.stringify({ type: "cancel", generation })}\n`); }
          catch { /* The child will release a pending drain on timeout. */ }
          log("API health recovered; cancelled the pending health restart");
        }
        if (!healthySince) healthySince = Date.now();
        if (Date.now() - healthySince >= 30_000) crashStreak = 0;
      } else {
        healthySince = 0;
        if (Date.now() - startedAt >= graceMs) failedHealth++;
        if (ready && failedHealth >= healthFailuresMax && !pendingReason) {
          pendingReason = "health check failed";
          log("API health checks failed; requesting a safe restart");
        } else if (!ready && Date.now() - startedAt >= graceMs && Date.now() - lastUnreadyLog >= 60_000) {
          lastUnreadyLog = Date.now();
          log("API is not ready; preserving the watcher while it waits for a code fix or shared work to finish");
        }
      }
      askForRotation();
    } finally { checkingHealth = false; }
  };

  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    if (spawnTimer) clearTimeout(spawnTimer);
    clearInterval(timer);
    if (child) {
      try { child.kill(signal); } catch { /* already exited */ }
    }
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  const timer = setInterval(() => { void tick().catch((error) => log(`health check error: ${error.message}`)); }, healthMs);
  launch();
}

if (process.env[ROLE] === "1") preload();
else supervise().catch((error) => { console.error(`[dev-api-watch] ${error.message}`); process.exitCode = 1; });
