import { expect, it } from "bun:test";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { StateDatabase } from "../src/db.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

it("previews one authorized Session or temporary file and binds its stream to the device, root and version", async () => {
  const temp = await realpath(await mkdtemp("/tmp/bridge-preview-"));
  const root = join(temp, "project");
  const note = join(temp, "方案 v1.md");
  await mkdir(root);
  await writeFile(note, "# 阅读\n");
  await writeFile(join(root, "index.html"), "<html><head></head><body></body></html>");
  await writeFile(join(root, "index.ts"), "const a = 1;");
  const db = new StateDatabase(":memory:");
  const session = { id: "$7", name: "fixture", cwd: root, createdAt: 42, windows: 1, attachedClients: 0 };
  const tmux = new TmuxDashboardApi({ db, operations: {
    listSessions: async () => [session], findSession: async () => session, getCurrentPanePath: async () => session.cwd,
    createSession: async () => session, killSession: async () => {},
  } });
  const auth = new WebPairingAuth({ db });
  const remote = { headers: {}, socket: { remoteAddress: "203.0.113.1" } } as IncomingMessage;
  const pair = () => ({ Cookie: "bridge_session=" + auth.claimPairing(remote, auth.startPairing().code) });
  const device = pair(), other = pair();
  const server = new DashboardServer({ db, auth, tmuxDashboard: tmux, webRoot: root, host: "127.0.0.1", port: 0, modes: [], cleanupExpiredStagedAttachments: false });
  try {
    const base = await server.start();
    const first = await fetch(base + "/tmux-dashboard", { headers: device });
    const styleNonce = /name="bridge-style-nonce" nonce="([^"]+)"/.exec(await first.text())?.[1];
    expect(styleNonce).toBeTruthy();
    expect(first.headers.get("content-security-policy")).toContain("style-src 'self' 'nonce-" + styleNonce + "'");
    expect(first.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    const second = await fetch(base + "/tmux-dashboard", { headers: device });
    expect(await second.text()).not.toContain(styleNonce!);
    const api = base + "/tmux-dashboard/api/sessions/%247";
    const { actionToken } = await (await fetch(base + "/api/session", { headers: device })).json() as { actionToken: string };
    const headers = { ...device, Origin: base, "X-Bridge-Action-Token": actionToken, "Content-Type": "application/json" };
    const live = { ...headers, "X-Bridge-Session-Created-At": "42" };
    const post = (path: string, custom: HeadersInit = live, extra = {}) => fetch(api + "/file-preview", {
      method: "POST", headers: custom, body: JSON.stringify({ path, ...extra }),
    });
    const describe = async (path: string) => {
      const response = await post(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      return await response.json() as { downloadUrl: string; type: string; content?: string; inlineHtml?: boolean };
    };
    expect((await post(note, {})).status).toBe(401);
    expect((await post(note, device)).status).toBe(403);
    expect((await post(note, { ...live, Origin: "https://other.invalid" })).status).toBe(403);
    expect((await post(note, headers)).status).toBe(409);
    expect((await post(note, live, { expectedRoot: "/wrong" })).status).toBe(409);
    expect(await describe("index.ts")).toMatchObject({ type: "text", content: "const a = 1;", relativePath: "index.ts" });
    expect(await describe(join(root, "index.ts"))).toMatchObject({ type: "text", root });

    const relative = "web/src/TmuxDashboard.tsx";
    const absolute = join(root, relative);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, "export const dashboard = true;");
    for (const path of [relative, "./" + relative, "/" + relative, absolute]) {
      const result = await describe(path);
      expect(result).toMatchObject({ path: absolute, relativePath: relative, root, content: "export const dashboard = true;" });
      const stream = await fetch(base + result.downloadUrl, { headers: device });
      expect(stream.status).toBe(200);
      expect(await stream.text()).toBe(result.content!);
    }
    expect(await describe("/index.ts")).toMatchObject({ relativePath: "index.ts", path: join(root, "index.ts") });
    expect((await post("/web/../index.ts")).status).toBe(400);
    expect((await post("/" + relative, live, { expectedRoot: "/wrong" })).status).toBe(409);
    expect((await post("/" + relative, { ...live, "X-Bridge-Session-Created-At": "43" })).status).toBe(409);

    // These names must not shadow an explicit absolute path or a temporary file.
    await mkdir(join(root, "etc"));
    await writeFile(join(root, "etc/passwd"), "project copy");
    expect((await describe("etc/passwd")).content).toBe("project copy");
    const tempAlias = note.replace(/^\/private\/tmp\//, "/tmp/");
    for (const path of new Set([note, tempAlias])) {
      const shadow = join(root, path.slice(1));
      await mkdir(dirname(shadow), { recursive: true });
      await writeFile(shadow, "shadow");
      expect(await describe(path)).toMatchObject({ type: "markdown", content: "# 阅读\n", relativePath: null });
    }
    expect((await post(note, live, { imageOnly: true })).status).toBe(415);
    for (const path of ["", "../a.md", "file:///etc/passwd", temp, "/tmp/../etc/passwd", "a\0b", "//etc/passwd"]) {
      expect((await post(path)).status).toBe(400);
    }
    expect((await post("/etc/passwd")).status).toBe(403);
    expect((await post("/private/tmp-sibling/x.md")).status).toBe(403);
    expect((await post(join(temp, "gone.md"))).status).toBe(404);
    await symlink(note, join(root, "out.md"));
    await symlink(root, join(temp, "alias"));
    await symlink(note, join(temp, "alias.md"));
    expect((await post("out.md")).status).toBe(403);
    expect((await post("/out.md")).status).toBe(403);
    await symlink(temp, join(root, "web", "external"));
    expect((await post("/web/external/方案 v1.md")).status).toBe(403);
    expect((await post(join(temp, "alias.md"))).status).toBe(403);
    expect((await post(join(temp, "alias", "index.ts"))).status).toBe(403);
    await link(join(root, "index.ts"), join(temp, "hard.md"));
    expect((await post(join(temp, "hard.md"))).status).toBe(403);
    for (const suffix of ["files", "files/download"]) {
      for (const path of [note, "/" + relative]) {
        expect((await fetch(api + "/" + suffix + "?path=" + encodeURIComponent(path), { headers: device })).status).toBe(400);
      }
    }
    expect((await fetch(api + "/files/upload?path=" + encodeURIComponent(temp), { method: "POST", headers: { ...live, "X-File-Name": "no.txt" }, body: "no" })).status).toBe(400);
    const listing = await (await fetch(api + "/files", { headers: device })).json();
    expect(listing).toMatchObject({ session: { id: "$7", createdAt: 42 } });

    const report = "<!doctype html><style>p { color: teal }</style><p>报告</p><script>document.title='ready'</script>";
    const reportPath = join(temp, "report.HTM");
    await writeFile(reportPath, report);
    const html = await describe(reportPath);
    expect(html).toMatchObject({ type: "text", content: report, inlineHtml: true });
    const frame = (url: string, credentials = device, dest = "iframe") => fetch(base + url + "?inline=html", {
      headers: { ...credentials, "Sec-Fetch-Dest": dest },
    });
    const rendered = await frame(html.downloadUrl);
    expect(rendered.status).toBe(200);
    expect(rendered.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(rendered.headers.get("content-disposition")).toContain("inline");
    expect(rendered.headers.get("referrer-policy")).toBe("no-referrer");
    const policy = rendered.headers.get("content-security-policy")!;
    for (const rule of ["sandbox allow-scripts", "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
      "img-src data:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"]) expect(policy).toContain(rule);
    expect(policy).not.toContain("allow-same-origin");
    expect(await rendered.text()).toBe(report);
    expect((await frame(html.downloadUrl, other)).status).toBe(404);
    expect((await frame(html.downloadUrl, device, "document")).headers.get("content-type")).toBe("application/octet-stream");
    expect((await frame((await describe("index.ts")).downloadUrl)).headers.get("content-type")).toBe("application/octet-stream");
    expect((await describe("index.html")).inlineHtml).toBe(true);
    await writeFile(reportPath, "changed");
    expect((await frame(html.downloadUrl)).status).toBe(409);

    for (const [name, value, type] of [
      ["sample.png", "\x89PNG\r\n\x1a\n", "image"], ["doc.pdf", "%PDF-1.4", "pdf"],
      ["file.bin", "x\0y", "binary"], ["index.html", "<script>alert(1)</script>", "text"],
      ["binary.html", "x\0y", "binary"], ["big.html", "x".repeat(2 * 1024 * 1024 + 1), "binary"],
      ["fake.pdf", "<script>alert(1)</script>", "text"], ["image.svg", "<svg></svg>", "text"], ["big.log", "x".repeat(2 * 1024 * 1024 + 1), "binary"],
    ] as const) {
      const path = join(temp, name);
      await writeFile(path, Buffer.from(value, "latin1"));
      const result = await describe(path);
      expect(result.type).toBe(type);
      if (name !== "index.html") expect(result.inlineHtml).toBeUndefined();
      if (type !== "text") expect(result.content).toBeUndefined();
      const inline = await fetch(base + result.downloadUrl + "?inline=pdf", { headers: device });
      expect(inline.headers.get("content-type")).toBe(type === "pdf" ? "application/pdf" : "application/octet-stream");
      expect(inline.headers.get("content-disposition")).toContain(type === "pdf" ? "inline" : "attachment");
      await inline.arrayBuffer();
      const file = await fetch(base + result.downloadUrl, { headers: device });
      expect(file.headers.get("content-disposition")).toContain("attachment");
      expect(file.headers.get("content-type")).toBe("application/octet-stream");
      expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(value, "latin1"))).toBe(true);
    }
    const { downloadUrl } = await describe(note);
    const read = (headers: HeadersInit = device) => fetch(base + downloadUrl, { headers });
    expect((await read({})).status).toBe(401);
    expect((await read(other)).status).toBe(404);
    expect(await (await read()).text()).toBe("# 阅读\n");
    session.createdAt++;
    expect((await read()).status).toBe(409);
    expect((await post(note)).status).toBe(409);
    session.createdAt--;
    session.cwd = temp;
    expect((await read()).status).toBe(409);
    session.cwd = root;
    await rename(note, note + ".old");
    await writeFile(note, "new");
    expect((await read()).status).toBe(409);
    expect((await describe(note)).content).toBe("new");
  } finally {
    await server.stop();
    db.close();
    await rm(temp, { recursive: true, force: true });
  }
});
