import { afterEach, expect, it } from "bun:test";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { StateDatabase } from "../src/db.js";
import { DemoBrowserAccess } from "../src/demo-browser-access.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

const base = "/api/local-demos/llada-live";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture() {
  const model = { frontend: "LLaDA3 Live · GGUF · Q4_K_M / original / Q5_0", automatic_delegation: false, ready: true };
  const sessions: WebSocket[] = [];
  const incoming: IncomingHttpHeaders[] = [];
  const frames: Array<{ binary: boolean; text: string }> = [];
  const source = createServer((req, res) => {
    if (req.url !== "/api/status") { res.writeHead(404).end(); return; }
    incoming.push(req.headers);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(model));
  });
  const voice = new WebSocketServer({ noServer: true });
  source.on("upgrade", (req, socket, head) => {
    if (req.url !== "/api/conversation") { socket.destroy(); return; }
    incoming.push(req.headers);
    voice.handleUpgrade(req, socket, head, peer => {
      sessions.push(peer);
      peer.on("message", (data, binary) => {
        frames.push({ binary, text: data.toString() });
        if (binary) peer.send(data, { binary: true });
        else peer.send(JSON.stringify({ type: JSON.parse(data.toString()).type === "start" ? "ready" : "ack" }));
      });
    });
  });
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  const port = (source.address() as { port: number }).port;
  const db = new StateDatabase(":memory:");
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  const server = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [], lladaDemoPort: port, cleanupExpiredStagedAttachments: false });
  const url = await server.start();
  const clients: WebSocket[] = [];
  cleanup.push(async () => {
    for (const client of clients) client.terminate();
    for (const peer of sessions) peer.terminate();
    voice.close();
    await server.stop();
    db.close();
    source.closeAllConnections();
    source.close();
  });
  async function pair(mobile: boolean) {
    const response = await fetch(url + (mobile ? "/api/auth/mobile/pair" : "/api/auth/pairing/claim"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: auth.startPairing().code }),
    });
    expect(response.status).toBe(200);
    if (!mobile) return response.headers.get("set-cookie")!.split(";", 1)[0]!;
    const bearer = { Authorization: "Bearer " + (await response.json() as { token: string }).token };
    const session = await fetch(url + "/api/session", { headers: bearer });
    const { actionToken } = await session.json() as { actionToken: string };
    const issued = await fetch(url + base + "/browser-ticket", { method: "POST",
      headers: { ...bearer, "X-Bridge-Action-Token": actionToken }, body: JSON.stringify({ path: base + "/" }) });
    const exchange = await fetch(url + (await issued.json() as { url: string }).url, { redirect: "manual" });
    expect(exchange.headers.get("location")).toBe(base + "/");
    return exchange.headers.get("set-cookie")!.split(";", 1)[0]!;
  }
  function dial(cookie: string, origin = url, query = "") {
    const client = new WebSocket(url.replace("http:", "ws:") + base + "/api/conversation" + query, {
      headers: { Origin: origin, Cookie: cookie, "X-Bridge-Action-Token": "private" },
    });
    client.on("error", () => {});
    clients.push(client);
    return client;
  }
  return { url, port, auth, incoming, frames, sessions, dial, model, pair };
}

it("serves the mobile Demo through scoped authorization and never proxies arbitrary files or methods", async () => {
  const f = await fixture();
  expect((await fetch(f.url + base + "/")).status).toBe(401);
  const headers = { Cookie: await f.pair(true) };
  const page = await fetch(f.url + base + "/", { headers });
  expect(page.headers.get("permissions-policy")).toContain("microphone=(self)");
  expect(await page.text()).toContain("试听示例");
  for (const file of ["call.js", "call.css"]) {
    const asset = await fetch(f.url + base + "/" + file, { headers });
    expect(asset.status).toBe(200);
    expect(await asset.text()).not.toContain("127.0.0.1");
  }
  for (const path of ["/api/session", base + "/logs", "/api/local-demos/ai-infra/"]) {
    expect((await fetch(f.url + path, { headers })).status).toBe(401);
  }
  for (const path of ["/.venv/bin/python", "/api/conversation", "/api/recordings", "/manifest.json"]) {
    expect((await fetch(f.url + base + path, { headers })).status).toBe(404);
  }
  expect((await fetch(f.url + base + "/start", { method: "POST", headers })).status).toBe(401);
  expect((await fetch(f.url + base + "/api/status", { method: "POST", headers })).status).toBe(405);
  expect(f.incoming).toHaveLength(0);
  f.model.ready = false;
  const busy = await fetch(f.url + base + "/api/status", { headers });
  expect(busy.status).toBe(200);
  expect(await busy.json()).toMatchObject({ ready: false });
  f.model.frontend = "different localhost service";
  expect((await fetch(f.url + base + "/api/status", { headers })).status).toBe(503);
});

it("rejects unpaired, cross-origin, cross-demo and query-based audio streams before connecting to the model", async () => {
  const f = await fixture();
  const cookie = await f.pair(true);
  for (const [key, origin, query] of [["", f.url, ""], [cookie, "https://other.example", ""],
    [cookie.replace("llada-live", "food-photo"), f.url, ""], [cookie, f.url, "?bridgeTicket=invalid"]]) {
    const ws = f.dial(key, origin, query);
    expect(await once(ws, "open").then(() => true, () => false)).toBe(false);
  }
  expect(f.incoming).toHaveLength(0);
});

for (const mobile of [true, false]) {
  it("streams audio and interrupts, strips credentials and disconnects on revocation for " + (mobile ? "Demo grants" : "paired browsers"), async () => {
    const f = await fixture();
    const cookie = await f.pair(mobile);
    const client = f.dial(cookie);
    const ready = once(client, "message");
    expect(JSON.parse((await ready)[0].toString()).type).toBe("ready");
    expect(JSON.parse(f.frames[0]!.text)).toEqual({ type: "start", chunk_ms: 400, delegation_mode: "preview" });
    expect(f.incoming.at(-1)!.origin).toBe("http://127.0.0.1:" + f.port);
    for (const headers of f.incoming) {
      for (const key of ["cookie", "authorization", "x-bridge-action-token", "referer"]) expect(headers[key]).toBeUndefined();
    }
    const data = Buffer.alloc(25600, 1);
    const pcm = once(client, "message");
    client.send(data);
    const [output, binary] = await pcm;
    expect(binary).toBe(true);
    expect(Buffer.compare(output, data)).toBe(0);
    const ack = once(client, "message");
    client.send(JSON.stringify({ type: "interrupt" }));
    expect(JSON.parse((await ack)[0].toString()).type).toBe("ack");
    expect(f.frames[2]!.binary).toBe(false);
    const closed = once(client, "close");
    const backendClosed = once(f.sessions[0]!, "close");
    f.auth.revokeAll();
    expect((await closed)[0]).toBe(1008);
    await backendClosed;
    expect((await fetch(f.url + base + "/", { headers: { Cookie: cookie } })).status).toBe(401);
  });
}

it("does not launch a second model for a stale catalog card or an occupied voice service", async () => {
  const f = await fixture();
  const headers = { Cookie: await f.pair(false) };
  const { demos } = await (await fetch(f.url + "/api/local-demos", { headers })).json() as { demos: Record<string, string>[] };
  const cards = demos.filter(card => card.id === "llada-live");
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ title: "LLaDA 语音通话", openPath: base + "/", healthPath: base + "/api/status",
    startPath: base + "/start", logsPath: base + "/logs" });
  expect((await fetch(f.url + base + "/start", { method: "POST", headers })).status).toBe(403);
  f.model.ready = false;
  const { actionToken } = await (await fetch(f.url + "/api/session", { headers })).json() as { actionToken: string };
  const response = await fetch(f.url + base + "/start", { method: "POST", headers: { ...headers, "X-Bridge-Action-Token": actionToken } });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: "llada-live", status: "running" });
  expect(f.incoming).toHaveLength(1);
});

it("rejects malformed audio and attempts to override the preview-only mode", async () => {
  const f = await fixture();
  const cookie = await f.pair(true);
  for (const payload of [Buffer.from([1]), Buffer.alloc(40), JSON.stringify({ type: "start", delegation_mode: "execute" })]) {
    const ws = f.dial(cookie);
    await once(ws, "message");
    const closed = once(ws, "close");
    ws.send(payload);
    expect((await closed)[0]).toBe(1008);
  }
  expect(f.frames.map(frame => JSON.parse(frame.text).delegation_mode)).toEqual(["preview", "preview", "preview"]);
});

it("expires an active Demo stream grant even when no more HTTP requests arrive", () => {
  let now = 1;
  const grants = new DemoBrowserAccess(() => now);
  const token = grants.consume("llada-live", grants.issue("llada-live", base + "/", () => true))!.token;
  const valid = grants.connectionAuthorization("llada-live", "bridge_demo_llada-live=" + token)!;
  expect(valid()).toBe(true);
  now += 8 * 3600 * 1000;
  expect(valid()).toBe(false);
});
