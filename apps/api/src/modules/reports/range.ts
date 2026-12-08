// A report's date range (PLAN.md §2K): local dates in the salon's time zone, both ends included, at most
// REPORT_MAX_DAYS days. Each day runs from its local midnight to the next one, so a day on which the clocks change is
// 23 or 25 hours long (DST-aware: @salon/domain's time helpers). The range just before it, of the same length, is the
// "previous period" the KPIs compare against.
import { BadRequestException } from "@nestjs/common";
import { daysBetween, localDate, localToInstant, parseDate } from "@salon/domain";
import { REPORT_DEFAULT_DAYS, REPORT_MAX_DAYS } from "@salon/shared";

export interface DayRange {
  from: string;
  to: string;
  days: number;
  /** Local midnight at the start of `from` … local midnight after `to` (exclusive). */
  start: Date;
  end: Date;
}

export interface ReportRange extends DayRange {
  timezone: string;
  /** The same number of days just before. */
  previous: DayRange;
}

const invalid = (field: string, message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

/** "YYYY-MM-DD" + n days. */
export function addDays(date: string, n: number): string {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The instant a local date begins in `tz`: midnight, or the first minute after it that exists (a DST gap at 00:00). */
export function startOfDay(date: string, tz: string): Date {
  for (let m = 0; m <= 180; m++) {
    const t = localToInstant(date, m, tz);
    if (t !== null) return new Date(t);
  }
  throw new Error(`No start of day for ${date} in ${tz}`);
}

/** Every local date from `from` to `to`. */
export function datesOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function dayRange(from: string, to: string, tz: string): DayRange {
  return { from, to, days: daysBetween(from, to) + 1, start: startOfDay(from, tz), end: startOfDay(addDays(to, 1), tz) };
}

/** The range a report covers: `from`/`to` as asked, or the last REPORT_DEFAULT_DAYS days up to today (or `to`). */
export function resolveRange(q: { from?: string; to?: string }, tz: string, now = Date.now()): ReportRange {
  const to = q.to ?? (q.from ? addDays(q.from, REPORT_DEFAULT_DAYS - 1) : localDate(now, tz));
  const from = q.from ?? addDays(to, -(REPORT_DEFAULT_DAYS - 1));
  if (from > to) throw invalid("from", "The start date is after the end date");
  const days = daysBetween(from, to) + 1;
  if (days > REPORT_MAX_DAYS) throw invalid("to", `A report covers at most ${REPORT_MAX_DAYS} days`);
  const prevTo = addDays(from, -1);
  return { ...dayRange(from, to, tz), timezone: tz, previous: dayRange(addDays(prevTo, -(days - 1)), prevTo, tz) };
}
