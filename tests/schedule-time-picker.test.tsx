import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ScheduleTimePicker } from "../web/src/ScheduleTimePicker.js";
import { delayedScheduleTime, localScheduleTime, resolveScheduleTime, scheduleDay } from "../web/src/schedule-time.js";

describe("Session scheduled send picker", () => {
  const now = new Date(2026, 11, 31, 23, 40, 18).getTime();

  it("offers six compact delays and editable date and time fields", () => {
    const html = renderToStaticMarkup(<ScheduleTimePicker value={delayedScheduleTime(60)} onChange={() => {}} />);
    expect(html.match(/\b(?:30min|[1-5]h)\b/g)).toEqual(["30min", "1h", "2h", "3h", "4h", "5h"]);
    expect(html).toContain('aria-pressed="true">1h</button>');
    expect(html.match(/type="text"/g)).toHaveLength(2);
    expect(html.match(/inputMode="numeric"/gi)).toHaveLength(2);
    expect(html).not.toContain("datetime-local");
    expect(html).toContain('aria-label="选择日期"');
    expect(html).toContain('aria-label="选择时间"');
  });

  it("rounds presets up to the minute across midnight and selects local calendar days", () => {
    for (const minutes of [30, 60, 120, 180, 240, 300]) {
      const value = delayedScheduleTime(minutes, now);
      expect(resolveScheduleTime(value, now).at).toBe(new Date(2027, 0, 1, 0, minutes - 19).getTime());
    }
    expect(delayedScheduleTime(30, now - 18_000)).toMatchObject({ date: "2027-01-01", time: "00:10" });
    expect([0, 1, 2].map(offset => scheduleDay(offset, now))).toEqual(["2026-12-31", "2027-01-01", "2027-01-02"]);
  });

  it("accepts typed digits, colons, slash dates and full-width input with exact minutes", () => {
    const at = new Date(2028, 1, 29, 9, 7).getTime();
    for (const date of ["20280229", "2028/2/29", "2028-02-29"]) {
      for (const time of ["907", "0907", "9:07", "09:07", "０９：０７"]) {
        expect(resolveScheduleTime({ date, time }, now)).toEqual({ date: "2028-02-29", time: "09:07", at, error: null });
      }
    }
  });

  it("does not roll invalid dates and times forward or submit partial or expired edits", () => {
    for (const date of ["", "202701", "2027-02-29", "2027-13-01", "2027-04-31", "2027-00-10"]) {
      expect(resolveScheduleTime({ date, time: "12:31" }, now).at).toBeNull();
    }
    for (const time of ["", "1", "1:3", "12:", "24:00", "2360", "09:37:21", "09:37Z"]) {
      expect(resolveScheduleTime({ date: "2027-01-02", time }, now).at).toBeNull();
    }
    expect(resolveScheduleTime(localScheduleTime(now), now).at).toBeNull();
    const at = new Date(2027, 0, 1).getTime();
    expect(resolveScheduleTime({ date: "20270101", time: "0000" }, at - 1).at).toBe(at);
    expect(resolveScheduleTime({ date: "20270101", time: "0000" }, at).at).toBeNull();
  });

  it("rejects skipped wall times and preserves the selected instant in a repeated hour", () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      expect(resolveScheduleTime({ date: "2027-03-14", time: "02:30" }, now).at).toBeNull();
      expect(scheduleDay(1, new Date(2027, 2, 13, 23, 30).getTime())).toBe("2027-03-14");
      const first = Date.parse("2027-11-07T01:30:00-04:00");
      const second = Date.parse("2027-11-07T01:30:00-05:00");
      const value = delayedScheduleTime(60, first);
      expect(value.time).toBe("01:30");
      expect(resolveScheduleTime(value, first).at).toBe(second);
      expect(resolveScheduleTime(localScheduleTime(second), first).at).toBe(second);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});
