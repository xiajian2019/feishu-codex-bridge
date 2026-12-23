import { afterEach, expect, it } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import { StateDatabase } from "../src/db.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";
import { sharedSpaceIceServers } from "../src/shared-space-hub.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(allowLocalRequests = false, withTmux = false) {
  const root = await mkdtemp(join(tmpdir(), "bridge-shared-space-http-"));
  const dbPath = join(root, "bridge.db");
  let db = new StateDatabase(dbPath);
  let auth = new WebPairingAuth({ db, allowLocalRequests });
  const session = { id: "$41", name: "fixture", cwd: root, createdAt: 41, windows: 1, attachedClients: 0 };
  const tmuxDashboard = withTmux ? new TmuxDashboardApi({ db, attachmentDirectory: join(root, "composer"), operations: {
    listSessions: async () => [session], findSession: async (id) => id === session.id ? session : null,
    createSession: async () => session, killSession: async () => {},
  } }) : undefined;
  let server = new DashboardServer({ db, auth, tmuxDashboard, databasePath: dbPath, sharedSpaceDirectory: join(root, "space"), host: "127.0.0.1", port: 0, modes: [], cleanupExpiredStagedAttachments: false });
  let base = await server.start();
  const sockets: WebSocket[] = [];
  const paired: Array<{ id: string; cookie: string; actionToken: string }> = [];
  cleanups.push(async () => {
    for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await server.stop(); db.close(); await rm(root, { recursive: true, force: true });
  });
  async function pair() {
    const remote = { headers: {}, socket: { remoteAddress: "203.0.113.1" } } as IncomingMessage;
    const cookie = `bridge_session=${auth.claimPairing(remote, auth.startPairing().code)}`;
    const id = auth.currentDeviceId({ headers: { cookie } } as IncomingMessage)!;
    const response = await fetch(base + "/api/session", { headers: { Cookie: cookie } });
    const { actionToken } = await response.json() as { actionToken: string };
    const device = { id, cookie, actionToken };
    paired.push(device);
    return device;
  }
  function headers(device: Awaited<ReturnType<typeof pair>>, json = true) {
    return { Cookie: device.cookie, Origin: base, "X-Bridge-Action-Token": device.actionToken, ...(json ? { "Content-Type": "application/json" } : {}) };
  }
  function request(device: Awaited<ReturnType<typeof pair>>, path: string, options: RequestInit = {}) {
    return fetch(base + path, { ...options, headers: { ...headers(device, typeof options.body === "string"), ...(options.headers ?? {}) } });
  }
  async function restart() {
    await server.stop(); db.close();
    db = new StateDatabase(dbPath); auth = new WebPairingAuth({ db, allowLocalRequests });
    server = new DashboardServer({ db, auth, databasePath: dbPath, sharedSpaceDirectory: join(root, "space"), host: "127.0.0.1", port: 0, modes: [], cleanupExpiredStagedAttachments: false });
    base = await server.start();
    for (const device of paired) {
      const response = await fetch(base + "/api/session", { headers: { Cookie: device.cookie } });
      device.actionToken = (await response.json() as { actionToken: string }).actionToken;
    }
  }
  async function socket(device: Awaited<ReturnType<typeof pair>>) {
    const ws = new WebSocket(base.replace("http:", "ws:") + "/shared-space/stream", { headers: { Cookie: device.cookie, Origin: base } });
    sockets.push(ws);
    const messages: Array<Record<string, unknown>> = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString()) as Record<string, unknown>));
    await once(ws, "open");
    await waitFor(() => messages.some((message) => message.type === "welcome"));
    return { ws, messages, peerId: String(messages.find((message) => message.type === "welcome")!.peerId) };
  }
  return { root, pair, request, restart, socket, get base() { return base; }, get db() { return db; }, get auth() { return auth; } };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for shared-space event");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it("keeps offline messages and resumable attachments across a Bridge restart, with device-scoped access", async () => {
  const f = await fixture();
  const a = await f.pair(), b = await f.pair(), c = await f.pair();
  const upload = randomUUID(), messageId = randomUUID();
  const data = Buffer.from("shared-space-attachment");
  const createUpload = () => f.request(a, "/api/shared-space/uploads", { method: "POST", body: JSON.stringify({ id: upload, name: "test.png", mime: "image/png", size: data.length }) });
  expect((await createUpload()).status).toBe(200);
  expect((await f.request(a, `/api/shared-space/uploads/${upload}?offset=0`, { method: "PUT", body: data.subarray(0, 8) })).status).toBe(200);
  expect((await f.request(c, `/api/shared-space/uploads/${upload}`)).status).toBe(404);
  await f.restart();
  expect(((await (await f.request(a, `/api/shared-space/uploads/${upload}`)).json()) as { offset: number }).offset).toBe(8);
  expect((await f.request(a, `/api/shared-space/uploads/${upload}?offset=0`, { method: "PUT", body: data.subarray(0, 8) })).status).toBe(409);
  expect((await f.request(a, `/api/shared-space/uploads/${upload}?offset=8`, { method: "PUT", body: data.subarray(8) })).status).toBe(200);
  expect((await f.request(a, `/api/shared-space/uploads/${upload}/complete`, { method: "POST", body: "{}" })).status).toBe(200);
  const send = () => f.request(a, "/api/shared-space/messages", { method: "POST", body: JSON.stringify({ id: messageId, recipientId: b.id, text: "offline", attachmentId: upload }) });
  expect((await send()).status).toBe(201);
  expect((await send()).status).toBe(201);
  const unread = await (await f.request(b, "/api/shared-space/messages")).json() as { messages: Array<{ id: string; delivery: { delivered: number } }> };
  expect(unread.messages.map((message) => message.id)).toEqual([messageId]);
  expect(unread.messages[0]?.delivery.delivered).toBe(0);
  const proof = await (await f.request(b, `/api/shared-space/messages/${messageId}/proof`)).json() as { message: { textSha256: string; text?: string } };
  expect(proof.message.textSha256).toBe(createHash("sha256").update("offline").digest("hex"));
  expect(proof.message.text).toBeUndefined();
  expect((await f.request(c, `/api/shared-space/messages/${messageId}/proof`)).status).toBe(404);
  expect((await f.request(c, `/api/shared-space/messages/${messageId}/content`)).status).toBe(404);
  expect(Buffer.from(await (await f.request(b, `/api/shared-space/messages/${messageId}/content`)).arrayBuffer())).toEqual(data);
  expect((await f.request(b, "/api/shared-space/receipts", { method: "POST", body: JSON.stringify({ ids: [messageId] }) })).status).toBe(200);
  const sent = await (await f.request(a, "/api/shared-space/messages")).json() as { messages: Array<{ delivery: { total: number; delivered: number } }> };
  expect(sent.messages[0]?.delivery).toEqual({ total: 1, delivered: 1 });
  const forbidden = await fetch(f.base + "/api/shared-space/messages", { method: "POST", headers: { "Content-Type": "application/json", Cookie: a.cookie, Origin: f.base }, body: "{}" });
  expect(forbidden.status).toBe(403);
}, 20_000);

it("resolves existing shared attachments for the exact Session without uploading or copying them", async () => {
  const f = await fixture(false, true);
  const a = await f.pair(), b = await f.pair(), c = await f.pair();
  const upload = randomUUID(), messageId = randomUUID();
  const data = Buffer.from("existing-image-bytes");
  expect((await f.request(a, "/api/shared-space/uploads", { method: "POST", body: JSON.stringify({ id: upload, name: "same.png", mime: "image/png", size: data.length }) })).status).toBe(200);
  expect((await f.request(a, `/api/shared-space/uploads/${upload}?offset=0`, { method: "PUT", body: data })).status).toBe(200);
  expect((await f.request(a, `/api/shared-space/uploads/${upload}/complete`, { method: "POST", body: "{}" })).status).toBe(200);
  expect((await f.request(a, "/api/shared-space/messages", { method: "POST", body: JSON.stringify({ id: messageId, recipientId: b.id, text: "image", attachmentId: upload }) })).status).toBe(201);
  const resolve = (device: typeof b, sessionCreatedAt = 41) => f.request(device, "/api/shared-space/composer/resolve", { method: "POST", body: JSON.stringify({ sessionId: "$41", sessionCreatedAt, ids: [messageId] }) });
  expect((await resolve(b, 42)).status).toBe(409);
  expect((await resolve(c)).status).toBe(404);
  const result = await resolve(b);
  expect(result.status).toBe(200);
  const body = await result.json() as { assets: Array<{ messageId: string; path: string; name: string }> };
  const original = join(f.root, "space", `${upload}.blob`);
  expect(body.assets).toEqual([{ messageId, path: original, name: "same.png", contentType: "image/png", sizeBytes: data.length }]);
  expect(await readFile(body.assets[0]!.path)).toEqual(data);
  expect(await readdir(join(f.root, "space"))).toEqual([`${upload}.blob`]);
  const retainedResponse = await f.request(b, "/api/shared-space/composer/resolve", { method: "POST", body: JSON.stringify({ sessionId: "$41", sessionCreatedAt: 41, ids: [messageId], retainForSchedule: true }) });
  expect(retainedResponse.status).toBe(200);
  const retained = await retainedResponse.json() as { assets: Array<{ path: string }> };
  expect(retained.assets[0]!.path).not.toBe(original);
  expect(await readFile(retained.assets[0]!.path)).toEqual(data);
  await writeFile(original, Buffer.alloc(data.length));
  expect(await readFile(retained.assets[0]!.path)).toEqual(data);
  expect((await resolve(b)).status).toBe(409);
  const forbidden = await fetch(f.base + "/api/shared-space/composer/resolve", { method: "POST", headers: { "Content-Type": "application/json", Cookie: b.cookie, Origin: f.base }, body: "{}" });
  expect(forbidden.status).toBe(403);
}, 20_000);

it("edits shared text and hides messages only for the current device", async () => {
  const f = await fixture();
  const a = await f.pair(), b = await f.pair(), c = await f.pair();
  const id = randomUUID();
  const body = { id, recipientId: b.id, text: "original", attachmentId: null };
  expect((await f.request(a, "/api/shared-space/messages", { method: "POST", body: JSON.stringify(body) })).status).toBe(201);
  const peerA = await f.socket(a), peerB = await f.socket(b), peerC = await f.socket(c);
  const edit = (device: typeof a, text: string, revision: number) => f.request(device, `/api/shared-space/messages/${id}`, {
    method: "PATCH", body: JSON.stringify({ text, revision }),
  });
  expect((await edit(c, "forbidden", 0)).status).toBe(404);
  expect((await edit(b, "edited by receiver", 0)).status).toBe(200);
  await waitFor(() => peerA.messages.some((message) => message.type === "message" && message.id === id));
  expect(peerC.messages.some((message) => message.type === "message" && message.id === id)).toBe(false);
  expect((await edit(a, "stale", 0)).status).toBe(409);
  expect((await edit(a, "", 1)).status).toBe(400);
  expect((await edit(a, "a".repeat(65_537), 1)).status).toBe(400);
  const proof = await (await f.request(a, `/api/shared-space/messages/${id}/proof`)).json() as { message: { textSha256: string; revision: number } };
  expect(proof.message.textSha256).toBe(createHash("sha256").update("edited by receiver").digest("hex"));
  expect(proof.message.revision).toBe(1);
  expect((await f.request(a, "/api/shared-space/messages", { method: "POST", body: JSON.stringify(body) })).status).toBe(201);
  const eventCountA = peerA.messages.length, eventCountB = peerB.messages.length;
  const hide = (device: typeof a, hidden: boolean) => f.request(device, `/api/shared-space/messages/${id}/visibility`, {
    method: "PUT", body: JSON.stringify({ hidden }),
  });
  expect((await hide(c, true)).status).toBe(404);
  expect((await hide(b, true)).status).toBe(200);
  await waitFor(() => peerB.messages.slice(eventCountB).some((message) => message.type === "message" && message.id === id));
  expect(peerA.messages.slice(eventCountA).some((message) => message.type === "message" && message.id === id)).toBe(false);
  const withoutToken = await fetch(f.base + `/api/shared-space/messages/${id}/visibility`, {
    method: "PUT", headers: { "Content-Type": "application/json", Cookie: b.cookie, Origin: f.base }, body: JSON.stringify({ hidden: false }),
  });
  expect(withoutToken.status).toBe(403);
  await f.restart();
  const read = async (device: typeof a) => (await (await f.request(device, `/api/shared-space/messages/${id}`)).json()) as { message: { text: string; hidden: boolean; revision: number } };
  expect((await read(a)).message).toMatchObject({ text: "edited by receiver", hidden: false, revision: 1 });
  expect((await read(b)).message).toMatchObject({ text: "edited by receiver", hidden: true, revision: 1 });
  expect((await hide(b, false)).status).toBe(200);
  expect((await read(b)).message.hidden).toBe(false);
}, 20_000);

it("routes signaling between authorized peers and closes a revoked device", async () => {
  const f = await fixture();
  const a = await f.pair(), b = await f.pair();
  await f.request(a, "/api/shared-space/state");
  await f.request(b, "/api/shared-space/state");
  const peerA = await f.socket(a), peerB = await f.socket(b);
  peerA.ws.send(JSON.stringify({ type: "signal", to: peerB.peerId, signal: { description: { type: "offer", sdp: "fixture-offer" } } }));
  await waitFor(() => peerB.messages.some((message) => message.type === "signal"));
  expect(peerB.messages.find((message) => message.type === "signal")).toMatchObject({ from: peerA.peerId, signal: { description: { sdp: "fixture-offer" } } });
  const closed = once(peerB.ws, "close");
  const response = await f.request(a, `/api/auth/devices/${b.id}/revoke`, { method: "POST", body: "{}" });
  expect(response.status).toBe(200);
  await closed;
  expect((await f.request(b, "/api/shared-space/state")).status).toBe(401);
}, 20_000);

it("creates scoped, short-lived coturn credentials without returning the shared secret", () => {
  const settings = sharedSpaceIceServers("device-a", { BRIDGE_SHARED_SPACE_STUN_URLS: "stun:stun.example:3478", BRIDGE_SHARED_SPACE_TURN_URLS: "turns:turn.example:5349?transport=tcp", BRIDGE_SHARED_SPACE_TURN_SECRET: "test-secret" }, 1_000_000);
  expect(settings.turnConfigured).toBe(true);
  expect(settings.iceServers).toHaveLength(2);
  const turn = settings.iceServers[1]!;
  expect(turn.username).toBe("4600:device-a");
  expect(turn.credential).toBe(createHmac("sha1", "test-secret").update("4600:device-a").digest("base64"));
  expect(JSON.stringify(settings)).not.toContain("test-secret");
  expect(sharedSpaceIceServers("device-a", { BRIDGE_SHARED_SPACE_TURN_URLS: "turn:example.org" }).turnConfigured).toBe(false);
});

it("uses one-use, path-bound native tickets for shared-space signaling", async () => {
  const f = await fixture();
  const pairing = f.auth.startPairing();
  const origin = "capacitor://localhost";
  const claim = await fetch(f.base + "/api/auth/mobile/pair", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing.code }) });
  expect(claim.status).toBe(200);
  const { token } = await claim.json() as { token: string };
  const bearer = { Origin: origin, Authorization: `Bearer ${token}` };
  const { actionToken } = await (await fetch(f.base + "/api/session", { headers: bearer })).json() as { actionToken: string };
  const ticketResponse = await fetch(f.base + "/api/auth/mobile/stream-ticket", { method: "POST",
    headers: { ...bearer, "Content-Type": "application/json", "X-Bridge-Action-Token": actionToken }, body: JSON.stringify({ path: "/shared-space/stream" }) });
  expect(ticketResponse.status).toBe(200);
  const { ticket } = await ticketResponse.json() as { ticket: string };
  const target = `${f.base.replace("http:", "ws:")}/shared-space/stream?bridgeTicket=${encodeURIComponent(ticket)}`;
  const socket = new WebSocket(target, { headers: { Origin: origin } });
  socket.on("error", () => {});
  const welcome = once(socket, "message");
  await once(socket, "open");
  expect(JSON.parse((await welcome)[0].toString()).type).toBe("welcome");
  const reused = new WebSocket(target, { headers: { Origin: origin } });
  reused.on("error", () => {});
  const rejected = await new Promise<boolean>((resolve) => { reused.once("error", () => resolve(true)); reused.once("open", () => resolve(false)); });
  expect(rejected).toBe(true);
  const closed = once(socket, "close"); socket.close(); await closed;
}, 20_000);

it("preserves a long UTF-8 message and rejects text beyond the documented bound", async () => {
  const f = await fixture();
  const a = await f.pair(), b = await f.pair();
  const id = randomUUID();
  const text = "汉".repeat(21_000) + "结束";
  const send = await f.request(a, "/api/shared-space/messages", { method: "POST", body: JSON.stringify({ id, recipientId: b.id, text, attachmentId: null }) });
  expect(send.status).toBe(201);
  const received = await (await f.request(b, `/api/shared-space/messages/${id}`)).json() as { message: { text: string } };
  expect(received.message.text).toBe(text);
  const tooLong = await f.request(a, "/api/shared-space/messages", { method: "POST", body: JSON.stringify({ id: randomUUID(), recipientId: b.id, text: "a".repeat(65_537), attachmentId: null }) });
  expect(tooLong.status).toBe(400);
}, 20_000);

it("does not let a revoked loopback cookie fall back to the trusted-local shared space", async () => {
  const f = await fixture(true);
  const admin = await f.pair(), revoked = await f.pair();
  expect((await f.request(revoked, "/api/shared-space/state")).status).toBe(200);
  expect((await f.request(admin, `/api/auth/devices/${revoked.id}/revoke`, { method: "POST", body: "{}" })).status).toBe(200);
  expect((await f.request(revoked, "/api/shared-space/state")).status).toBe(401);
  expect((await f.request(revoked, "/api/shared-space/messages")).status).toBe(401);
}, 20_000);
