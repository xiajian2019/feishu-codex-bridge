import { describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StateDatabase } from "../src/db.js";
import { CodexHistoryService } from "../src/codex-history.js";
import { ResetCreditService } from "../src/codex-reset-credits.js";

it("runs a scheduled reset through the real JSONL client against an isolated fake app-server", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-reset-rpc-"));
  const executable = join(root, "fake-codex");
  const stateFile = join(root, "provider.json");
  await writeFile(stateFile, JSON.stringify({ calls: [], used: false }));
  await writeFile(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const path = process.env.FAKE_PROVIDER_STATE;
const output = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
readline.createInterface({input: process.stdin}).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") output({id: request.id, result: {}});
  else if (request.method === "account/read") output({id: request.id, result: {account: {type: "chatgpt", email: "fixture@example.test"}}});
  else if (request.method === "account/rateLimits/read") {
    const state = JSON.parse(fs.readFileSync(path));
    output({id: request.id, result: {rateLimits: {}, rateLimitResetCredits: {availableCount: state.used ? 0 : 1, credits: state.used ? [] : [{id: "fixture-card", status: "available", grantedAt: 1, expiresAt: 1999999999, title: "Fixture"}]}}});
  } else if (request.method === "account/rateLimitResetCredit/consume") {
    const state = JSON.parse(fs.readFileSync(path));
    state.calls.push(request.params);
    state.used = true;
    fs.writeFileSync(path, JSON.stringify(state));
    output({id: request.id, result: {outcome: "reset"}});
  }
});
`);
  await chmod(executable, 0o700);
  let now = Date.parse("2026-12-12T15:00:00Z");
  const db = new StateDatabase(join(root, "bridge.db"), () => new Date(now));
  const history = new CodexHistoryService({ executable, cwd: root, environment: { CODEX_HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_PROVIDER_STATE: stateFile } });
  const resets = new ResetCreditService(db.resetCredits, history, () => now);
  try {
    const homeId = history.listHomes().find((home) => home.label === "默认")!.id;
    await resets.schedule(homeId, "fixture-card", now + 1_000);
    now += 1_001;
    resets.start();
    const deadline = Date.now() + 8_000;
    while (db.resetCredits.listSchedules(homeId)[0]?.status !== "success" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(db.resetCredits.listSchedules(homeId)[0]?.status).toBe("success");
    const state = JSON.parse(await readFile(stateFile, "utf8")) as { calls: Array<{ creditId: string; idempotencyKey: string }> };
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.creditId).toBe("fixture-card");
    expect(state.calls[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  } finally { await resets.stop(); db.close(); await rm(root, { recursive: true, force: true }); }
});
