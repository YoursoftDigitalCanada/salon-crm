// The hours the AI may call a client (PLAN.md §2 "calling hours 9:00–21:00 local"; TRAI's 9:00–21:00 for India), in
// the salon's zone: from 09:00 up to, not including, 21:00 on the salon's wall clock. Outside them a call waits for the
// next 09:00, worked out on the wall clock (so a daylight-saving change in between is counted, @salon/domain time.ts).
import { localDate, localToInstant, wallClock } from "@salon/domain";

export const CALL_FROM_MIN = 9 * 60;
export const CALL_UNTIL_MIN = 21 * 60;

export function inCallingWindow(now: Date, tz: string): boolean {
  const w = wallClock(now.getTime(), tz);
  const min = w.hh * 60 + w.mm;
  return min >= CALL_FROM_MIN && min < CALL_UNTIL_MIN;
}

/** The next 09:00 in `tz` after `now` (today's if it is still before 09:00 there, else tomorrow's). */
export function nextCallingStart(now: Date, tz: string): Date {
  const w = wallClock(now.getTime(), tz);
  const today = localDate(now.getTime(), tz);
  const date = w.hh * 60 + w.mm < CALL_FROM_MIN ? today : addDays(today, 1);
  // 09:00 exists on every day in every zone we know; were it skipped by a clock change, the first minute after it.
  for (let m = CALL_FROM_MIN; m < CALL_UNTIL_MIN; m++) {
    const at = localToInstant(date, m, tz);
    if (at !== null) return new Date(at);
  }
  return new Date(now.getTime() + 86_400_000);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
