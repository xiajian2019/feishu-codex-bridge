import { expect, it } from "bun:test";
import { formatSummaryTotal, preserveCodexUsageAccount } from "../web/src/codex-usage-utils.js";

it("formats totals by the original token count, keeping zero, unknown and exact values distinct", () => {
  expect(formatSummaryTotal(null)).toBe("—");
  expect(formatSummaryTotal(0)).toBe("0 Token");
  expect(formatSummaryTotal(9999)).toBe("9,999 Token");
  expect(formatSummaryTotal(10_000)).toBe("1 万 Token");
  expect(formatSummaryTotal(30_733_050)).toBe("3,073.31 万 Token");
  expect(formatSummaryTotal(100_000_000)).toBe("1 亿 Token");
  expect(formatSummaryTotal(234_384_233)).toBe("2.34 亿 Token");
  expect(formatSummaryTotal(234_384_233, true)).toBe("234,384,233 Token");
});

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
