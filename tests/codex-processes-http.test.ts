import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../src/db.js";
import { TmuxDashboardApi } from "../src/tmux-dashboard-api.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

describe("Codex process HTTP authorization", () => {
  it("requires pairing and the action token with an allowed origin before terminating", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-process-http-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "index.html"), "<html>fixture</html>");
    const db = new StateDatabase(":memory:");
    cleanup.push(() => db.close());
    const auth = new WebPairingAuth({ db, allowLocalRequests: false });
    const actions: number[] = [];
    const tmux = new TmuxDashboardApi({ db, codexProcesses: {
      list: async () => ({ sampledAt: "2026-12-24T00:00:00Z", platform: "darwin", tmuxAvailable: true, processes: [] }),
      inspectMemory: async () => ({ sampledAt: "2026-12-24T00:00:00Z", footprintBytes: 1, peakBytes: 2, compressedOrSwappedBytes: 0, categories: [] }),
      terminate: async (pid, _identity, isAuthorized) => { if (!isAuthorized()) throw new Error("revoked"); actions.push(pid); return { status: "exited" }; },
    } });
    cleanup.push(() => tmux.stop());
    const server = new DashboardServer({ db, auth, tmuxDashboard: tmux, host: "127.0.0.1", port: 0, modes: [], webRoot: root, cleanupExpiredStagedAttachments: false });
    cleanup.push(() => server.stop());
    const url = await server.start();
    const path = "/tmux-dashboard/api/codex-processes/120/terminate";
    expect((await fetch(url + "/tmux-dashboard/api/codex-processes")).status).toBe(401);
    expect((await fetch(url + path, { method: "POST", body: "{}" })).status).toBe(401);
    const pairing = auth.startPairing();
    const paired = await fetch(url + "/api/auth/pairing/claim", { method: "POST", headers: { Origin: url, "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing.code }) });
    const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
    const { actionToken } = await (await fetch(url + "/api/session", { headers: { Cookie: cookie } })).json() as { actionToken: string };
    const headers = { Cookie: cookie, Origin: url, "Content-Type": "application/json", "X-Bridge-Action-Token": actionToken };
    expect((await fetch(url + path, { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status).toBe(403);
    expect((await fetch(url + path, { method: "POST", headers: { ...headers, Origin: "https://foreign.example" }, body: "{}" })).status).toBe(403);
    expect(actions).toEqual([]);
    expect((await fetch(url + "/tmux-dashboard/api/codex-processes", { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await fetch(url + path, { method: "POST", headers, body: JSON.stringify({ identity: "fixture" }) })).status).toBe(200);
    expect(actions).toEqual([120]);
    auth.revokeAll();
    expect((await fetch(url + path, { method: "POST", headers, body: "{}" })).status).toBe(401);
  });
});
