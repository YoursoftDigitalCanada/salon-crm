// Phase 18F: the SMS hours on the salon's wall clock (Settings → Messaging rules). Worked out with @salon/domain's
// time helpers, as the AI's calling hours (apps/worker/src/voice/calling-window.ts): the wall clock at the instant, so a
// daylight-saving change is counted, and a start the clocks skip that day becomes the first minute after it.
import { localDate, localToInstant, wallClock, weekdayOf } from "@salon/domain";
import { inWeekIntervals, type SmsHoursRange, weekInterval } from "@salon/shared";

type Week = readonly (readonly SmsHoursRange[])[];

/** Minutes since Sunday 00:00 on the wall clock in `tz`. */
export function minuteOfWeek(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  return weekdayOf(localDate(ms, tz)) * 1440 + w.hh * 60 + w.mm;
}

export const inSmsHours = (ms: number, tz: string, days: Week) => inWeekIntervals(days, minuteOfWeek(ms, tz));

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The next start of a sending time after `ms` (null when there is none at all). */
export function nextSmsStart(ms: number, tz: string, days: Week): number | null {
  const today = localDate(ms, tz);
  let best: number | null = null;
  // Today and the next 8 days (a week of times always has one); a later day's start is never before an earlier day's.
  for (let k = 0; k <= 8; k++) {
    const date = addDays(today, k);
    for (const r of days[weekdayOf(date)] ?? []) {
      if (!weekInterval(0, r)) continue;
      const from = Number(r.from.slice(0, 2)) * 60 + Number(r.from.slice(3, 5));
      // A start the clocks skip (02:30 on the spring-forward night): the first minute after it that exists.
      for (let m = from; m < from + 180; m++) {
        const at = localToInstant(date, m, tz);
        if (at === null) continue;
        if (at > ms && (best === null || at < best)) best = at;
        break;
      }
    }
    if (best !== null && k >= 1) break;
  }
  return best;
}

/** The local date, and the Monday of its week, for the daily and weekly counters. */
export function counterDays(ms: number, tz: string): { day: string; week: string } {
  const day = localDate(ms, tz);
  return { day, week: addDays(day, -((weekdayOf(day) + 6) % 7)) };
}
