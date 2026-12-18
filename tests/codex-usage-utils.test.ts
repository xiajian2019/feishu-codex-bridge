import { expect, it } from "bun:test";
import { preserveCodexUsageAccount } from "../web/src/codex-usage-utils.js";

it("retains the last quota windows while showing the server's stored card snapshot", () => {
  const previous = { homeId: "home", label: "A", available: true, checkedAt: "2026-12-12T15:00:00Z",
    quota: { buckets: [{ limitId: "codex", primary: { usedPercent: 30 } }], resetCreditsAvailableCount: 2,
      resetCredits: [{ id: "old", status: "available", grantedAt: 1 }] } };
  const latest = { homeId: "home", label: "A", available: true, checkedAt: "2026-12-12T15:01:00Z",
    quota: { buckets: [], resetCreditsAvailableCount: 1, resetCredits: [{ id: "saved", status: "available", grantedAt: 1 }] },
    errors: { quota: "offline" }, stale: { quota: true, tokenUsage: true } };
  expect(preserveCodexUsageAccount(previous, latest)).toMatchObject({
    quota: { buckets: [{ limitId: "codex", primary: { usedPercent: 30 } }], resetCreditsAvailableCount: 1, resetCredits: [{ id: "saved" }] },
    stale: { quota: true, tokenUsage: true },
  });
});
