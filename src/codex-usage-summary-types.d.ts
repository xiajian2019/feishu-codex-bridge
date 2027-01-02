/** Local external-provider threads. These counters never feed account usage or quota. */
export interface SessionTokens {
  inputTokens: number;
  cachedInputTokens: number | null;
  outputTokens: number;
  totalTokens: number;
}

export interface DailyTokens extends SessionTokens {
  date: string;
}

export interface ModelDailyUsage extends DailyTokens {
  provider: string;
  model: string | null;
}

export interface UsageSession {
  homeId: string;
  threadId: string;
  updatedAt: number | null;
  archived: boolean;
  subagent: boolean;
  /** Present only when the live reading failed or the thread is no longer indexed. */
  savedAt?: number;
  status: "saved" | "counted" | "busy" | "unavailable" | "fork" | "unknownWriter" | "missing" | "readError";
  tokens: SessionTokens | null;
}

export interface UsageTotals {
  sessions: number;
  counted: number;
  saved?: number;
  busy: number;
  unavailable: number;
  tokens: SessionTokens | null;
}

export interface UsageModelGroup {
  provider: string;
  model: string | null;
  totals: UsageTotals;
  threads: UsageSession[];
}

export interface UsageSummaryProgress {
  processed: number;
  sessions: number;
}

export interface CodexUsageSummary {
  generatedAt: string;
  dataSource: "codex-external-threads";
  storageError?: boolean;
  homes: { id: string; label: string; complete: boolean }[];
  totals: UsageTotals;
  groups: UsageModelGroup[];
  timeZone: "Asia/Shanghai";
  daily: ModelDailyUsage[];
  undatedTokens: number;
}
