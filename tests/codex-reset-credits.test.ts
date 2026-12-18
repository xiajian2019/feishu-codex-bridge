import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateDatabase } from "../src/db.js";
import { ResetCreditService, type ResetCreditHistory } from "../src/codex-reset-credits.js";

const startAt = Date.parse("2026-12-12T15:00:00.000Z");
function fixture(path = ":memory:") {
  let now = startAt;
  let currentIdentity = "account-a";
  let present = true;
  let consume: ResetCreditHistory["consumeResetCredit"] = async () => ({ outcome: "reset" });
  const calls: Array<{ home: string; card: string; key: string }> = [];
  const db = new StateDatabase(path, () => new Date(now));
  const history: ResetCreditHistory = {
    readResetCreditState: async () => ({ accountKey: currentIdentity, identityVerified: true, quota: {
      buckets: [], resetCreditsAvailableCount: present ? 1 : 0,
      resetCredits: present ? [{ id: "card-a", status: "available", grantedAt: 1, expiresAt: (startAt + 12 * 60 * 60_000) / 1_000, title: "Full reset" }] : [],
    } }),
    consumeResetCredit: async (home, card, key) => { calls.push({ home, card, key }); return consume(home, card, key); },
  };
  const service = new ResetCreditService(db.resetCredits, history, () => now);
  return { db, history, service, calls, setNow: (value: number) => { now = value; },
    setIdentity: (value: string) => { currentIdentity = value; }, setPresent: (value: boolean) => { present = value; },
    setConsume: (fn: ResetCreditHistory["consumeResetCredit"]) => { consume = fn; } };
}
async function eventual(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error("condition was not reached");
}

describe("reset credit persistence and scheduling", () => {
  it("persists local card details across database reopen and keeps a stale fallback", () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-reset-cache-"));
    const path = join(dir, "fixture.db");
    try {
      let f = fixture(path);
      const account = { homeId: "home-a", label: "A", available: true, checkedAt: new Date(startAt).toISOString(),
        quota: { buckets: [], resetCreditsAvailableCount: 1, resetCredits: [{ id: "card-a", status: "available", grantedAt: 1 }] } };
      expect(f.service.decorate(account).quota?.resetCredits?.[0]?.id).toBe("card-a");
      f.db.close();
      f = fixture(path);
      const offline = f.service.decorate({ homeId: "home-a", label: "A", available: true, checkedAt: new Date(startAt + 1).toISOString(), errors: { quota: "offline" } });
      expect(offline).toMatchObject({ resetCreditsCached: true, stale: { quota: true }, quota: { resetCreditsAvailableCount: 1 } });
      expect(offline.quota?.resetCredits?.[0]?.id).toBe("card-a");
      f.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("retains older card details as stale if Codex returns only a count", () => {
    const f = fixture();
    try {
      f.db.resetCredits.saveSnapshot("home-a", { buckets: [], resetCreditsAvailableCount: 1,
        resetCredits: [{ id: "card-a", status: "available", grantedAt: 1 }] }, startAt);
      f.db.resetCredits.saveSnapshot("home-a", { buckets: [], resetCreditsAvailableCount: 1, resetCredits: null }, startAt + 1_000);
      const snapshot = f.db.resetCredits.getSnapshot("home-a");
      expect(snapshot).toMatchObject({ detailsCached: true, detailsCapturedAt: startAt, availableCount: 1 });
      expect(snapshot?.credits?.[0]?.id).toBe("card-a");
    } finally { f.db.close(); }
  });

  it("restores a scheduled job after restart and performs it once without a browser", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-reset-restart-"));
    const path = join(dir, "fixture.db");
    let f = fixture(path);
    try {
      const schedule = await f.service.schedule("home-a", "card-a", startAt + 5 * 60_000);
      expect(schedule).not.toHaveProperty("idempotencyKey");
      f.db.close();
      f = fixture(path);
      f.setNow(startAt + 5 * 60_000 + 100);
      f.service.start();
      await eventual(() => f.db.resetCredits.listSchedules("home-a")[0]?.status === "success");
      await f.service.tick();
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]).toMatchObject({ home: "home-a", card: "card-a" });
      expect(f.db.resetCredits.getSnapshot("home-a")?.credits?.[0]?.status).toBe("redeemed");
    } finally { await f.service.stop(); f.db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("retries an uncertain scheduled request using the same key, even when the card disappeared", async () => {
    const f = fixture();
    try {
      await f.service.schedule("home-a", "card-a", startAt + 1_000);
      f.setNow(startAt + 1_001);
      f.setConsume(async () => { f.setPresent(false); throw new Error("response lost"); });
      f.service.start();
      await eventual(() => f.db.resetCredits.listSchedules("home-a")[0]?.status === "retry_wait");
      f.setConsume(async () => ({ outcome: "alreadyRedeemed" }));
      f.setNow(startAt + 32_000);
      await f.service.tick();
      expect(f.db.resetCredits.listSchedules("home-a")[0]?.status).toBe("success");
      expect(f.calls).toHaveLength(2);
      expect(f.calls[0]?.key).toBe(f.calls[1]?.key);
    } finally { await f.service.stop(); f.db.close(); }
  });

  it("does not run a missed plan or a plan whose account changed", async () => {
    const f = fixture();
    try {
      await f.service.schedule("home-a", "card-a", startAt + 1_000);
      f.setNow(startAt + 16 * 60_000 + 1_000);
      f.service.start();
      await eventual(() => f.db.resetCredits.listSchedules("home-a")[0]?.status === "missed");
      expect(f.calls).toHaveLength(0);
    } finally { await f.service.stop(); f.db.close(); }
    const changed = fixture();
    try {
      await changed.service.schedule("home-a", "card-a", startAt + 1_000);
      changed.setIdentity("account-b"); changed.setNow(startAt + 1_001); changed.service.start();
      await eventual(() => changed.db.resetCredits.listSchedules("home-a")[0]?.status === "failed");
      expect(changed.calls).toHaveLength(0);
    } finally { await changed.service.stop(); changed.db.close(); }
  });

  it("keeps an uncertain result when the retry window expires", async () => {
    const f = fixture();
    try {
      await f.service.schedule("home-a", "card-a", startAt + 1_000);
      f.setNow(startAt + 1_001);
      f.setConsume(async () => { throw new Error("response lost"); });
      f.service.start();
      await eventual(() => f.db.resetCredits.listSchedules("home-a")[0]?.status === "retry_wait");
      f.setNow(startAt + 16 * 60_000 + 1_000);
      await f.service.tick();
      expect(f.db.resetCredits.listSchedules("home-a")[0]).toMatchObject({ status: "unconfirmed" });
      expect(f.calls).toHaveLength(1);
    } finally { await f.service.stop(); f.db.close(); }
  });

  it("lets a user reconcile a missed uncertain schedule with the original key", async () => {
    const f = fixture();
    try {
      await f.service.schedule("home-a", "card-a", startAt + 1_000);
      f.setNow(startAt + 1_001);
      f.setConsume(async () => { throw new Error("response lost"); });
      f.service.start();
      await eventual(() => f.db.resetCredits.listSchedules("home-a")[0]?.status === "retry_wait");
      f.setNow(startAt + 16 * 60_000 + 1_000);
      await f.service.tick();
      expect(f.db.resetCredits.listSchedules("home-a")[0]?.status).toBe("unconfirmed");
      f.setConsume(async () => ({ outcome: "alreadyRedeemed" }));
      expect(await f.service.consumeNow("home-a", "card-a", "new-manual-key")).toEqual({ outcome: "alreadyRedeemed" });
      expect(await f.service.consumeNow("home-a", "card-a", "new-manual-key")).toEqual({ outcome: "alreadyRedeemed" });
      expect(f.calls).toHaveLength(2);
      expect(f.calls[1]?.key).toBe(f.calls[0]?.key);
      expect(f.db.resetCredits.listSchedules("home-a")[0]?.status).toBe("success");
    } finally { await f.service.stop(); f.db.close(); }
  });

  it("coordinates manual use with a pending schedule and persists manual idempotency", async () => {
    const f = fixture();
    try {
      const scheduled = await f.service.schedule("home-a", "card-a", startAt + 60_000);
      await expect(f.service.consumeNow("home-a", "card-a", "manual-key")).rejects.toThrow(/已有/);
      expect(f.calls).toHaveLength(0);
      expect(f.service.cancel(scheduled.id, "home-a").status).toBe("cancelled");
      expect(await f.service.consumeNow("home-a", "card-a", "manual-key")).toEqual({ outcome: "reset" });
      expect(await f.service.consumeNow("home-a", "card-a", "manual-key")).toEqual({ outcome: "reset" });
      expect(f.calls).toHaveLength(1);
      expect(f.db.resetCredits.getSnapshot("home-a")?.credits?.[0]?.status).toBe("redeemed");
      await expect(f.service.schedule("home-a", "card-a", startAt + 60_000)).rejects.toThrow(/已通过/);
    } finally { await f.service.stop(); f.db.close(); }
  });

  it("resumes an uncertain manual attempt from another device with the original key", async () => {
    const f = fixture();
    try {
      f.setConsume(async () => { f.setPresent(false); throw new Error("response lost"); });
      expect(await f.service.consumeNow("home-a", "card-a", "first-device-key")).toEqual({ outcome: "unknown" });
      f.setConsume(async () => ({ outcome: "alreadyRedeemed" }));
      await expect(f.service.consumeNow("home-a", "card-a", "second-device-key", () => false)).rejects.toThrow(/授权/);
      expect(await f.service.consumeNow("home-a", "card-a", "second-device-key")).toEqual({ outcome: "alreadyRedeemed" });
      expect(f.calls.map((call) => call.key)).toEqual(["first-device-key", "first-device-key"]);
    } finally { await f.service.stop(); f.db.close(); }
  });

  it("lets only one Bridge instance claim the same due plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-reset-concurrent-"));
    const path = join(dir, "fixture.db");
    const first = fixture(path);
    const second = fixture(path);
    try {
      await first.service.schedule("home-a", "card-a", startAt + 1_000);
      first.setNow(startAt + 1_001); second.setNow(startAt + 1_001);
      first.service.start(); second.service.start();
      await eventual(() => first.db.resetCredits.listSchedules("home-a")[0]?.status === "success");
      expect(first.calls.length + second.calls.length).toBe(1);
    } finally {
      await first.service.stop(); await second.service.stop(); first.db.close(); second.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors cancellation while preflight is in flight and rejects revoked creation", async () => {
    const f = fixture();
    let release!: () => void;
    let readCount = 0;
    const original = f.history.readResetCreditState;
    f.history.readResetCreditState = async (home) => {
      readCount += 1;
      if (readCount === 2) await new Promise<void>((resolve) => { release = resolve; });
      return original(home);
    };
    try {
      const schedule = await f.service.schedule("home-a", "card-a", startAt + 1_000);
      f.setNow(startAt + 1_001); f.service.start();
      await eventual(() => readCount === 2);
      expect(f.service.cancel(schedule.id, "home-a").status).toBe("cancelled");
      release();
      await eventual(() => f.db.resetCredits.listSchedules("home-a")[0]?.status === "cancelled");
      await f.service.stop();
      expect(f.calls).toHaveLength(0);
      await expect(f.service.schedule("home-a", "card-a", startAt + 60_000, () => false)).rejects.toThrow(/授权/);
    } finally { release?.(); await f.service.stop(); f.db.close(); }
  });
});
