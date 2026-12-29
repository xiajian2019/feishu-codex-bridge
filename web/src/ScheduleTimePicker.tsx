import { useId, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { delayedScheduleTime, resolveScheduleTime, scheduleDay, type ScheduleTime } from "./schedule-time.js";
import { useMobileBack } from "./use-mobile-back.js";

const DELAYS = [30, 60, 120, 180, 240, 300];
const DAYS = ["今天", "明天", "后天"];
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const digits = (n: number): string => String(n).padStart(2, "0");

function ScheduleCalendar({ date, today, select }: {
  date: string | null; today: string; select: (day: string) => void;
}): ReactElement {
  const [month, setMonth] = useState(() => (date && date > today ? date : today).slice(0, 7));
  const [year, monthNumber] = month.split("-").map(Number);
  const first = new Date(year, monthNumber - 1, 1).getDay();
  const count = new Date(year, monthNumber, 0).getDate();
  const move = (offset: number): void => {
    const next = new Date(year, monthNumber - 1 + offset, 1);
    setMonth(`${next.getFullYear()}-${digits(next.getMonth() + 1)}`);
  };

  return <div className="schedule-calendar">
    <div className="schedule-month">
      <button type="button" aria-label="上个月" disabled={month <= today.slice(0, 7)} onClick={() => move(-1)}>‹</button>
      <strong aria-live="polite">{year} 年 {monthNumber} 月</strong>
      <button type="button" aria-label="下个月" disabled={month === "9999-12"} onClick={() => move(1)}>›</button>
    </div>
    <div className="schedule-days">
      {WEEK.map((day) => <span key={day}>{day}</span>)}
      {Array.from({ length: count }, (_, index) => {
        const day = `${month}-${digits(index + 1)}`;
        return <button key={day} type="button" aria-label={day} aria-pressed={date === day}
          aria-current={day === today ? "date" : undefined} disabled={day < today}
          style={index === 0 ? { gridColumnStart: first + 1 } : undefined}
          onClick={() => select(day)}>{index + 1}</button>;
      })}
    </div>
  </div>;
}

function ScheduleClock({ time, select }: {
  time: string | null; select: (time: string, close: boolean) => void;
}): ReactElement {
  const [hour, minute] = (time ?? "00:00").split(":");
  return <div className="schedule-clock">
    <span>小时</span>
    <div className="schedule-clock-grid">
      {Array.from({ length: 24 }, (_, index) => {
        const h = digits(index);
        return <button key={h} type="button" aria-label={`${h} 时`} aria-pressed={!!time && hour === h}
          onClick={() => select(`${h}:${minute}`, false)}>{h}</button>;
      })}
    </div>
    <div className="schedule-minute-adjust">
      <span>分钟</span>
      <button type="button" aria-label="减少 1 分钟" disabled={!time || minute === "00"}
        onClick={() => select(`${hour}:${digits(Number(minute) - 1)}`, false)}>−</button>
      <strong>{time ? minute : "–"}</strong>
      <button type="button" aria-label="增加 1 分钟" disabled={!time || minute === "59"}
        onClick={() => select(`${hour}:${digits(Number(minute) + 1)}`, false)}>+</button>
    </div>
    <div className="schedule-clock-grid">
      {Array.from({ length: 12 }, (_, index) => {
        const m = digits(index * 5);
        return <button key={m} type="button" aria-label={`${m} 分`} aria-pressed={!!time && minute === m}
          onClick={() => select(`${hour}:${m}`, true)}>{m}</button>;
      })}
    </div>
  </div>;
}

export function ScheduleTimePicker({ value, onChange }: {
  value: ScheduleTime; onChange: (next: ScheduleTime) => void;
}): ReactElement {
  const id = useId();
  const [panel, setPanel] = useState<"date" | "time" | null>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  useMobileBack(panel !== null, () => setPanel(null), 100, { restoreFocus: false });
  useLayoutEffect(() => {
    const picker = pickerRef.current;
    if (!picker) return;
    const form = picker.closest("form");
    const dialog = picker.closest(".dashboard-modal");
    // When editing a card near the bottom, keep the expanded choices in view.
    const visible = form && dialog && form.offsetHeight < dialog.clientHeight ? form : picker;
    visible.scrollIntoView({ block: "nearest" });
  }, [panel]);
  const now = Date.now();
  const { date, time, at, error } = resolveScheduleTime(value, now);
  const days = DAYS.map((_, index) => scheduleDay(index, now));
  const dayLabel = date && DAYS[days.indexOf(date)];
  const edit = (field: "date" | "time", raw: string): void => {
    const pair = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2})[T\s]+(\d{1,2}:\d{2})(?::00)?$/.exec(raw.trim().normalize("NFKC"));
    onChange(pair ? { date: pair[1], time: pair[2] } : { date: value.date, time: value.time, [field]: raw });
  };
  const selectDate = (day: string): void => {
    onChange({ date: day, time: value.time });
    setPanel(null);
  };

  return <div ref={pickerRef} className="schedule-time-picker" onKeyDown={(event) => {
    if (event.key === "Escape" && panel) {
      event.preventDefault(); event.stopPropagation();
      document.getElementById(`${id}-${panel}`)?.focus();
      setPanel(null);
    }
  }}>
    <div className="schedule-delay-options" role="group" aria-label="快捷延迟时间">
      {DELAYS.map((minutes) => <button key={minutes} type="button" aria-pressed={value.delayMinutes === minutes}
        onClick={() => { onChange(delayedScheduleTime(minutes)); setPanel(null); }}>
        {minutes < 60 ? `${minutes}min` : `${minutes / 60}h`}
      </button>)}
    </div>
    <div className="schedule-date-shortcuts" role="group" aria-label="快捷日期">
      <span>发送时间</span>
      {DAYS.map((day, index) => <button key={day} type="button" aria-pressed={date === days[index]}
        onClick={() => selectDate(scheduleDay(index))}>{day}</button>)}
    </div>
    <div className="schedule-fields">
      {(["date", "time"] as const).map((field) => {
        const isDate = field === "date";
        const formatted = isDate ? date : time;
        return <div key={field} className="schedule-field">
          <input type="text" inputMode="numeric" autoComplete="off" spellCheck={false}
            aria-label={isDate ? "发送日期" : "发送时间"} aria-describedby={`${id}-preview`}
            title={isDate ? "输入日期，支持 YYYY-MM-DD 或 YYYYMMDD" : "输入时间，如 09:30 或 0930"}
            placeholder={isDate ? "YYYY-MM-DD" : "HH:mm"} value={value[field]} aria-invalid={!formatted || (!isDate && !!date && !!error)}
            onFocus={(event) => { setPanel(null); event.currentTarget.select(); }}
            onChange={(event) => edit(field, event.target.value)}
            onBlur={() => { if (formatted && formatted !== value[field]) edit(field, formatted); }} />
          <button id={`${id}-${field}`} type="button" aria-label={isDate ? "选择日期" : "选择时间"}
            aria-expanded={panel === field} aria-controls={panel === field ? `${id}-panel` : undefined}
            onClick={() => setPanel(panel === field ? null : field)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">{isDate
              ? <><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v4m10-4v4M3 10h18M8 15h2m4 0h2" /></>
              : <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}</svg>
          </button>
        </div>;
      })}
    </div>
    {panel ? <div id={`${id}-panel`} className="schedule-panel" role="group" aria-label={panel === "date" ? "日历" : "时分选择"}>
      {panel === "date" ? <ScheduleCalendar date={date} today={days[0]} select={selectDate} />
        : <ScheduleClock time={time} select={(next, close) => {
          onChange({ date: value.date, time: next });
          if (close) setPanel(null);
        }} />}
    </div> : null}
    <span id={`${id}-preview`} role="status" className={`schedule-planned-time${error ? " is-invalid" : ""}`}>
      {at === null ? error : `${dayLabel || date}（周${WEEK[new Date(at).getDay()]}）${time} 发送`}
    </span>
  </div>;
}
