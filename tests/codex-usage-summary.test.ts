import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexHistoryService } from "../src/codex-history.js";
import { readUsageDays } from "../src/codex-daily-usage.js";
import type { CodexThread } from "../src/codex-app-server.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";
import { StateDatabase } from "../src/db.js";
import { DatabaseSync } from "../src/sqlite.js";
import type { Logger } from "../src/types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const model = "DeepSeek-V4.1-Flash-1017";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "usage-summary-test-")));
  roots.push(root);
  const homes = [join(root, "default"), join(root, "second")];
  const executable = join(root, "test-codex");
  const calls = join(root, "calls");
  const threads: CodexThread[] = [];
  const pages: boolean[] = [];
  const unavailable = new Set<string>();
  const busy = new Set<string>();
  for (const home of homes) mkdirSync(home);

  function add(id: string, input: number, options: {
    second?: boolean; archived?: boolean; compressed?: boolean; overrides?: Partial<CodexThread>;
  } = {}): CodexThread {
    const home = homes[options.second ? 1 : 0];
    const folder = join(home, options.archived ? "archived_sessions" : "sessions/2026/01/03");
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `rollout-2026-01-03T18-30-00-${id}.jsonl`);
    // Non-JSON opaque bytes. Only the fake Codex process interprets this fixture.
    writeFileSync(path + (options.compressed ? ".zst" : ""), "x".repeat(input));
    const row: CodexThread = { id, modelProvider: "scnet", model, path, source: "cli",
      createdAt: Date.parse("2026-01-03T10:00:00Z") / 1000, updatedAt: Date.parse("2026-01-03T15:59:59Z") / 1000,
      preview: "private prompt", cwd: "/private/path", archived: !!options.archived, ...options.overrides };
    threads.push(row);
    return row;
  }

  writeFileSync(executable, `#!${process.execPath}
import { appendFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.CODEX_HOME;
const path = join(dir, "sessions/2026/01/03");
const out = (m) => console.log(JSON.stringify(m));
const provider = JSON.parse(process.argv.find(a=>a.startsWith("model_provider=")).slice("model_provider=".length));
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") out({id,result:{}});
  else if (method === "initialized") continue;
  else if (method === "thread/resume") {
    const {threadId}=params;
    appendFileSync(${JSON.stringify(calls)},JSON.stringify({
      dir,threadId,privateEnv:!process.env.SCNET_KEY && process.env.CODEX_SQLITE_HOME === dir,
      isolated:params.cwd === dir && params.excludeTurns && params.sandbox === "read-only"
        && process.argv.includes("features.hooks=false") && process.argv.includes("notify=[]")
    })+"\\n");
    if (threadId.startsWith("cancel-")) await Bun.sleep(2000);
    const bytes = statSync(join(path,readdirSync(path)[0])).size;
    const total = {inputTokens:bytes, cachedInputTokens:threadId==="no-cache"?undefined:20,
      outputTokens:15,reasoningOutputTokens:5,totalTokens:bytes+15};
    const update = (threadId, total) => out({method:"thread/tokenUsage/updated",
      params:{threadId,turnId:"turn",tokenUsage:{total,last:{inputTokens:1,outputTokens:1},modelContextWindow:100000}}});
    update("unrelated",{inputTokens:999999,outputTokens:5});
    out({id,result:{modelProvider:provider,thread:{id:threadId}}});
    if (threadId!=="no-data") update(threadId, total);
  } else if (method === "thread/turns/list") {
    if(params.itemsView!=="notLoaded" || params.sortDirection!=="asc") throw Error("unexpected history read");
    const data = params.threadId === "undated" ? [{id:"turn"}]
      : params.threadId === "partly-dated" ? [
        {id:"day-end",completedAt:Date.parse("2026-01-03T15:59:59Z")/1000},
        {id:"missing-day-end",completedAt:Date.parse("2026-01-03T16:30:00Z")/1000},
        {id:"turn",completedAt:Date.parse("2026-01-04T16:00:00Z")/1000},
      ] : params.cursor ? [{id:"turn",completedAt:Date.parse("2026-01-03T16:00:00Z")/1000}]
        : [{id:"day-end",completedAt:Date.parse("2026-01-03T15:59:59Z")/1000}];
    out({id,result:{data,nextCursor:params.threadId === "undated" || params.threadId === "partly-dated" || params.cursor ? null : "next"}});
  } else if (method === "thread/fork" && params.lastTurnId==="day-end" && params.cwd===dir) {
    out({method:"thread/tokenUsage/updated",params:{threadId:"fork-copy",turnId:"day-end",
      tokenUsage:{total:{inputTokens:100,cachedInputTokens:10,outputTokens:5}}}});
    out({id,result:{modelProvider:provider,thread:{id:"fork-copy",forkedFromId:params.threadId}}});
  } else if (method === "thread/fork" && params.lastTurnId === "missing-day-end") {
    out({id,result:{modelProvider:provider,thread:{id:params.threadId}}});
  } else throw Error("unexpected method");
}`, { mode: 0o700 });

  function createService(usageSummaryStore?: StateDatabase, logger?: Logger) {
    const service = new CodexHistoryService({
      usageSummaryStore, logger, executable, environment: { CODEX_HOME: homes[0], SCNET_KEY: "fixture-secret" }, homePaths: homes,
      createClient: (home) => ({
        listThreads: async (params) => {
          if (unavailable.has(home.path)) throw Error("fixture-secret");
          expect(params?.useStateDbOnly).toBe(true);
          expect(params?.modelProviders).toEqual([]);
          expect(params?.sourceKinds).toContain("subAgentOther");
          pages.push(Boolean(params?.archived));
          const offset = Number(params?.cursor || 0);
          const items = threads.filter(t => t.path?.startsWith(home.path + "/") && t.archived === params?.archived);
          return { data: items.slice(offset, offset + 2), nextCursor: items.length > offset + 2 ? String(offset + 2) : null,
            backwardsCursor: null };
        },
        close: async () => {},
      }),
    });
    service.getWriterStatus = async (_home, id) => ({
      checkedAt: new Date().toISOString(), state: busy.has(id) ? "busy" : id === "uncertain" ? "unknown" : "available",
    });
    return service;
  }
  const service = createService();
  const recorded = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(s => JSON.parse(s)) : [];
  const read = (signal = new AbortController().signal) => service.usageSummary.read(signal);
  return { service, createService, root, homes, threads, add, pages, busy, recorded, read, unavailable };
}

describe("external Codex session usage", () => {
  it("uses cumulative values once for all pages and Homes, including compressed archives and separate subagents", async () => {
    const f = fixture();
    const first = f.add("main", 100);
    f.add("main", 100, { second: true });
    f.add("child", 200, { second: true, archived: true, compressed: true, overrides: { source: { subAgent: { other: "test" } } } });
    f.add("other", 70, { overrides: { modelProvider: "backup" } });
    f.add("no-cache", 50, { overrides: { model: null } });
    f.add("account", 1000, { overrides: { modelProvider: "openai" } });
    const [result, other] = await Promise.all([f.read(), f.read()]);
    expect(result).toEqual(other);
    expect(f.pages).toEqual([false, false, true, false, true]);
    expect(result.totals).toEqual({ sessions: 4, counted: 4, busy: 0, unavailable: 0,
      tokens: { inputTokens: 420, cachedInputTokens: null, outputTokens: 60, totalTokens: 480 } });
    expect(result.groups).toHaveLength(3);
    expect(result.groups[0]).toMatchObject({ provider: "scnet", model, totals: { counted: 2,
      tokens: { inputTokens: 300, cachedInputTokens: 40, outputTokens: 30, totalTokens: 330 } } });
    expect(result.groups[0].threads.find(t => t.subagent)).toMatchObject({ archived: true, homeId: result.homes[1].id });
    expect(result.groups[1].provider).toBe("backup");
    expect(result.groups[2].model).toBeNull();
    expect(JSON.stringify(result)).not.toMatch(/private prompt|private\/path|fixture-secret|rollout-/);
    expect(f.recorded()).toHaveLength(4);
    for (const replay of f.recorded()) {
      expect(replay).toMatchObject({ privateEnv: true, isolated: true });
      expect(existsSync(replay.dir)).toBe(false);
    }
    await f.read();
    expect(f.recorded()).toHaveLength(4);
    appendFileSync(first.path!, "123");
    const updated = await f.read();
    expect(updated.totals.tokens?.totalTokens).toBe(483);
    expect(f.recorded()).toHaveLength(5);
  });

  it("skips busy, inherited or unsafe sessions, reports missing data, and retries after a writer leaves", async () => {
    const f = fixture();
    f.add("working", 100, { overrides: { status: { type: "active" } } });
    f.add("locked", 70);
    f.busy.add("locked");
    f.add("fork", 100, { overrides: { forkedFromId: "working" } });
    f.add("uncertain", 100);
    f.add("invalid", 5); // cached input would exceed input
    f.add("no-data", 100);
    const unsafe = f.add("symlink", 100);
    const path = unsafe.path!;
    rmSync(path);
    symlinkSync(join(f.homes[0], "sessions/2026/01/03/rollout-2026-01-03T18-30-00-locked.jsonl"), path);
    const missing = f.add("deleted", 100);
    rmSync(missing.path!);
    f.unavailable.add(f.homes[1]);
    const read = await f.read();
    expect(read.homes.map(home => home.complete)).toEqual([true, false]);
    expect(read.totals).toEqual({ sessions: 8, counted: 0, busy: 2, unavailable: 6, tokens: null });
    expect(Object.fromEntries(read.groups[0].threads.map(t => [t.threadId, t.status]))).toMatchObject({
      working: "busy", locked: "busy", uncertain: "unknownWriter", fork: "fork", invalid: "unavailable",
      symlink: "missing", deleted: "missing", "no-data": "unavailable",
    });
    expect(f.recorded().map(row => row.threadId).sort()).toEqual(["invalid", "no-data"]);
    f.busy.clear();
    const fresh = await f.read();
    expect(fresh.totals).toMatchObject({ counted: 1, busy: 1, tokens: { totalTokens: 85 } });
    expect(f.recorded()).toHaveLength(3);
  });

  it("persists days by provider and model without double counting on restart, append or missing history", async () => {
    const f = fixture();
    const thread = f.add("across-days", 200, { overrides: { updatedAt: Date.parse("2026-01-03T16:00:01Z") / 1000 } });
    f.add("same-model", 60, { second: true, overrides: { modelProvider: "backup" } });
    f.add("same-day", 50);
    const dbPath = join(f.root, "bridge.db");
    async function reopened() {
      const db = new StateDatabase(dbPath);
      try {
        const result = await f.createService(db).usageSummary.read(new AbortController().signal);
        expect(result.storageError).toBeUndefined();
        return result;
      } finally { db.close(); }
    }
    const first = await reopened();
    expect(first.timeZone).toBe("Asia/Shanghai");
    expect(first.daily).toHaveLength(3);
    expect(first.daily).toEqual(expect.arrayContaining([
      { date: "2026-01-03", provider: "scnet", model, inputTokens: 150, cachedInputTokens: 30, outputTokens: 20, totalTokens: 170 },
      { date: "2026-01-04", provider: "scnet", model, inputTokens: 100, cachedInputTokens: 10, outputTokens: 10, totalTokens: 110 },
      { date: "2026-01-03", provider: "backup", model, inputTokens: 60, cachedInputTokens: 20, outputTokens: 15, totalTokens: 75 },
    ]));
    expect(first.undatedTokens).toBe(0);
    expect((await reopened()).daily).toEqual(first.daily);
    expect(f.recorded()).toHaveLength(3);
    appendFileSync(thread.path!, "abcdef");
    const latest = await reopened();
    expect(latest.totals.tokens?.totalTokens).toBe(361);
    expect(latest.daily.find(row => row.date === "2026-01-04")?.totalTokens).toBe(116);
    expect(f.recorded()).toHaveLength(4);

    f.unavailable.add(f.homes[1]);
    f.busy.add(thread.id);
    f.threads.splice(f.threads.findIndex(row => row.id === "same-day"), 1);
    const saved = await reopened();
    expect(saved.totals.saved).toBe(3);
    expect(saved.totals.tokens).toEqual(latest.totals.tokens);
    expect(saved.daily.map(row => [row.date, row.provider, row.totalTokens]).sort())
      .toEqual(latest.daily.map(row => [row.date, row.provider, row.totalTokens]).sort());
    expect(f.recorded()).toHaveLength(4);
  });

  it("reads and updates snapshots created with the legacy provider column", async () => {
    const f = fixture();
    const thread = f.add("legacy-schema", 150);
    const dbPath = join(f.root, "bridge.db");
    const homeId = f.service.listHomes()[0].id;
    const info = lstatSync(thread.path!);
    const stamp = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`CREATE TABLE codex_external_usage_snapshots (
        home_id TEXT NOT NULL, thread_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
        source_stamp TEXT NOT NULL, thread_updated_at INTEGER, archived INTEGER NOT NULL,
        subagent INTEGER NOT NULL, input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER,
        output_tokens INTEGER NOT NULL, captured_at INTEGER NOT NULL, PRIMARY KEY(home_id, thread_id)
      )`);
      legacy.prepare(`INSERT INTO codex_external_usage_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(homeId, thread.id, "scnet", model, stamp, thread.updatedAt!, 0, 0, 150, 20, 15, 1234567890000);
    } finally { legacy.close(); }

    const db = new StateDatabase(dbPath);
    try {
      const service = f.createService(db);
      const first = await service.usageSummary.read(new AbortController().signal);
      expect(first.storageError).toBeUndefined();
      expect(first.totals.tokens?.totalTokens).toBe(165);
      expect(first.undatedTokens).toBe(165);
      expect(f.recorded()).toHaveLength(0);
      expect(db.listCodexExternalUsage(homeId)[0]).toMatchObject({ provider: "scnet", capturedAt: 1234567890000 });

      appendFileSync(thread.path!, "123");
      const changed = await service.usageSummary.read(new AbortController().signal);
      expect(changed.storageError).toBeUndefined();
      expect(changed.totals.tokens?.totalTokens).toBe(168);
      expect(f.recorded()).toHaveLength(1);
      expect(db.listCodexExternalUsage(homeId)[0]).toMatchObject({ provider: "scnet", inputTokens: 153, outputTokens: 15 });

      f.add("legacy-new", 50);
      const added = await service.usageSummary.read(new AbortController().signal);
      expect(added.storageError).toBeUndefined();
      expect(added.totals.tokens?.totalTokens).toBe(233);
      expect(f.recorded()).toHaveLength(2);
      expect(db.listCodexExternalUsage(homeId)).toHaveLength(2);
    } finally { db.close(); }
  });

  it("keeps both provider columns in sync if a database contains both", () => {
    const f = fixture();
    const dbPath = join(f.root, "bridge.db");
    const initial = new DatabaseSync(dbPath);
    try {
      initial.exec(`CREATE TABLE codex_external_usage_snapshots (
        home_id TEXT NOT NULL, thread_id TEXT NOT NULL, provider TEXT NOT NULL, model_provider TEXT NOT NULL, model TEXT,
        source_stamp TEXT NOT NULL, thread_updated_at INTEGER, archived INTEGER NOT NULL, subagent INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER, output_tokens INTEGER NOT NULL,
        captured_at INTEGER NOT NULL, PRIMARY KEY(home_id, thread_id)
      )`);
    } finally { initial.close(); }
    const db = new StateDatabase(dbPath);
    try {
      const row = { homeId: "home", threadId: "thread", provider: "first", model, stamp: "stamp",
        updatedAt: null, archived: false, subagent: false, inputTokens: 10, cachedInputTokens: 2,
        outputTokens: 3, capturedAt: 1, days: [] };
      db.saveCodexExternalUsage(row);
      db.saveCodexExternalUsage({ ...row, provider: "updated", capturedAt: 2 });
      expect(db.listCodexExternalUsage("home")[0].provider).toBe("updated");
      const verify = new DatabaseSync(dbPath);
      try {
        expect(verify.prepare("SELECT provider, model_provider FROM codex_external_usage_snapshots").get())
          .toEqual({ provider: "updated", model_provider: "updated" });
      } finally { verify.close(); }
    } finally { db.close(); }
  });

  it("reuses unchanged persisted totals when daily attribution is incomplete", async () => {
    const f = fixture();
    const undated = f.add("undated", 200, {
      overrides: { updatedAt: Date.parse("2026-01-04T16:00:01Z") / 1000 },
    });
    f.add("partly-dated", 250, {
      overrides: { updatedAt: Date.parse("2026-01-04T16:00:01Z") / 1000 },
    });
    const dbPath = join(f.root, "bridge.db");
    async function reopened() {
      const db = new StateDatabase(dbPath);
      try {
        const result = await f.createService(db).usageSummary.read(new AbortController().signal);
        return { result, stored: db.listCodexExternalUsage(result.homes[0].id) };
      } finally { db.close(); }
    }

    const first = await reopened();
    expect(first.result.totals.tokens?.totalTokens).toBe(480);
    expect(first.result.daily.map(day => day.totalTokens)).toEqual([105]);
    expect(first.result.undatedTokens).toBe(375);
    expect(f.recorded()).toHaveLength(2);

    const unchanged = await reopened();
    expect(unchanged.result.daily).toEqual(first.result.daily);
    expect(unchanged.result.undatedTokens).toBe(375);
    expect(unchanged.stored).toEqual(first.stored);
    expect(f.recorded()).toHaveLength(2);

    appendFileSync(undated.path!, "123");
    f.busy.add(undated.id);
    const busy = await reopened();
    expect(busy.result.totals.tokens?.totalTokens).toBe(480);
    expect(busy.result.groups[0].threads.find(row => row.threadId === undated.id))
      .toMatchObject({ status: "busy", savedAt: expect.any(Number) });
    expect(f.recorded()).toHaveLength(2);

    f.busy.delete(undated.id);
    const changed = await reopened();
    expect(changed.result.totals.tokens?.totalTokens).toBe(483);
    expect(changed.result.undatedTokens).toBe(378);
    expect(f.recorded()).toHaveLength(3);
  });

  it("stops the final viewer's scan on abort and releases the private Home", async () => {
    const f = fixture();
    for (let i = 0; i < 6; i++) f.add("cancel-" + i, 250);
    const controller = new AbortController();
    const active = f.read(controller.signal);
    const until = Date.now() + 3_000;
    while (!f.recorded().length && Date.now() < until) await Bun.sleep(10);
    expect(f.service.usageSummary.progress()).toMatchObject({ sessions: 6 });
    controller.abort();
    await expect(active).rejects.toMatchObject({ name: "AbortError" });
    expect(f.service.usageSummary.progress()).toBeNull();
    expect(f.recorded().length).toBeGreaterThan(0);
    expect(f.recorded().length).toBeLessThan(6);
    for (const replay of f.recorded()) expect(existsSync(replay.dir)).toBe(false);
  });

  it("accepts an earlier usage owner only within a confirmed day-end prefix", async () => {
    const total = { inputTokens: 250, outputTokens: 50, cachedInputTokens: 80 };
    const latest = { turnId: "third", total };
    const page = async () => ({ data: [
      { id: "first", completedAt: Date.parse("2026-12-30T11:00:00Z") / 1000 },
      { id: "second", completedAt: Date.parse("2026-12-30T15:59:59Z") / 1000 },
      { id: "third", completedAt: Date.parse("2026-12-30T16:00:01Z") / 1000 },
    ], nextCursor: null });
    const before = { turnId: "first", total: { inputTokens: 200, outputTokens: 25, cachedInputTokens: 50 } };
    const signal = new AbortController().signal;
    const verified = await readUsageDays({}, latest, page, async throughTurnId => ({ ...before, throughTurnId }), signal);
    expect(verified?.days.map(day => [day.date, day.totalTokens])).toEqual([["2026-12-30", 225], ["2026-12-31", 75]]);
    const ambiguous = await readUsageDays({}, latest, page, async () => before, signal);
    expect(ambiguous?.days).toEqual([]);
    expect(ambiguous?.tokens.totalTokens).toBe(300);
    const reset = await readUsageDays({}, latest, page, async () => ({
      ...before, turnId: "second", total: { ...total, inputTokens: 251 },
    }), signal);
    expect(reset?.days).toEqual([]);
  });

  it("reports failed persistence and retries a cached reading without changing the count", async () => {
    const f = fixture();
    f.add("stored", 160);
    const db = new StateDatabase(":memory:");
    try {
      const warnings: Array<{ message: string; details?: Record<string, unknown> }> = [];
      const logger: Logger = { info() {}, warn: (message, details) => warnings.push({ message, details }), error() {} };
      const service = f.createService(db, logger);
      const save = db.saveCodexExternalUsage.bind(db);
      db.saveCodexExternalUsage = () => { throw new Error("private storage error"); };
      const failed = await service.usageSummary.read(new AbortController().signal);
      expect(failed.storageError).toBe(true);
      expect(failed.totals.tokens?.totalTokens).toBe(175);
      expect(warnings).toEqual([{ message: "failed to access Codex external usage records",
        details: { operation: "write", error: "private storage error" } }]);
      expect(JSON.stringify(failed)).not.toContain("private storage error");
      db.saveCodexExternalUsage = save;
      const retry = await service.usageSummary.read(new AbortController().signal);
      expect(retry.storageError).toBeUndefined();
      expect(retry.daily).toEqual(failed.daily);
      expect(f.recorded()).toHaveLength(1);
      const stored = db.listCodexExternalUsage(retry.homes[0].id)[0];
      expect(stored.days[0].totalTokens).toBe(175);
      save({ ...stored, capturedAt: stored.capturedAt - 1, inputTokens: 125, days: [] });
      expect(db.listCodexExternalUsage(stored.homeId)).toEqual([stored]);
      expect(() => save({ ...stored, capturedAt: stored.capturedAt + 1, days: [...stored.days, ...stored.days] })).toThrow();
      expect(db.listCodexExternalUsage(stored.homeId)).toEqual([stored]);
    } finally { db.close(); }
  });

  it("keeps the summary behind pairing and independent of the account usage API", async () => {
    const f = fixture();
    f.add("web", 125);
    const db = new StateDatabase(":memory:");
    const auth = new WebPairingAuth({ db, allowLocalRequests: false });
    const server = new DashboardServer({ db, auth, codexHistory: f.service, host: "127.0.0.1", port: 0, modes: [],
      cleanupExpiredStagedAttachments: false });
    try {
      const url = await server.start();
      const path = url + "/api/codex/usage-summary";
      expect((await fetch(path)).status).toBe(401);
      expect(f.pages).toHaveLength(0);
      const pairing = await fetch(url + "/api/auth/pairing/claim", { method: "POST",
        headers: { Origin: url, "Content-Type": "application/json" }, body: JSON.stringify({ code: auth.startPairing().code }) });
      const headers = { Cookie: pairing.headers.get("set-cookie")!.split(";")[0] };
      const progress = await fetch(path + "?progress=1", { headers });
      expect(await progress.json()).toEqual({ progress: null });
      expect(f.pages).toHaveLength(0);
      const result = await fetch(path, { headers });
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect(await result.json()).toMatchObject({ dataSource: "codex-external-threads", totals: { counted: 1,
        tokens: { totalTokens: 140 } } });
      expect(db.getCodexUsageSnapshot(f.service.listHomes()[0].id)).toBeNull();
    } finally { await server.stop(); db.close(); }
  });
});
