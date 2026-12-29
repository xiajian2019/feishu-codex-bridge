import { afterEach, expect, it, mock } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../src/db.js";
import { HostProcessError } from "../src/host-processes.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it("requires pairing for snapshots, details and the deep link and disables caching", async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-host-http-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const webRoot = join(root, "web"); mkdirSync(webRoot);
  writeFileSync(join(webRoot, "index.html"), "<html>host page __BRIDGE_ACTION_TOKEN__</html>");
  const db = new StateDatabase(join(root, "bridge.db")); cleanup.push(() => db.close());
  const auth = new WebPairingAuth({ db });
  const snapshot = mock(async () => ({ sampledAt: "test", processes: [] } as never));
  const detail = mock(async (pid: number, started: string) => {
    if (pid !== 20 || started !== "start") throw new HostProcessError("进程已退出", 404);
    return { process: { pid }, cwd: "/fixture" } as never;
  });
  const server = new DashboardServer({ db, auth, webRoot, host: "127.0.0.1", port: 0, modes: [], hostProcessMonitor: { snapshot, detail } });
  cleanup.push(() => server.stop());
  const url = await server.start();
  expect((await fetch(`${url}/api/system/host-processes`)).status).toBe(401);
  expect((await fetch(`${url}/api/system/host-processes/20?started=start`)).status).toBe(401);
  expect((await fetch(`${url}/system-management/host-processes`)).status).toBe(401);
  expect(snapshot).not.toHaveBeenCalled();
  const pairing = auth.startPairing();
  const request = { headers: { "user-agent": "fixture" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  const token = auth.claimPairing(request, pairing.code);
  const headers = { Cookie: `bridge_session=${token}` };
  const result = await fetch(`${url}/api/system/host-processes`, { headers });
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toMatchObject({ sampledAt: "test" });
  const selected = await fetch(`${url}/api/system/host-processes/20?started=start`, { headers });
  expect(selected.status).toBe(200);
  expect(selected.headers.get("cache-control")).toBe("no-store");
  expect(await selected.json()).toMatchObject({ process: { pid: 20 } });
  expect((await fetch(`${url}/api/system/host-processes/21?started=start`, { headers })).status).toBe(404);
  expect((await fetch(`${url}/system-management/host-processes`, { headers })).status).toBe(200);
});

it("cancels an in-flight collection when the client leaves", async () => {
  const db = new StateDatabase(":memory:"); cleanup.push(() => db.close());
  const auth = new WebPairingAuth({ db, allowLocalRequests: true });
  let started!: () => void;
  let cancelled!: () => void;
  const didStart = new Promise<void>((resolve) => { started = resolve; });
  const didCancel = new Promise<void>((resolve) => { cancelled = resolve; });
  const snapshot = async (signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
    started();
    signal?.addEventListener("abort", () => { cancelled(); reject(new DOMException("aborted", "AbortError")); }, { once: true });
  });
  const server = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [],
    hostProcessMonitor: { snapshot, detail: async () => { throw new Error("unused"); } },
    cleanupExpiredStagedAttachments: false });
  cleanup.push(() => server.stop());
  const url = await server.start();
  const controller = new AbortController();
  const request = fetch(`${url}/api/system/host-processes`, { signal: controller.signal }).catch(() => null);
  await didStart;
  controller.abort();
  await didCancel;
  await request;
});


it("requires pairing, action token and same origin to terminate a process", async () => {
  const db = new StateDatabase(":memory:"); cleanup.push(() => db.close());
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  const actions: Array<{ pid: number; identity: string }> = [];
  const terminate = mock(async (pid: number, identity: string, isAuthorized: () => boolean) => {
    if (!isAuthorized()) throw new HostProcessError("设备授权已失效。", 401);
    actions.push({ pid, identity });
    return { status: "signal-sent" as const };
  });
  const server = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [],
    hostProcessMonitor: { snapshot: async () => ({} as never), detail: async () => ({} as never), terminate },
    cleanupExpiredStagedAttachments: false });
  cleanup.push(() => server.stop());
  const url = await server.start();
  const path = "/api/system/host-processes/20/terminate";
  expect((await fetch(url + path, { method: "POST", body: "{}" })).status).toBe(401);
  const pairing = auth.startPairing();
  const paired = await fetch(url + "/api/auth/pairing/claim", { method: "POST", headers: { Origin: url, "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing.code }) });
  const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
  const { actionToken } = await (await fetch(url + "/api/session", { headers: { Cookie: cookie } })).json() as { actionToken: string };
  const headers = { Cookie: cookie, Origin: url, "Content-Type": "application/json", "X-Bridge-Action-Token": actionToken };
  expect((await fetch(url + path, { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status).toBe(403);
  expect((await fetch(url + path, { method: "POST", headers: { ...headers, Origin: "https://foreign.example" }, body: "{}" })).status).toBe(403);
  expect((await fetch(url + path, { method: "POST", headers, body: "{}" })).status).toBe(400);
  expect(actions).toEqual([]);
  const response = await fetch(url + path, { method: "POST", headers, body: JSON.stringify({ identity: "fixture" }) });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ status: "signal-sent" });
  expect(actions).toEqual([{ pid: 20, identity: "fixture" }]);
  auth.revokeAll();
  expect((await fetch(url + path, { method: "POST", headers, body: "{}" })).status).toBe(401);
  expect(terminate).toHaveBeenCalledTimes(1);
});
