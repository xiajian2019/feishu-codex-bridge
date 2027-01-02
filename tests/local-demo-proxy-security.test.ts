import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { StateDatabase } from "../src/db.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(strict = false, preservePrefix = false) {
  const forwarded: Array<{ method: string | undefined; path: string | undefined; origin: string | undefined; body: string }> = [];
  const files = new Map<string, { type: string; content: string; cookies?: string[]; location?: string }>();
  const received: Array<{ port: number | undefined; headers: IncomingMessage["headers"] }> = [];
  const receive = async (request: IncomingMessage, response: ServerResponse) => {
    received.push({ port: request.socket.localPort, headers: request.headers });
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    forwarded.push({ method: request.method, path: request.url, origin: request.headers.origin, body });
    const file = files.get(request.url ?? "");
    if (file) {
      if (file.cookies) response.setHeader("Set-Cookie", file.cookies);
      if (file.location) {
        response.writeHead(302, { Location: file.location });
        response.end();
        return;
      }
      response.setHeader("Content-Type", file.type);
      response.setHeader("Content-Length", Buffer.byteLength(file.content));
      response.setHeader("ETag", '"upstream"');
      response.setHeader("Accept-Ranges", "bytes");
      response.end(file.content);
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ ok: true }));
  };
  const listen = async () => {
    const upstream = createServer(receive);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", resolve);
    });
    cleanups.push(() => new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("fake upstream has no TCP port");
    return address.port;
  };
  const adminPort = await listen();
  const apiPort = await listen();

  const db = new StateDatabase(":memory:");
  cleanups.push(() => db.close());
  const auth = new WebPairingAuth({ db, allowLocalRequests: !strict });
  const bridge = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [], cleanupExpiredStagedAttachments: false });
  cleanups.push(() => bridge.stop());
  // Keep real routing, auth and proxy logic; redirect only the immutable Demo
  // target's network port to this fixture instead of contacting a real Demo.
  type DemoTarget = {
    id: string;
    prefix: string;
    hostname: string;
    port: number;
    godspenApiPort?: number;
    preservePrefix?: boolean;
  };
  const proxy = bridge as unknown as {
    proxyLocalDemo(request: IncomingMessage, response: ServerResponse, url: URL, target: DemoTarget): Promise<void>;
  };
  const forward = proxy.proxyLocalDemo.bind(bridge);
  proxy.proxyLocalDemo = (request, response, url, target) => forward(request, response, url, {
    ...target,
    port: adminPort,
    godspenApiPort: target.godspenApiPort && apiPort,
    preservePrefix: preservePrefix || target.preservePrefix,
  });
  const url = await bridge.start();
  return { url, forwarded, received, adminPort, apiPort, files, auth, path: "/api/local-demos/food-photo/fixture" };
}

const godspen = "/api/local-demos/godspen-go";

it("opens a Demo in a clean browser using a scoped cookie without granting Bridge management access", async () => {
  const f = await fixture(true);
  const anonymousCatalog = await fetch(f.url + "/api/local-demos");
  expect(anonymousCatalog.status).toBe(401);
  await anonymousCatalog.text();
  const code = f.auth.startPairing().code;
  const pairing = await fetch(f.url + "/api/auth/mobile/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  const { token } = await pairing.json() as { token: string };
  const bearer = { Authorization: "Bearer " + token };
  const catalog = await fetch(f.url + "/api/local-demos", { headers: bearer });
  expect(catalog.status).toBe(200);
  expect(catalog.headers.get("cache-control")).toBe("no-store");
  const { demos } = await catalog.json() as { demos: Array<Record<string, unknown>> };
  expect(demos.some((demo) => demo.id === "food-photo")).toBe(true);
  const lab = "/api/local-demos/food-photo-flywheel";
  expect(demos.find((demo) => demo.id === "food-photo-flywheel")).toMatchObject({
    title: "食量实验室",
    openPath: lab + "/",
    healthPath: lab + "/api/health",
    startPath: lab + "/start",
    logsPath: lab + "/logs",
  });
  expect(demos.filter((demo) => demo.id === "godspen-go")).toEqual([expect.objectContaining({
    title: "码良管理后台", openPath: godspen + "/", healthPath: godspen + "/health",
    manualStartHint: expect.stringContaining("make dev"),
  })]);
  expect(demos.some((demo) => demo.id === "foodex-admin")).toBe(false);
  expect(demos.every((demo) => !("workingDirectory" in demo) && !("startArgs" in demo) && !("startEnv" in demo))).toBe(true);
  const browserCode = f.auth.startPairing().code;
  const browserPairing = await fetch(f.url + "/api/auth/pairing/claim", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: browserCode }),
  });
  expect(browserPairing.status).toBe(200);
  const browserCookie = browserPairing.headers.get("set-cookie")!.split(";", 1)[0]!;
  const browserCatalog = await fetch(f.url + "/api/local-demos", { headers: { Cookie: browserCookie } });
  expect(browserCatalog.status).toBe(200);
  await browserCatalog.text();
  const { actionToken } = await (await fetch(f.url + "/api/session", { headers: bearer })).json() as { actionToken: string };
  const headers = { ...bearer, "X-Bridge-Action-Token": actionToken, "Content-Type": "application/json" };
  const ticketPath = "/api/local-demos/food-photo/browser-ticket";
  expect((await fetch(f.url + ticketPath, { method: "POST", headers: bearer, body: "{}" })).status).toBe(403);
  for (const path of [
    "/api/tasks",
    "https://evil.fixture/",
    lab + "/",
    "/api/local-demos/food-photo/start",
    "/api/local-demos/food-photo/logs",
    "/api/local-demos/food-photo/browser-open",
    "/api/local-demos/food-photo/browser-ticket",
    "/api/local-demos/food-photo/../openai-clip/",
    "/api/local-demos/food-photo/%2e%2e/openai-clip/",
  ]) {
    const rejected = await fetch(f.url + ticketPath, { method: "POST", headers, body: JSON.stringify({ path }) });
    expect(rejected.status).toBe(400); await rejected.text();
  }
  const issued = await fetch(f.url + ticketPath, { method: "POST", headers, body: JSON.stringify({ path: "/api/local-demos/food-photo/?scene=multidish" }) });
  const { url } = await issued.json() as { url: string };
  expect(url).not.toContain(token);
  const exchanged = await fetch(f.url + url, { redirect: "manual" });
  expect(exchanged.status).toBe(303);
  expect(exchanged.headers.get("location")).toBe("/api/local-demos/food-photo/?scene=multidish");
  expect(exchanged.headers.get("referrer-policy")).toBe("no-referrer");
  const cookieHeader = exchanged.headers.get("set-cookie")!;
  expect(cookieHeader).toContain("Path=/api/local-demos/food-photo/");
  expect(cookieHeader).toContain("HttpOnly");
  const cookie = { Cookie: cookieHeader.split(";", 1)[0]! };
  const deepIssued = await fetch(f.url + ticketPath, {
    method: "POST",
    headers,
    body: JSON.stringify({ path: "/api/local-demos/food-photo/admin/system-settings?tab=canal" }),
  });
  expect(deepIssued.status).toBe(200);
  const deepUrl = (await deepIssued.json() as { url: string }).url;
  const deepExchanged = await fetch(f.url + deepUrl, { redirect: "manual" });
  expect(deepExchanged.status).toBe(303);
  expect(deepExchanged.headers.get("location")).toBe("/api/local-demos/food-photo/admin/system-settings?tab=canal");
  await deepExchanged.text();
  expect((await fetch(f.url + url, { redirect: "manual" })).status).toBe(401);
  const demo = await fetch(f.url + f.path, { headers: cookie });
  expect(demo.status).toBe(200); await demo.text();
  for (const path of ["/api/session", "/api/local-demos", "/api/local-demos/openai-clip/", "/api/local-demos/food-photo/logs", lab + "/api/health"]) {
    const response = await fetch(f.url + path, { headers: cookie });
    expect(response.status).toBe(401); await response.text();
  }
  const crossOrigin = await fetch(f.url + f.path, { method: "POST", headers: { ...cookie, Origin: "https://evil.fixture" }, body: "bad" });
  expect(crossOrigin.status).toBe(403); await crossOrigin.text();
  const written = await fetch(f.url + f.path, { method: "POST", headers: { ...cookie, Origin: f.url }, body: "demo input" });
  expect(written.status).toBe(200); await written.text();
  const labTicket = await fetch(f.url + lab + "/browser-ticket", {
    method: "POST", headers, body: JSON.stringify({ path: lab + "/" }),
  });
  expect(labTicket.status).toBe(200);
  const labGrant = await fetch(f.url + (await labTicket.json() as { url: string }).url, { redirect: "manual" });
  expect(labGrant.headers.get("location")).toBe(lab + "/");
  const labCookie = { Cookie: labGrant.headers.get("set-cookie")!.split(";", 1)[0]! };
  expect((await fetch(f.url + lab + "/api/health", { headers: labCookie })).status).toBe(200);
  expect((await fetch(f.url + f.path, { headers: labCookie })).status).toBe(401);
  f.files.set("/api/kaptcha/init", { type: "application/json", content: "{}", cookies: ["password_captcha=demo; Path=/"] });
  const browserCaptcha = await fetch(f.url + godspen + "/api/kaptcha/init", { headers: { Cookie: browserCookie } });
  const refreshed = browserCaptcha.headers.getSetCookie();
  expect(refreshed.some((value) => value.startsWith(browserCookie + ";"))).toBe(true);
  expect(refreshed.some((value) => value.startsWith("godspen_go_password_captcha=demo;"))).toBe(true);
  expect(f.received.at(-1)?.headers.cookie).toBeUndefined();
  const adminTicket = await fetch(f.url + godspen + "/browser-ticket", {
    method: "POST", headers, body: JSON.stringify({ path: godspen + "/" }),
  });
  const adminGrant = await fetch(f.url + (await adminTicket.json() as { url: string }).url, { redirect: "manual" });
  const adminCookie = { Cookie: adminGrant.headers.get("set-cookie")!.split(";", 1)[0]! };
  for (const path of ["/", "/login.js", "/api/users/info"]) {
    expect((await fetch(f.url + godspen + path)).status).toBe(401);
    expect((await fetch(f.url + godspen + path, { headers: labCookie })).status).toBe(401);
    expect((await fetch(f.url + godspen + path, { headers: adminCookie })).status).toBe(200);
  }
  for (const path of ["/api/session", godspen + "/logs", lab + "/"]) {
    expect((await fetch(f.url + path, { headers: adminCookie })).status).toBe(401);
  }
  const start = await fetch(f.url + godspen + "/start", { method: "POST", headers });
  expect(start.status).toBe(409);
  expect(await start.text()).toContain("make dev");
  f.auth.revokeAll();
  expect((await fetch(f.url + godspen + "/api/users/info", { headers: adminCookie })).status).toBe(401);
  expect((await fetch(f.url + lab + "/api/health", { headers: labCookie })).status).toBe(401);
  expect((await fetch(f.url + f.path, { headers: cookie })).status).toBe(401);
});

it("keeps the food lab's assets, sample images and API calls inside its own Demo path", async () => {
  const f = await fixture();
  const prefix = "/api/local-demos/food-photo-flywheel";
  const html = '<title>食量实验室</title><script src="/static/app.js"></script>';
  const js = `import './ui.js'; fetch('/api/'+path); const image='/api/samples/'+id; const plate='<img src="/static/plate.svg">';`;
  f.files.set("/", { type: "text/html; charset=utf-8", content: html });
  f.files.set("/static/ui.js?v=1", { type: "text/javascript; charset=utf-8", content: js });
  const page = await fetch(f.url + prefix + "/");
  const rendered = await page.text();
  expect(rendered).toBe(html.replace("/static/", prefix + "/static/"));
  expect(page.headers.get("etag")).toBeNull();
  expect(page.headers.get("accept-ranges")).toBeNull();
  expect(Number(page.headers.get("content-length"))).toBe(Buffer.byteLength(rendered));
  const script = await fetch(f.url + prefix + "/static/ui.js?v=1");
  expect(await script.text()).toBe(js.replaceAll("/api/", prefix + "/api/").replace("/static/", prefix + "/static/"));

  const json = JSON.stringify({ route: "/api/samples", text: "/static/plate.svg" });
  f.files.set("/api/logs", { type: "application/json", content: json });
  const logs = await fetch(f.url + prefix + "/api/logs");
  expect(await logs.text()).toBe(json);
  expect(logs.headers.get("etag")).toBe('"upstream"');
  const health = await fetch(f.url + prefix + "/api/health");
  expect(await health.json()).toEqual({ ok: true });
  const other = await fetch(f.url + "/api/local-demos/food-photo/");
  expect(await other.text()).toBe(html);
  expect(f.forwarded.map((req) => req.path)).toEqual(["/", "/static/ui.js?v=1", "/api/logs", "/api/health", "/"]);
});

it("checks both Godspen services and keeps the admin entry, login and async chunks under the Demo prefix", async () => {
  const f = await fixture();
  const base = f.url + godspen;
  const html = '<link href="/fullpage.min.css"><script src="/login.js"></script><a href="//external.example/">external</a>';
  f.files.set("/login.html", { type: "text/html", content: html });
  f.files.set("/healthy/liveness", { type: "text/plain", content: "OK" });
  const health = await fetch(base + "/health");
  expect(health.status).toBe(200);
  expect(health.headers.get("cache-control")).toBe("no-store");
  expect(f.received.map((item) => item.port).sort()).toEqual([f.adminPort, f.apiPort].sort());
  f.files.delete("/healthy/liveness");
  expect((await fetch(base + "/health")).status).toBe(503);

  const login = await fetch(base + "/login.html");
  expect(await login.text()).toBe(html.replace("/login.js", godspen + "/login.js").replace("/fullpage", godspen + "/fullpage"));
  const script = { type: "application/javascript", content: '__webpack_require__.p = "/";' };
  f.files.set("/index.js", script);
  f.files.set("/login.js", script);
  for (const path of ["/index.js", "/login.js"]) {
    const body = await (await fetch(base + path)).text();
    expect(body).toContain('__webpack_require__.p = "' + godspen + '/"');
    expect(body).toContain('adminConfig.API_PATH = adminConfig.ADMIN_PATH + "api/"');
    expect(f.received.at(-1)?.port).toBe(f.adminPort);
  }
  const editor = String.raw`loadJs(\"/\" + 'babel.min.js'); loadJs("/" + 'html2canvas.min.js'); loadJs(\"/\" + 'tinymce4.7.13/tinymce.min.js');`;
  f.files.set("/editor.js", { type: "application/javascript", content: editor });
  expect(await (await fetch(base + "/editor.js")).text()).toBe(editor.replaceAll('"/', '"' + godspen + '/'));
  const reauth = await fetch(base + "/login.html?reauth=1", { redirect: "manual" });
  expect(reauth.headers.get("location")).toBe(godspen + "/login.html?auth_error=SESSION_EXPIRED");
  expect((await fetch(base + "/dashboard.js")).status).toBe(200);
  expect((await fetch(base + "/vendors~dashboard~editor.js")).status).toBe(200);
  const count = f.forwarded.length;
  expect((await fetch(base + "/webpack-dev-server/")).status).toBe(404);
  expect((await fetch(base + "/index.js", { method: "POST" })).status).toBe(404);
  expect(f.forwarded).toHaveLength(count);
});

it("isolates Godspen's login and captcha cookies and validates writes before translating their origin", async () => {
  const f = await fixture();
  const base = f.url + godspen;
  f.files.set("/api/kaptcha/init", {
    type: "application/json", content: '{"code":1}',
    cookies: ["password_captcha=abc; Path=/; Max-Age=300; HttpOnly", "bridge_session=oops; Path=/"],
  });
  const captcha = await fetch(base + "/api/kaptcha/init", { headers: { "X-Forwarded-Proto": "https" } });
  expect(captcha.headers.getSetCookie()).toEqual([
    "godspen_go_password_captcha=abc; Max-Age=300; Path=" + godspen + "/api/; HttpOnly; SameSite=Lax; Secure",
  ]);
  expect(f.received[0]?.port).toBe(f.apiPort);
  const headers = {
    Cookie: "bridge_session=hidden; bridge_demo_godspen-go=secret; bohe_token=direct; godspen_go_password_captcha=abc; godspen_go_other=data",
    "X-Bridge-Action-Token": "hidden", Referer: f.url + "/demos",
  };
  const bad = await fetch(base + "/api/users/login", {
    method: "POST", headers: { ...headers, Origin: "https://other.example" }, body: "blocked",
  });
  expect(bad.status).toBe(403);
  expect(f.forwarded).toHaveLength(1);
  f.files.set("/api/users/login", {
    type: "application/json", content: '{"code":1}',
    cookies: ["bohe_token=demo; Path=/; HttpOnly", "bohe_token.sig=sig; Domain=localhost; Path=/", "password_captcha=; Max-Age=0"],
  });
  const login = await fetch(base + "/api/users/login", { method: "POST", headers: { ...headers, Origin: f.url }, body: "demo" });
  expect(login.status).toBe(200);
  const responseCookies = login.headers.getSetCookie();
  expect(responseCookies.map((entry) => entry.split(";")[0])).toEqual([
    "godspen_go_bohe_token=demo", "godspen_go_bohe_token.sig=sig", "godspen_go_password_captcha=",
  ]);
  expect(responseCookies.every((entry) => entry.includes("Path=" + godspen + "/api/") && !entry.includes("Domain="))).toBe(true);
  expect(responseCookies[2]).toContain("Max-Age=0");
  expect(f.forwarded.at(-1)).toEqual({ method: "POST", path: "/api/users/login", origin: "http://127.0.0.1:" + f.adminPort, body: "demo" });
  const sent = f.received.at(-1)!.headers;
  expect(sent.cookie).toBe("password_captcha=abc");
  expect(sent["x-bridge-action-token"]).toBeUndefined();
  expect(sent.referer).toBeUndefined();
  const session = { Cookie: "godspen_go_bohe_token=demo; godspen_go_bohe_token.sig=sig" };
  await fetch(base + "/api/users/info?uid=0", { headers: session });
  expect(f.received.at(-1)?.headers.cookie).toBe("bohe_token=demo; bohe_token.sig=sig");
  expect(f.forwarded.at(-1)?.path).toBe("/api/users/info?uid=0");
  await fetch(base + "/index.html", { headers: session });
  expect(f.received.at(-1)?.headers.cookie).toBeUndefined();
  f.files.set("/api/users/casdoor/callback", { type: "text/plain", content: "", location: `http://localhost:${f.adminPort}/index.html?casdoor=1#/home` });
  const returned = await fetch(base + "/api/users/casdoor/callback", { redirect: "manual" });
  expect(returned.headers.get("location")).toBe(godspen + "/index.html?casdoor=1#/home");
});

describe("local Demo proxy origin protection", () => {
  it("rejects cross-origin writes before forwarding to the Demo even for a trusted local browser", async () => {
    const f = await fixture();
    for (const method of ["POST", "DELETE"]) {
      const response = await fetch(f.url + f.path, {
        method,
        headers: { Origin: "https://untrusted.example", "Content-Type": "text/plain" },
        body: "must-not-reach-the-demo",
      });
      expect({ method, status: response.status, upstreamRequests: f.forwarded.length })
        .toEqual({ method, status: 403, upstreamRequests: 0 });
      expect(await response.json()).toEqual({ error: "cross-origin action rejected" });
    }
    const opaque = await fetch(f.url + f.path, { method: "POST", headers: { Origin: "null" }, body: "blocked" });
    expect(opaque.status).toBe(403);
    await opaque.text();
    expect(f.forwarded).toEqual([]);
  });

  it("forwards same-origin Demo writes without requiring a Bridge action token or exposing Origin upstream", async () => {
    const f = await fixture();
    const response = await fetch(f.url + f.path + "?view=compact", {
      method: "POST", headers: { Origin: f.url, "Content-Type": "text/plain" }, body: "demo input",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(f.forwarded).toEqual([{ method: "POST", path: "/fixture?view=compact", origin: undefined, body: "demo input" }]);
  });

  it("accepts the development proxy's public origin and browser same-origin metadata", async () => {
    const f = await fixture();
    for (const headers of [
      { Origin: "http://localhost:5173", "X-Forwarded-Host": "localhost:5173", "X-Forwarded-Proto": "http" },
      { Origin: "http://localhost:5173", "Sec-Fetch-Site": "same-origin" },
    ]) {
      const response = await fetch(f.url + f.path, { method: "POST", headers, body: "dev demo input" });
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(f.forwarded).toHaveLength(2);
    expect(f.forwarded.every((request) => request.origin === undefined)).toBe(true);
  });

  it("keeps Demo static reads available without applying a write-only origin check", async () => {
    const f = await fixture();
    const response = await fetch(f.url + f.path, { headers: { Origin: "https://reader.example" } });
    expect(response.status).toBe(200);
    await response.text();
    expect(f.forwarded).toEqual([{ method: "GET", path: "/fixture", origin: undefined, body: "" }]);
  });

  it("preserves the public demo prefix for base-mounted applications", async () => {
    const f = await fixture(false, true);
    const response = await fetch(f.url + f.path);
    expect(response.status).toBe(200);
    await response.text();
    expect(f.forwarded).toEqual([{ method: "GET", path: f.path, origin: undefined, body: "" }]);
  });
});
