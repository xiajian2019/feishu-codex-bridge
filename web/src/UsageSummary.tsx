import { useEffect, useState, type ReactElement } from "react";
import { Link } from "react-router";
import type { CodexUsageSummary, SessionTokens, UsageModelGroup, UsageSession, UsageSummaryProgress } from "../../src/codex-usage-summary-types.js";
import { ExternalUsageChart } from "./ExternalUsageChart.js";
import { formatSummaryTotal } from "./codex-usage-utils.js";
import { fetchCodexUsageProgress, fetchCodexUsageSummary } from "./api.js";
import { startForegroundPolling } from "./foreground-polling.js";

export function useUsageSummary(enabled: boolean) {
  const [data, setData] = useState<CodexUsageSummary | null>(null);
  const [progress, setProgress] = useState<UsageSummaryProgress | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    return startForegroundPolling(async (signal) => {
      setLoading(true);
      setError(null);
      setProgress(null);
      let finished = false;
      const check = async (): Promise<void> => {
        if (signal.aborted || finished) return;
        try {
          const result = await fetchCodexUsageProgress(signal);
          if (!signal.aborted && !finished) setProgress(result.progress);
        } catch { /* The summary request owns error reporting. */ }
        if (!signal.aborted && !finished) timer = setTimeout(check, 1_500);
      };
      let timer = setTimeout(check, 1_200);
      try {
        const result = await fetchCodexUsageSummary(signal);
        if (!signal.aborted) setData(result);
      } catch (cause) {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : "读取用量汇总失败");
      } finally {
        finished = true;
        clearTimeout(timer);
        if (!signal.aborted) setLoading(false);
      }
      // A replay scan runs on entry, refresh or foreground recovery, never on a timer.
      return false;
    }, 60_000);
  }, [enabled, revision]);
  return { data, loading, progress, error, refresh: () => setRevision((value) => value + 1) };
}

const numberFormat = new Intl.NumberFormat("zh-CN");
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const statusText: Record<UsageSession["status"], string> = {
  saved: "历史记录", counted: "已统计", busy: "使用中", unavailable: "用量未知", fork: "分叉未计入",
  unknownWriter: "占用状态未知", missing: "文件不可用", readError: "读取失败",
};
const tokenColumns = [
  ["inputTokens", "输入"], ["cachedInputTokens", "缓存命中"], ["outputTokens", "输出"], ["totalTokens", "总计"],
] as const;

function count(value?: number | null): string {
  return value == null ? "—" : numberFormat.format(value);
}

function TokenColumns({ tokens, exact = true }: { tokens: SessionTokens | null; exact?: boolean }): ReactElement {
  return <>{tokenColumns.map(([key, label]) => <span className={key === "totalTokens" ? "usage-amount is-total" : "usage-amount"} key={key}>
    <small aria-hidden="true">{label}</small>
    <b title={key === "totalTokens" ? formatSummaryTotal(tokens?.totalTokens, true) : undefined}>
      <span className="sr-only">{label} </span>
      {key === "totalTokens" && !exact ? formatSummaryTotal(tokens?.totalTokens) : count(tokens?.[key])}
    </b>
  </span>)}</>;
}

function SessionDetails({ group, homes }: { group: UsageModelGroup; homes: CodexUsageSummary["homes"] }): ReactElement {
  const [home, setHome] = useState("");
  const [showAll, setShowAll] = useState(true);
  const visible = home ? group.threads.filter((thread) => thread.homeId === home) : group.threads;
  const [limit, setLimit] = useState(10);
  const rows = showAll ? visible : visible.filter((row) => !row.subagent);
  const main = visible.filter((row) => !row.subagent).length;
  return <div className="usage-session-list">
    <div className="usage-list-filters">
      <span>{main} 个主会话 · {visible.length - main} 个子任务</span>
      {visible.length > main ? <label><input type="checkbox" checked={showAll}
        onChange={(event) => { setShowAll(event.currentTarget.checked); setLimit(10); }} />显示子任务</label> : null}
      {homes.length > 1 ? <select value={home} aria-label="按 Home 查看会话"
        onChange={(event) => { setHome(event.currentTarget.value); setLimit(10); }}>
        <option value="">全部 Home</option>
        {homes.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select> : null}
    </div>
    {rows.slice(0, limit).map((row) => <SessionRow key={row.threadId} row={row}
      label={homes.find((item) => item.id === row.homeId)?.label ?? "未知"} />)}
    {rows.length === 0 ? <p className="muted">{visible.length ? "此处仅有子任务。" : "此 Home 没有该模型的会话。"}</p> : null}
    {rows.length > limit ? <button className="usage-more" type="button" onClick={() => setLimit(limit + 20)}>
      加载更多（剩余 {rows.length - limit}）
    </button> : null}
  </div>;
}

function SessionRow({ row, label }: { row: UsageSession; label: string }): ReactElement {
  const date = row.savedAt ? new Date(row.savedAt) : row.updatedAt === null ? null : new Date(row.updatedAt * 1_000);
  const name = `${label} · ${row.subagent ? "子任务" : "会话"} ${row.threadId.slice(-8)}`;
  return <div className="usage-row usage-session">
    <div className="usage-row-name">
      {row.status === "saved" || row.status === "missing" ? <span>{name}</span>
        : <Link to={`/codex-history/${encodeURIComponent(row.homeId)}/${encodeURIComponent(row.threadId)}`} title={row.threadId}>{name}</Link>}
      <small>{date && Number.isFinite(date.getTime()) ? `${row.savedAt ? "沿用" : "更新于"} ${dateFormat.format(date)}` : "时间未知"}{row.archived ? " · 已归档" : ""}</small>
    </div>
    <span className="usage-session-status">{statusText[row.status]}</span>
    <TokenColumns tokens={row.tokens} />
  </div>;
}

function ModelRow({ group, summary, exact }: { group: UsageModelGroup; summary: CodexUsageSummary; exact: boolean }): ReactElement {
  const [open, setOpen] = useState(false);
  const { counted, sessions, tokens } = group.totals;
  return <div className="usage-group">
    <button className="usage-row usage-model" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="usage-row-name">
        <span className="usage-provider">{group.provider}</span>
        <strong>{group.model ?? "模型未知"}</strong>
      </span>
      <span className="usage-coverage"><small aria-hidden="true">已统计</small><span className="sr-only">已统计会话 </span>{counted} / {sessions}</span>
      <TokenColumns tokens={tokens} exact={exact} />
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m5 3 5 5-5 5"
        fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
    {open ? <SessionDetails group={group} homes={summary.homes} /> : null}
  </div>;
}

export function UsageSummary({ data, error, loading, progress }: ReturnType<typeof useUsageSummary>): ReactElement {
  const [exact, setExact] = useState(false);
  const incomplete = data?.homes.filter((home) => !home.complete).map((home) => home.label) ?? [];
  const totals = data?.totals;
  const tokens = totals?.tokens;
  const hitRate = tokens?.inputTokens && tokens.cachedInputTokens !== null
    ? `${(100 * tokens.cachedInputTokens / tokens.inputTokens).toFixed(1)}%` : null;
  return <div className="usage-summary" aria-busy={loading}>
    {error && <div className="codex-usage-error" role="alert">{error}{data ? " 当前显示上次结果。" : ""}</div>}
    {loading && (progress?.sessions ? <div className="usage-scan-progress" role="status">
      <span>正在汇总外部模型会话 · {progress.processed} / {progress.sessions}</span>
      <progress aria-label="会话读取进度" max={progress.sessions} value={progress.processed} />
    </div> : !data && <div className="codex-usage-empty" role="status">正在读取本机外部模型会话…</div>)}
    {incomplete.length > 0 && <p role="status" className="usage-partial">部分会话列表未读全（{incomplete.join("、")}），可能缺少新用量。</p>}
    {data?.storageError && <p role="alert" className="usage-partial">用量记录读写失败，部分数据可能尚未保存，请稍后刷新。</p>}
    {data && totals && (totals.sessions === 0
      ? <div className="codex-usage-empty">{incomplete.length ? "暂无可用的会话数据。" : "没有找到外部模型会话。"}</div>
      : <>
        <section className="codex-usage-overview usage-summary-overview">
          <div className="usage-summary-heading">
            <h2>外部模型</h2>
            <span>已统计 {totals.counted} / {totals.sessions} 个会话</span>
            {totals.saved && <span>其中沿用历史 {totals.saved}</span>}
            {totals.busy > 0 && <span>使用中 {totals.busy}</span>}
            {totals.unavailable > 0 && <span>未计入 {totals.unavailable}</span>}
            <label className="usage-exact"><input type="checkbox" checked={exact} onChange={event => setExact(event.currentTarget.checked)} />精确值</label>
          </div>
          <div className="usage-summary-metrics">
            <div><span>累计用量</span><strong title={formatSummaryTotal(tokens?.totalTokens, true)}>{formatSummaryTotal(tokens?.totalTokens, exact)}</strong></div>
            <div><span>输入</span><strong>{count(tokens?.inputTokens)}</strong></div>
            <div><span>缓存命中{hitRate && <em>{hitRate}</em>}</span><strong>{count(tokens?.cachedInputTokens)}</strong></div>
            <div><span>输出</span><strong>{count(tokens?.outputTokens)}</strong></div>
          </div>
        </section>
        {data.undatedTokens > 0 && <p className="codex-usage-note">另有 {formatSummaryTotal(data.undatedTokens, exact)} 无法确定日期，已计入累计用量，未列入图表。</p>}
        {!!data.daily?.length && <ExternalUsageChart daily={data.daily} exact={exact} />}
        <section className="usage-breakdown" aria-label="各模型会话用量">
          <div className="usage-row usage-columns" aria-hidden="true">
            <span>服务商 / 模型</span><span>已统计 / 会话</span>
            {tokenColumns.map(([key, label]) => <span key={key}>{label}</span>)}
          </div>
          {data.groups.map((group) => <ModelRow key={JSON.stringify([group.provider, group.model])} group={group} summary={data} exact={exact} />)}
        </section>
        <p className="codex-usage-note">按本机外部模型会话累计，含已归档会话和独立子任务。总计为输入与输出之和，输入已含缓存命中。读取不到新用量时沿用已保存的记录。分叉会话和没有有效记录的会话不计入。</p>
      </>)}
  </div>;
}
