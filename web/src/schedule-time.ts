export interface ScheduleTime {
  date: string;
  time: string;
  delayMinutes?: number;
  // Presets and saved plans can refer to either occurrence of a repeated local hour.
  sourceAt?: number;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

export function localScheduleTime(at: number): ScheduleTime {
  const d = new Date(at);
  return {
    sourceAt: at,
    date: `${d.getFullYear()}-${twoDigits(d.getMonth() + 1)}-${twoDigits(d.getDate())}`,
    time: `${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}`,
  };
}

export function delayedScheduleTime(minutes: number, now = Date.now()): ScheduleTime {
  const at = Math.ceil((now + minutes * 60_000) / 60_000) * 60_000;
  return { ...localScheduleTime(at), delayMinutes: minutes };
}

export function scheduleDay(offset: number, now = Date.now()): string {
  const day = new Date(now);
  day.setDate(day.getDate() + offset);
  return localScheduleTime(day.getTime()).date;
}

function parseDate(input: string): string | null {
  const raw = input.trim().normalize("NFKC").replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  const parts = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(raw);
  if (!parts) return null;
  const date = `${parts[1]}-${twoDigits(Number(parts[2]))}-${twoDigits(Number(parts[3]))}`;
  const day = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date ? date : null;
}

function parseTime(input: string): string | null {
  const parts = /^(\d{1,2}):?(\d{2})$/.exec(input.trim().normalize("NFKC"));
  if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59) return null;
  return `${twoDigits(Number(parts[1]))}:${parts[2]}`;
}

export function resolveScheduleTime(value: ScheduleTime, now = Date.now()) {
  const date = parseDate(value.date);
  const time = parseTime(value.time);
  const timestamp = value.sourceAt ?? (date && time ? new Date(`${date}T${time}`).getTime() : NaN);
  // A local clock can skip a time at a daylight saving transition. Never silently move the message.
  const local = Number.isFinite(timestamp) ? localScheduleTime(timestamp) : null;
  const error = !date ? "请输入有效日期（YYYY-MM-DD 或 YYYYMMDD）。"
    : !time ? "请输入 24 小时制时间，如 09:30 或 0930。"
    : local?.date !== date || local.time !== time ? "当前时区不存在这个时间，请重新选择。"
    : timestamp <= now ? "请选择未来的发送时间。" : null;
  return error ? { date, time, at: null, error } : { date, time, at: timestamp, error: null };
}
