import { useId, useState, type ReactElement } from "react";

const DELAYS = [
  { minutes: 30, label: "30 分钟" },
  { minutes: 60, label: "1 小时" },
  { minutes: 180, label: "3 小时" },
  { minutes: 300, label: "5 小时" },
] as const;

export function localScheduleTime(at: number): string {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function delayedScheduleTime(minutes: number): string {
  return localScheduleTime(Math.ceil((Date.now() + minutes * 60_000) / 60_000) * 60_000);
}

export function ScheduleTimePicker({ value, onChange, initialMinutes }: { value: string; onChange: (value: string) => void; initialMinutes?: number }): ReactElement {
  const id = useId();
  const [selected, setSelected] = useState<number | null>(initialMinutes ?? null);
  const timestamp = new Date(value).getTime();
  return <div className="schedule-time-picker">
    <div className="schedule-delay-options" role="group" aria-label="快捷延迟时间">
      {DELAYS.map(({ minutes, label }) => <button key={minutes} type="button" aria-pressed={selected === minutes}
        className={selected === minutes ? "is-selected" : undefined} onClick={() => { setSelected(minutes); onChange(delayedScheduleTime(minutes)); }}>{label}</button>)}
    </div>
    <label htmlFor={id}>发送时间</label>
    <input id={id} aria-label="发送时间" type="datetime-local" value={value} onChange={(event) => { setSelected(null); onChange(event.target.value); }} required />
    {Number.isFinite(timestamp) ? <span className="schedule-planned-time">{new Date(timestamp).toLocaleString()} 发送</span> : null}
  </div>;
}
