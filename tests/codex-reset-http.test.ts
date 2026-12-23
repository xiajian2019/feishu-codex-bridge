import { describe, expect, it } from "bun:test";
import { StateDatabase } from "../src/db.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";
import type { CodexHistoryService } from "../src/codex-history.js";

it("protects reset schedules and manual redemption, persists snapshots, and supports cancellation", async () => {
  const db = new StateDatabase(":memory:");
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  let reads = 0;
  let consumes = 0;
  const credit = { id: "card-a", title: "Full reset", status: "available", grantedAt: 1, expiresAt: Math.floor(Date.now() / 1_000) + 30_000 };
  const quota = { buckets: [], resetCreditsAvailableCount: 1, resetCredits: [credit] };
  const history = {
    listHomes: () => [{ id: "home-a", label: "A", available: true }],
    readUsage: async () => { reads += 1; return { generatedAt: new Date().toISOString(), dataSource: "codex-app-server",
      accounts: [{ homeId: "home-a", label: "A", available: true, checkedAt: new Date().toISOString(), quota }], globalDailyUsageBuckets: [] }; },
    readResetCreditState: async () => ({ accountKey: "account-a", identityVerified: true, quota }),
    consumeResetCredit: async () => { consumes += 1; return { outcome: "reset" }; },
  } as unknown as CodexHistoryService;
  const server = new DashboardServer({ db, auth, codexHistory: history, host: "127.0.0.1", port: 0, modes: [], cleanupExpiredStagedAttachments: false });
  try {
    const url = await server.start();
    expect((await fetch(`${url}/api/codex/usage`)).status).toBe(401);
    const pairing = auth.startPairing();
    const pair = await fetch(`${url}/api/auth/pairing/claim`, { method: "POST", headers: { Origin: url, "Content-Type": "application/json" }, body: JSON.stringify({ code: pairing.code }) });
    const cookie = pair.headers.get("set-cookie")!.split(";")[0]!;
    const { actionToken } = await (await fetch(`${url}/api/session`, { headers: { Cookie: cookie } })).json() as { actionToken: string };
    const body = JSON.stringify({ homeId: "home-a", creditId: "card-a", scheduledAt: Date.now() + 60_000 });
    const request = (path: string, payload: string, headers: Record<string, string>) => fetch(`${url}${path}`, {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", ...headers }, body: payload,
    });
    const path = "/api/codex/usage/reset-credit/schedule";
    expect((await request(path, body, { Origin: url })).status).toBe(403);
    expect((await request(path, body, { Origin: "https://outside.example", "X-Bridge-Action-Token": actionToken })).status).toBe(403);
    const headers = { Origin: url, "X-Bridge-Action-Token": actionToken };
    const created = await request(path, body, headers);
    expect(created.status).toBe(201);
    const { schedule } = await created.json() as { schedule: { id: string; status: string; accountKey?: string; idempotencyKey?: string } };
    expect(schedule).toMatchObject({ status: "scheduled" });
    expect(schedule.accountKey).toBeUndefined();
    expect(schedule.idempotencyKey).toBeUndefined();
    const usage = await (await fetch(`${url}/api/codex/usage?home=home-a`, { headers: { Cookie: cookie } })).json() as { accounts: Array<{ resetCreditSchedules: unknown[] }> };
    expect(reads).toBe(1);
    expect(usage.accounts[0]?.resetCreditSchedules).toHaveLength(1);
    expect(db.resetCredits.getSnapshot("home-a")?.credits?.[0]?.id).toBe("card-a");
    const manualBody = JSON.stringify({ homeId: "home-a", creditId: "card-a", idempotencyKey: "http-key" });
    expect((await request("/api/codex/usage/reset-credit/consume", manualBody, headers)).status).toBe(409);
    const cancel = await request(`/api/codex/usage/reset-credit/schedules/${schedule.id}/cancel`, JSON.stringify({ homeId: "home-a" }), headers);
    expect(cancel.status).toBe(200);
    const consumed = await request("/api/codex/usage/reset-credit/consume", manualBody, headers);
    expect(await consumed.json()).toEqual({ outcome: "reset" });
    expect(consumes).toBe(1);
  } finally { await server.stop(); db.close(); }
});
