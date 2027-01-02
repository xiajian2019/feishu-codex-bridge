import type { DailyTokens, SessionTokens } from "./codex-usage-summary-types.js";

export interface UsageReading {
  tokens: SessionTokens;
  days: DailyTokens[];
}

export interface UsageCheckpoint {
  turnId: string;
  throughTurnId?: string;
  total: unknown;
}

interface DayEnd {
  id: string;
  ids: Set<string>;
  date: string;
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseTokens(raw: unknown): SessionTokens | null {
  if (!raw || typeof raw !== "object") return null;
  const { inputTokens, cachedInputTokens, outputTokens } = raw as Partial<SessionTokens>;
  if (!counter(inputTokens) || !counter(outputTokens) || !counter(inputTokens + outputTokens)) return null;
  if (cachedInputTokens != null && (!counter(cachedInputTokens) || cachedInputTokens > inputTokens)) return null;
  return { inputTokens, cachedInputTokens: cachedInputTokens ?? null, outputTokens, totalTokens: inputTokens + outputTokens };
}

// A stable Beijing day even when Bridge runs on a host in another timezone.
const beijingDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

function day(seconds: unknown): string | null {
  return counter(seconds) && seconds > 0 && seconds < 253_402_214_400 ? beijingDate.format(seconds * 1_000) : null;
}

function difference(end: SessionTokens, start?: SessionTokens): SessionTokens | null {
  if (!start) return end;
  return parseTokens({
    inputTokens: end.inputTokens - start.inputTokens,
    outputTokens: end.outputTokens - start.outputTokens,
    cachedInputTokens: start.cachedInputTokens === null || end.cachedInputTokens === null
      ? null : end.cachedInputTokens - start.cachedInputTokens,
  });
}

/** Obtain only turn times. A page boundary must never be treated as a day boundary. */
async function dayEnds(
  latestTurnId: string, page: (cursor: string | null) => Promise<{ data: unknown[]; nextCursor: string | null }>,
): Promise<DayEnd[]> {
  const seen = new Set<string>();
  const ends: DayEnd[] = [];
  let cursor: string | null = null;
  do {
    const result = await page(cursor);
    for (const raw of result.data) {
      const turn = raw as { id?: unknown; completedAt?: unknown };
      const date = day(turn?.completedAt);
      if (typeof turn?.id !== "string" || !date) return [];
      const last = ends.at(-1);
      if (last && last.date > date) return [];
      if (last?.date === date) {
        last.id = turn.id;
        last.ids.add(turn.id);
      } else ends.push({ id: turn.id, date, ids: new Set([turn.id]) });
      if (turn.id === latestTurnId) return ends;
    }
    cursor = result.nextCursor;
    if (cursor && seen.has(cursor)) return [];
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [];
}

export async function readUsageDays(
  thread: { createdAt?: number; updatedAt?: number }, latest: UsageCheckpoint,
  page: Parameters<typeof dayEnds>[1],
  through: (turnId: string) => Promise<UsageCheckpoint | null>,
  signal: AbortSignal,
): Promise<UsageReading | null> {
  const tokens = parseTokens(latest.total);
  if (!tokens) return null;
  const created = day(thread.createdAt);
  if (created && created === day(thread.updatedAt)) return { tokens, days: [{ date: created, ...tokens }] };

  // The last usage may precede the last turn, e.g. after an interrupted request.
  const days: DailyTokens[] = [];
  try {
    const ends = await dayEnds(latest.turnId, page);
    let previous: SessionTokens | undefined;
    for (const end of ends) {
      signal.throwIfAborted();
      const sample = end.id === latest.turnId ? latest : await through(end.id);
      // Codex can attribute a restored count to an earlier turn that day.
      // Only accept that case when the fork independently confirms its exact end.
      if (!sample || (sample.turnId !== end.id
        && (sample.throughTurnId !== end.id || !end.ids.has(sample.turnId)))) break;
      const cumulative = parseTokens(sample.total);
      if (!cumulative || !difference(tokens, cumulative)) break;
      const delta = difference(cumulative, previous);
      if (!delta) break;
      days.push({ date: end.date, ...delta });
      previous = cumulative;
    }
  } catch {
    // A missing history capability must not turn known usage into a fabricated daily spike.
    signal.throwIfAborted();
  }
  return { tokens, days };
}
