import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { ModelDailyUsage } from "../../src/codex-usage-summary-types.js";
import { formatSummaryTotal } from "./codex-usage-utils.js";

const colors = ["#319269", "#5687d0", "#dc9042", "#9673cf", "#2d9ca6", "#d36c83", "#829448", "#98816c"];

interface ChartDay {
  date: string;
  total: number;
  parts: Array<ModelDailyUsage & { color: string }>;
}

function modelKey(row: ModelDailyUsage): string {
  return JSON.stringify([row.provider, row.model]);
}

function chartDays(rows: ModelDailyUsage[], provider: string, model: string): ChartDay[] {
  const days = new Map<string, ChartDay>();
  const palette = new Map<string, string>();
  for (const row of rows) {
    const key = modelKey(row);
    if (!palette.has(key)) palette.set(key, colors[palette.size % colors.length]);
    if ((provider && row.provider !== provider) || (model && (row.model ?? "模型未知") !== model)) continue;
    const day: ChartDay = days.get(row.date) ?? { date: row.date, total: 0, parts: [] };
    day.parts.push({ ...row, color: palette.get(key)! });
    day.total += row.totalTokens;
    days.set(row.date, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function DayBar({ day, peak, active, select }: {
  day: ChartDay; peak: number; active: boolean; select: () => void;
}): ReactElement {
  let base = 100;
  const label = `${day.date} · ${formatSummaryTotal(day.total, true)}`;
  return <button type="button" className="usage-day" aria-label={label} title={label} aria-pressed={active} onClick={select}>
    <svg viewBox="0 0 32 100" preserveAspectRatio="none" aria-hidden="true">
      {day.parts.map((row) => {
        const height = peak > 0 ? row.totalTokens / peak * 100 : 0;
        base -= height;
        return <rect key={modelKey(row)} x="0" y={base} width="32" height={height} fill={row.color} />;
      })}
    </svg>
    <span>{day.date.slice(5).replace("-", "/")}</span>
  </button>;
}

function axis(value: number): string {
  return formatSummaryTotal(Math.round(value)).replace(" Token", "").replace(" ", "");
}

export function ExternalUsageChart({ daily, exact }: { daily: ModelDailyUsage[]; exact: boolean }): ReactElement {
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [date, setDate] = useState("");
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 760px)");
    const change = () => setCompact(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);

  const providers = [...new Set(daily.map(row => row.provider))].sort();
  const models = [...new Set(daily.filter(row => !provider || row.provider === provider).map(row => row.model))].sort();
  const days = useMemo(() => chartDays(daily, provider, model), [daily, provider, model]);
  const selectedIndex = date ? days.findIndex(day => day.date === date) : -1;
  const index = selectedIndex < 0 ? days.length - 1 : selectedIndex;
  const selected = days[index];
  const size = compact ? 7 : 14;
  const end = days.length - Math.floor((days.length - 1 - index) / size) * size;
  const start = Math.max(0, end - size);
  const visible = days.slice(start, end);
  const peak = Math.max(0, ...visible.map(day => day.total));
  const legend = new Map(visible.flatMap(day => day.parts).map(row => [modelKey(row), row]));

  return <section className="codex-usage-overview usage-daily" aria-label="每日模型用量">
    <div className="usage-daily-heading">
      <div><h2>每日消耗</h2><span>北京时间 · 仅显示有记录的日期</span></div>
      <div className="usage-daily-filters">
        <select aria-label="服务商" title="model_provider" value={provider}
          onChange={event => {
            const next = event.currentTarget.value;
            setProvider(next);
            if (next && model && !daily.some(row => row.provider === next && (row.model ?? "模型未知") === model)) {
              setModel("");
            }
          }}>
          <option value="">全部服务商</option>
          {providers.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
        <select aria-label="模型" value={model} onChange={event => setModel(event.currentTarget.value)}>
          <option value="">全部模型</option>
          {models.map(item => <option key={item ?? "模型未知"} value={item ?? "模型未知"}>{item ?? "模型未知"}</option>)}
        </select>
      </div>
    </div>
    {selected ? <div className="usage-daily-content">
      <div className="usage-daily-plot">
        <div className="usage-daily-range">
          <span>{visible[0].date}{visible.length > 1 && ` 至 ${visible[visible.length - 1].date}`}</span>
          {days.length > size && <div>
            <button type="button" disabled={!start} aria-label="查看更早的用量" onClick={() => setDate(days[start - 1].date)}>‹</button>
            <button type="button" disabled={end === days.length} aria-label="查看更近的用量"
              onClick={() => setDate(days[end + size - 1].date)}>›</button>
          </div>}
        </div>
        <div className="usage-daily-graph">
          <div className="usage-daily-axis" aria-hidden="true">
            <span>{axis(peak)}</span><span>{axis(peak / 2)}</span><span>0</span>
          </div>
          <div className="usage-day-bars" role="group" aria-label="选择日期查看模型消耗">
            {visible.map(day => <DayBar key={day.date} day={day} peak={peak} active={day === selected} select={() => setDate(day.date)} />)}
          </div>
        </div>
        {legend.size > 1 && <ul className="usage-daily-legend" aria-label="服务商和模型图例">
          {[...legend.entries()].map(([key, row]) => <li key={key}>
            <svg width="10" height="10" aria-hidden="true"><circle cx="5" cy="5" r="5" fill={row.color} /></svg>
            <span>{row.provider} / {row.model ?? "模型未知"}</span>
          </li>)}
        </ul>}
      </div>
      <div className="usage-daily-detail" aria-live="polite">
        <div className="usage-day-total">
          <time dateTime={selected.date}>{selected.date}</time>
          <strong title={formatSummaryTotal(selected.total, true)}>{formatSummaryTotal(selected.total, exact)}</strong>
        </div>
        {selected.parts.map(row => <div key={modelKey(row)} className="usage-day-item">
          <svg width="10" height="10" aria-hidden="true"><circle cx="5" cy="5" r="5" fill={row.color} /></svg>
          <span><small>{row.provider}</small>{row.model ?? "模型未知"}</span>
          <b title={formatSummaryTotal(row.totalTokens, true)}>{formatSummaryTotal(row.totalTokens, exact)}</b>
        </div>)}
      </div>
    </div> : <p className="muted">所选服务商和模型暂无每日用量。</p>}
  </section>;
}
