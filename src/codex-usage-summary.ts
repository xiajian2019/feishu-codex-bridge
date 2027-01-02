import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CODEX_THREAD_SOURCE_KINDS, CodexAppServerClient, type CodexThread } from "./codex-app-server.js";
import type { CodexHistoryHome, CodexHistoryService } from "./codex-history.js";
import { parseTokens, type UsageReading } from "./codex-daily-usage.js";
import type { CodexUsageSummary, DailyTokens, ModelDailyUsage, SessionTokens, UsageModelGroup, UsageSession, UsageSummaryProgress, UsageTotals } from "./codex-usage-summary-types.js";
import type { Logger } from "./types.js";

export interface ExternalUsageSnapshot extends Omit<SessionTokens, "totalTokens"> {
  homeId: string;
  threadId: string;
  provider: string;
  model: string | null;
  stamp: string;
  updatedAt: number | null;
  archived: boolean;
  subagent: boolean;
  capturedAt: number;
  days: DailyTokens[];
}

export interface ExternalUsageStore {
  listCodexExternalUsage(homeId: string): ExternalUsageSnapshot[];
  saveCodexExternalUsage(row: ExternalUsageSnapshot): void;
}

function modelName(thread: CodexThread): string | null {
  return typeof thread.model === "string" ? thread.model.trim() || null : null;
}

type Reader = Pick<CodexHistoryService, "listHomes" | "openSessionReader" | "getWriterStatus">;
interface Candidate {
  home: CodexHistoryHome;
  thread: CodexThread;
  provider: string;
  archived: boolean;
}

const MAX_PER_HOME = 10_000;
const MAX_CACHE = 10_000;

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type SessionResult = UsageSession & { days?: DailyTokens[] };

function sumTokens(sum: SessionTokens, value: SessionTokens): void {
  sum.inputTokens += value.inputTokens;
  sum.outputTokens += value.outputTokens;
  sum.totalTokens += value.totalTokens;
  if (sum.cachedInputTokens === null || value.cachedInputTokens === null) sum.cachedInputTokens = null;
  else sum.cachedInputTokens += value.cachedInputTokens;
}

function totals(rows: UsageSession[]): UsageTotals {
  let tokens: SessionTokens | null = null;
  let counted = 0;
  let busy = 0;
  let saved = 0;
  for (const row of rows) {
    if (row.savedAt !== undefined) saved++;
    else if (row.status === "busy") busy++;
    if (!row.tokens) continue;
    counted++;
    tokens ??= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
    sumTokens(tokens, row.tokens);
  }
  return { sessions: rows.length, counted, ...(saved ? { saved } : {}), busy, unavailable: rows.length - counted - busy, tokens };
}

// thread/list supplies the path. Never accept a rollout path from an HTTP client.
// A compressed rollout can still have its original uncompressed path in the index.
async function sessionFile({ home, thread, archived }: Candidate) {
  if (!thread.path || !isAbsolute(thread.path)) return null;
  const root = join(home.path, archived ? "archived_sessions" : "sessions");
  const path = resolve(thread.path);
  const file = basename(path);
  const date = /^rollout-(\d{4})-(\d{2})-(\d{2})T[\d-]+-/.exec(file);
  if (!date || !file.replace(/\.zst$/, "").endsWith(`-${thread.id}.jsonl`)) return null;
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel.startsWith("..")) return null;
  const homeRoot = await realpath(home.path);
  for (const candidate of path.endsWith(".zst") ? [path] : [path, path + ".zst"]) {
    const info = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info) continue;
    if (!info.isFile() || await realpath(candidate) !== join(homeRoot, relative(home.path, candidate))) return null;
    return {
      path: candidate,
      // Archived copies use normal session placement only inside the disposable Home.
      destination: ["sessions", date[1], date[2], date[3]].join(sep),
      stamp: [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":"),
    };
  }
  return null;
}

interface Scan {
  promise: Promise<CodexUsageSummary>;
  controller: AbortController;
  readers: number;
  progress: UsageSummaryProgress;
}

export class CodexUsageSummaryService {
  private readonly cache = new Map<string, { stamp: string; reading: UsageReading | null; retryAt: number }>();
  private scan?: Scan;

  constructor(
    private readonly history: Reader,
    private readonly executable: string,
    private readonly store?: ExternalUsageStore,
    private readonly logger?: Pick<Logger, "warn">,
  ) {}

  /** Observing progress never initiates a scan or keeps an abandoned scan running. */
  public progress(): UsageSummaryProgress | null {
    return this.scan && !this.scan.controller.signal.aborted ? { ...this.scan.progress } : null;
  }

  /** Share a scan across tabs. Stop scheduling replays when the last viewer leaves. */
  public async read(signal: AbortSignal): Promise<CodexUsageSummary> {
    signal.throwIfAborted();
    if (!this.scan || this.scan.controller.signal.aborted) {
      const controller = new AbortController();
      const progress = { processed: 0, sessions: 0 };
      const promise = this.collect(controller.signal, progress).finally(() => {
        if (this.scan?.controller === controller) this.scan = undefined;
      });
      this.scan = { controller, promise, readers: 0, progress };
    }
    const scan = this.scan;
    scan.readers++;
    const leave = (): void => { if (--scan.readers === 0) scan.controller.abort(); };
    signal.addEventListener("abort", leave, { once: true });
    try {
      const result = await scan.promise;
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", leave);
      if (!signal.aborted) leave();
    }
  }

  private async collect(signal: AbortSignal, progress: UsageSummaryProgress): Promise<CodexUsageSummary> {
    const homes: CodexUsageSummary["homes"] = [];
    const byId = new Map<string, Candidate>();
    for (const home of this.history.listHomes()) {
      signal.throwIfAborted();
      const status = { id: home.id, label: home.label, complete: false };
      homes.push(status);
      if (!home.available) continue;
      try {
        await this.list(home, byId, signal);
        status.complete = true;
      } catch {
        signal.throwIfAborted();
        // Preserve other Homes and successfully listed pages on partial failure.
      }
    }
    // Read only the currently configured Homes. A thread may be indexed in
    // multiple Homes, but only the selected owner may supply its saved counters.
    let storageError = false;
    const reportedStorageFailures = new Set<"read" | "write">();
    const storageFailed = (operation: "read" | "write", error: unknown): void => {
      storageError = true;
      if (reportedStorageFailures.has(operation)) return;
      reportedStorageFailures.add(operation);
      this.logger?.warn("failed to access Codex external usage records", {
        operation, error: error instanceof Error ? error.message : String(error),
      });
    };
    const previous = new Map<string, ExternalUsageSnapshot>();
    if (this.store) {
      for (const home of homes) {
        try {
          for (const saved of this.store.listCodexExternalUsage(home.id)) {
            const live = byId.get(saved.threadId);
            if (live && (live.home.id !== saved.homeId || live.provider !== saved.provider
              || modelName(live.thread) !== saved.model)) continue;
            if (!parseTokens(saved) || saved.provider === "openai" || saved.homeId !== home.id) continue;
            const last = previous.get(saved.threadId);
            if (!last || last.capturedAt < saved.capturedAt) previous.set(saved.threadId, saved);
          }
        } catch (error) { storageFailed("read", error); }
      }
    }
    const save = (record: ExternalUsageSnapshot): void => {
      try { this.store?.saveCodexExternalUsage(record); }
      catch (error) { storageFailed("write", error); }
    };
    const candidates = [...byId.values()].sort((a, b) => (b.thread.updatedAt ?? 0) - (a.thread.updatedAt ?? 0));
    const rows: SessionResult[] = [];
    progress.sessions = candidates.length;
    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < candidates.length) {
        signal.throwIfAborted();
        const i = index++;
        const candidate = candidates[i];
        const saved = previous.get(candidate.thread.id);
        const row = await this.session(candidate, signal, saved, save);
        rows[i] = !row.tokens && saved && row.status !== "fork"
          ? { ...row, savedAt: saved.capturedAt, tokens: parseTokens(saved), days: saved.days }
          : row;
        progress.processed++;
      }
    };
    // Even after cancellation, wait for both private directories to be removed.
    const workers = await Promise.allSettled([worker(), worker()]);
    signal.throwIfAborted();
    for (const result of workers) if (result.status === "rejected") throw result.reason;

    const groups = new Map<string, UsageModelGroup>();
    const daily = new Map<string, ModelDailyUsage>();
    const add = (provider: string, model: string | null, { days, ...row }: SessionResult): void => {
      for (const day of days ?? []) {
        const key = JSON.stringify([day.date, provider, model]);
        const sum = daily.get(key);
        if (sum) sumTokens(sum, day);
        else daily.set(key, { ...day, provider, model });
      }
      const key = JSON.stringify([provider, model]);
      let group = groups.get(key);
      if (!group) {
        group = { provider, model, threads: [], totals: totals([]) };
        groups.set(key, group);
      }
      group.threads.push(row);
    };
    for (const [i, row] of rows.entries()) {
      const { provider, thread } = candidates[i];
      add(provider, modelName(thread), row);
    }
    // A removed or temporarily unlisted session must not erase known spend.
    for (const saved of previous.values()) {
      if (byId.has(saved.threadId)) continue;
      const { homeId, threadId, updatedAt, archived, subagent, capturedAt } = saved;
      const row: SessionResult = { homeId, threadId, updatedAt, archived, subagent,
        status: "saved", savedAt: capturedAt, tokens: parseTokens(saved), days: saved.days };
      rows.push(row);
      add(saved.provider, saved.model, row);
    }
    for (const group of groups.values()) group.totals = totals(group.threads);
    const aggregate = totals(rows);
    const series = [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));
    return {
      generatedAt: new Date().toISOString(), dataSource: "codex-external-threads", homes, totals: aggregate,
      timeZone: "Asia/Shanghai", daily: series,
      undatedTokens: (aggregate.tokens?.totalTokens ?? 0) - series.reduce((sum, day) => sum + day.totalTokens, 0),
      ...(storageError ? { storageError: true } : {}),
      groups: [...groups.values()].sort((a, b) => (b.totals.tokens?.totalTokens ?? -1) - (a.totals.tokens?.totalTokens ?? -1)),
    };
  }

  private async list(home: CodexHistoryHome, byId: Map<string, Candidate>, signal: AbortSignal): Promise<void> {
    const client = this.history.openSessionReader(home.id);
    let closing: Promise<void> | undefined;
    const abort = (): void => { closing = client.close(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      let scanned = 0;
      for (const archived of [false, true]) {
        const seen = new Set<string>();
        let cursor: string | null = null;
        do {
          signal.throwIfAborted();
          const page = await client.listThreads({
            modelProviders: [], sourceKinds: [...CODEX_THREAD_SOURCE_KINDS], useStateDbOnly: true,
            sortKey: "updated_at", sortDirection: "desc", archived, limit: 200, cursor,
          });
          for (const thread of page.data) {
            if (++scanned > MAX_PER_HOME) throw new Error("Session scan limit reached");
            const provider = thread.modelProvider?.trim();
            if (!provider || provider === "openai" || thread.ephemeral) continue;
            if (!/^[a-zA-Z0-9_-]{1,160}$/.test(thread.id)) continue;
            const previous = byId.get(thread.id);
            if (previous && (previous.thread.updatedAt ?? 0) >= (thread.updatedAt ?? 0)) continue;
            byId.set(thread.id, { home, thread, provider, archived });
          }
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error("Repeated session cursor");
          if (cursor) seen.add(cursor);
        } while (cursor);
      }
    } finally {
      signal.removeEventListener("abort", abort);
      await (closing ?? client.close());
    }
  }

  private async session(
    candidate: Candidate, signal: AbortSignal, previous: ExternalUsageSnapshot | undefined,
    save: (record: ExternalUsageSnapshot) => void,
  ): Promise<SessionResult> {
    const { home, thread, provider, archived } = candidate;
    const row: UsageSession = {
      homeId: home.id, threadId: thread.id, updatedAt: counter(thread.updatedAt) ? thread.updatedAt : null,
      archived, subagent: Boolean(thread.parentThreadId || (thread.source && typeof thread.source === "object"
        && "subAgent" in thread.source)), status: "unavailable", tokens: null,
    };
    // A fork can inherit counters from its parent. We have no reliable pre-fork baseline.
    if (thread.forkedFromId) return { ...row, status: "fork" };
    if (thread.status?.type === "active") return { ...row, status: "busy" };
    try {
      const writer = await this.history.getWriterStatus(home.id, thread.id);
      if (writer.state === "busy") return { ...row, status: "busy" };
      if (writer.state !== "available") return { ...row, status: "unknownWriter" };
      signal.throwIfAborted();
      const source = await sessionFile(candidate);
      if (!source) return { ...row, status: "missing" };
      const key = JSON.stringify([home.id, thread.id, provider, modelName(thread)]);
      const cached = this.cache.get(key);
      // A known total remains valid even when some usage could not be dated.
      // Replaying an unchanged file cannot recover a missing boundary reliably.
      if (previous?.stamp === source.stamp) {
        return { ...row, status: "counted", tokens: parseTokens(previous), days: previous.days };
      }
      const capturedAt = Date.now();
      const record = (reading: UsageReading | null): SessionResult => {
        if (!reading) return row;
        const { tokens, days } = reading;
        const { inputTokens, cachedInputTokens, outputTokens } = tokens;
        // Keep earlier verified days if this version cannot recover as many
        // boundaries. Any remaining spend is explicitly reported as undated.
        const keepEarlier = previous && previous.days.length > days.length
          && previous.inputTokens <= inputTokens && previous.outputTokens <= outputTokens;
        const dated = keepEarlier ? previous.days : days;
        save({ homeId: home.id, threadId: thread.id, provider, model: modelName(thread), stamp: source.stamp,
          updatedAt: row.updatedAt, archived, subagent: row.subagent, inputTokens, cachedInputTokens, outputTokens,
          capturedAt, days: dated });
        return { ...row, status: "counted", tokens, days: dated };
      };
      if (cached?.stamp === source.stamp && (cached.reading || cached.retryAt > capturedAt)) {
        return record(cached.reading);
      }

      // Codex owns the storage format. Copy opaque bytes only; the original Home
      // never receives a resume, a write lock, a new turn, or an unarchive request.
      const directory = await mkdtemp(join(tmpdir(), "bridge-usage-"));
      try {
        const dest = join(directory, source.destination);
        await mkdir(dest, { recursive: true });
        await copyFile(source.path, join(dest, basename(source.path)), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        if ((await sessionFile(candidate))?.stamp !== source.stamp) return { ...row, status: "busy" };
        const reading = await CodexAppServerClient.replayUsage(this.executable, directory, thread, provider, signal);
        signal.throwIfAborted();
        if (this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { stamp: source.stamp, reading, retryAt: Date.now() + 60_000 });
        return record(reading);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } catch {
      signal.throwIfAborted();
      return { ...row, status: "readError" };
    }
  }
}
