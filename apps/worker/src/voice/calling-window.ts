// The hours the AI may call a client (PLAN.md §2 "calling hours 9:00–21:00 local"; TRAI's 9:00–21:00 for India), in
// the salon's zone: from 09:00 up to, not including, 21:00 on the salon's wall clock. Outside them a call waits for the
// next 09:00 (Canada's promotional weekend hours: callingHours), worked out on the wall clock (so a daylight-saving change in between is counted, @salon/domain time.ts).
import { localDate, localToInstant, wallClock } from "@salon/domain";

export const CALL_FROM_MIN = 9 * 60;
export const CALL_UNTIL_MIN = 21 * 60;
/** Canada, a promotional call on Saturday or Sunday: 10:00 up to 18:00 (see callingHours). */
export const CA_WEEKEND_FROM_MIN = 10 * 60;
export const CA_WEEKEND_UNTIL_MIN = 18 * 60;

/** A call's hours, as minutes of the local day [from, until), for a weekday (0 Sunday … 6 Saturday). */
export type CallingHours = (weekday: number) => { from: number; until: number };
export const DEFAULT_HOURS: CallingHours = () => ({ from: CALL_FROM_MIN, until: CALL_UNTIL_MIN });

/**
 * The hours for a call. Every call: 09:00–21:00 (TRAI's for India, PLAN.md's everywhere). Coordinator's decision for
 * Canada (the stricter reading, to be confirmed with the user: the CRTC Unsolicited Telecommunications Rules could not
 * be read, crtc.gc.ca refused the fetch on 2026-12-08): a promotional call on a weekend only 10:00–18:00; weekdays stay
 * 09:00–21:00. India and other countries are unchanged.
 */
export function callingHours(country: string | null | undefined, promotional: boolean): CallingHours {
  if (!promotional || (country ?? "").toUpperCase() !== "CA") return DEFAULT_HOURS;
  return (weekday) => (weekday === 0 || weekday === 6 ? { from: CA_WEEKEND_FROM_MIN, until: CA_WEEKEND_UNTIL_MIN } : { from: CALL_FROM_MIN, until: CALL_UNTIL_MIN });
}

const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

export function inCallingWindow(now: Date, tz: string, hours: CallingHours = DEFAULT_HOURS): boolean {
  const w = wallClock(now.getTime(), tz);
  const min = w.hh * 60 + w.mm;
  const h = hours(weekdayOf(localDate(now.getTime(), tz)));
  return min >= h.from && min < h.until;
}

/** Today's hours in `tz` as words: "09:00–21:00" (Canada's promotional weekend: "10:00–18:00"). */
export function hoursText(now: Date, tz: string, hours: CallingHours = DEFAULT_HOURS): string {
  const h = hours(weekdayOf(localDate(now.getTime(), tz)));
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return `${hhmm(h.from)}–${hhmm(h.until)}`;
}

/** The next start of the calling hours in `tz` after `now` (today's if it is still before it there, else a later day's). */
export function nextCallingStart(now: Date, tz: string, hours: CallingHours = DEFAULT_HOURS): Date {
  const today = localDate(now.getTime(), tz);
  for (let day = 0; day < 8; day++) {
    const date = addDays(today, day);
    const h = hours(weekdayOf(date));
    // The start exists on every day in every zone we know; were it skipped by a clock change, the first minute after it.
    for (let m = h.from; m < h.until; m++) {
      const at = localToInstant(date, m, tz);
      if (at === null) continue;
      if (at > now.getTime()) return new Date(at);
      break;
    }
  }
  return new Date(now.getTime() + 86_400_000);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
