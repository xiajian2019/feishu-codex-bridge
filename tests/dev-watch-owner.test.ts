import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config.js";
import { StateDatabase } from "../src/db.js";
import { Dispatcher } from "../src/dispatcher.js";
import type { LarkClient } from "../src/lark.js";
import type { WorkerResult, WorkerRunner } from "../src/types.js";

it("does not execute another supervised instance's queued task during idempotent replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-dev-owner-"));
  const db = new StateDatabase(":memory:"); db.createProject({ name: "fixture", path: root });
  const config = parseConfig({ execution: { mode: "feishu-sqlite-codex" }, maxConcurrency: 1,
    lark: { profile: "fixture", tasklistGuid: "fixture", projectFieldGuid: "project", modeFieldGuid: "mode" },
    codex: { cliPath: "/bin/false" }, projects: {},
    modes: { implement: { optionGuid: "implement", sandboxMode: "read-only" } } }, { checkRepositories: false });
  const startsA: string[] = [], startsB: string[] = [];
  const runner = (starts: string[]): WorkerRunner => ({ start(runId) {
    starts.push(runId);
    let finish!: (value: WorkerResult) => void;
    const result = new Promise<WorkerResult>((resolve) => { finish = resolve; });
    return { pid: 12345, result, terminate: async () => finish({ status: "canceled" }) };
  } });
  const make = (id: string, starts: string[]) => new Dispatcher({ db, config, lark: {} as LarkClient,
    workerRunner: runner(starts), serviceInstanceId: id, persistQueuedOwner: true, larkOutboxEnabled: false,
    logger: { info() {}, warn() {}, error() {} } });
  const first = make("dev-watch-owner-a", startsA), second = make("dev-watch-owner-b", startsB);
  try {
    await first.submitWebTask({ projectKey: "fixture", description: "first", mode: "implement", idempotencyKey: "first" });
    const request = { projectKey: "fixture", description: "queued", mode: "implement", idempotencyKey: "queued" };
    const queued = await first.submitWebTask(request);
    expect(queued.state).toBe("QUEUED");
    expect(queued.service_instance_id).toBe("dev-watch-owner-a");
    const replay = await second.submitWebTask(request);
    expect(replay.task_guid).toBe(queued.task_guid);
    expect(replay.state).toBe("QUEUED");
    expect(startsA).toHaveLength(1);
    expect(startsB).toHaveLength(0);
  } finally {
    await second.shutdown(); await first.shutdown(); db.close(); rmSync(root, { recursive: true, force: true });
  }
});
