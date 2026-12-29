import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../src/db.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

it("protects the requirement pool with pairing, action token and same-origin checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-requirement-http-"));
  const db = new StateDatabase(":memory:");
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  const session = { id: "$7", name: "fixture", createdAt: 123, windows: 1, cwd: "/private/tmp", attachedClients: 0 };
  const delivered: string[] = [];
  const tmux = new TmuxDashboardApi({ db, attachmentDirectory: root, operations: {
    listSessions: async () => [session], findSession: async (id) => id === session.id ? session : undefined,
    createSession: async () => session, killSession: async () => {},
    // A shell or an unrecognized/remote Codex does not prevent scheduling.
    getActivePaneId: async () => "%7",
    pasteTextToPane: async (pane, text, before) => { await before?.(); delivered.push(`${pane}:${text}`); },
    sendEnterToPane: async (pane, before) => { await before?.(); delivered.push(`${pane}:Enter`); },
  } });
  const server = new DashboardServer({ db, auth, tmuxDashboard: tmux, host: "127.0.0.1", port: 0, modes: [], cleanupExpiredStagedAttachments: false });
  try {
    const url = await server.start();
    expect((await fetch(`${url}/api/workbench/requirements`)).status).toBe(401);
    const pairing = auth.startPairing();
    const pair = await fetch(`${url}/api/auth/pairing/claim`, { method: "POST", headers: { Origin: url, "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing.code }) });
    expect(pair.status).toBe(200);
    const cookie = pair.headers.get("set-cookie")!.split(";")[0]!;
    const { actionToken } = await (await fetch(`${url}/api/session`, { headers: { Cookie: cookie } })).json() as { actionToken: string };
    const payload = JSON.stringify({ title: "fixture", text: "fixture task" });
    const request = (headers: Record<string, string>) => fetch(`${url}/api/workbench/requirements`, {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", ...headers }, body: payload,
    });
    expect((await request({ Origin: url })).status).toBe(403);
    expect((await request({ Origin: "https://outside.example", "X-Bridge-Action-Token": actionToken })).status).toBe(403);
    const created = await request({ Origin: url, "X-Bridge-Action-Token": actionToken }); expect(created.status).toBe(201);
    const { requirement } = await created.json() as { requirement: { id: string } };
    const headers = { Cookie: cookie, Origin: url, "X-Bridge-Action-Token": actionToken, "Content-Type": "application/json" };
    const invalid = await fetch(`${url}/api/workbench/requirements/${requirement.id}/schedule`, { method: "POST", headers,
      body: JSON.stringify({ sessionId: "$7", sessionCreatedAt: 999, scheduledAt: Date.now() + 60_000 }) });
    expect(invalid.status).toBe(400);
    const scheduled = await fetch(`${url}/api/workbench/requirements/${requirement.id}/schedule`, { method: "POST", headers,
      body: JSON.stringify({ sessionId: "$7", sessionCreatedAt: 123, scheduledAt: Date.now() + 60_000 }) });
    expect(scheduled.status).toBe(200);
    expect(await scheduled.json()).toMatchObject({ requirement: { state: "scheduled", target: { sessionId: "$7", paneId: "%7" } } });
    const cancel = await fetch(`${url}/api/workbench/requirements/${requirement.id}/cancel`, { method: "POST", headers, body: "{}" });
    expect(await cancel.json()).toMatchObject({ requirement: { state: "draft", target: { sessionId: "$7", paneId: "%7" } } });
    const imagePath = join(root, "00000000-0000-4000-8000-000000000001.png");
    writeFileSync(imagePath, "fixture image");
    const planned = { id: "scheduled-fixture123456", text: "", attachments: [{ path: imagePath, name: "截图.png", isImage: true }], sessionId: "$7", sessionCreatedAt: 123, scheduledAt: Date.now() + 60_000 };
    const post = (body: unknown) => fetch(`${url}/api/workbench/requirements`, { method: "POST", headers, body: JSON.stringify(body) });
    const deniedPath = await post({ ...planned, id: "scheduled-fixture654321", attachments: [{ path: "/etc/passwd", name: "passwd", isImage: false }] });
    expect(deniedPath.status).toBe(400);
    const saved = await post(planned); expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({ requirement: { id: planned.id, text: "", attachments: planned.attachments, target: { sessionId: "$7" } } });
    const retry = await post(planned); expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ requirement: { id: planned.id } });
    const wrongSession = await fetch(`${url}/api/workbench/requirements?sessionId=%247&sessionCreatedAt=999`, { headers: { Cookie: cookie } });
    expect((await wrongSession.json() as { requirements: unknown[] }).requirements).toHaveLength(0);
    const correct = await fetch(`${url}/api/workbench/requirements?sessionId=%247&sessionCreatedAt=123`, { headers: { Cookie: cookie } });
    expect((await correct.json() as { requirements: unknown[] }).requirements).toHaveLength(2);

    const execute = (changes = {}, requestHeaders: Record<string, string> = headers) =>
      fetch(`${url}/api/workbench/requirements/${planned.id}/run-now`, {
        method: "POST", headers: requestHeaders, body: JSON.stringify({ sessionId: "$7", sessionCreatedAt: 123, revision: 0, ...changes }),
      });
    expect((await execute({}, { Origin: url })).status).toBe(401);
    expect((await execute({}, { Cookie: cookie, Origin: url })).status).toBe(403);
    expect((await execute({}, { ...headers, Origin: "https://outside.example" })).status).toBe(403);
    expect((await execute({ sessionId: "$8" })).status).toBe(409);
    expect((await execute({ sessionCreatedAt: 124 })).status).toBe(409);
    expect((await execute({ revision: 1 })).status).toBe(409);
    expect(delivered).toEqual([]);
    const immediate = await execute();
    expect(immediate.status).toBe(200);
    expect(await immediate.json()).toMatchObject({ requirement: {
      id: planned.id, state: "sent", gate: "done", scheduledAt: planned.scheduledAt, target: { paneId: "%7" },
    } });
    expect((await execute()).status).toBe(409);
    expect(delivered).toEqual([`%7:请打开并查看我附上的图片，再结合上面的文字处理：\n<image name=[Image #1] path="${imagePath}">`, "%7:Enter"]);
  } finally { await server.stop(); db.close(); rmSync(root, { recursive: true, force: true }); }
});
