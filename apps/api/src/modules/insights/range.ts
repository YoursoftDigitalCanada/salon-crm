// Salon-local days for the Phase 15 home dashboard, call and WhatsApp reports (Dev B). The range rules are the other
// reports' (Dev A's apps/api/src/modules/reports/range.ts: the salon's time zone, both ends included, at most 366 days,
// DST-aware: a day across a clock change is 23 or 25 hours long), so every report reads days the same way.
import { localDate } from "@salon/domain";
import { reportQuerySchema } from "@salon/shared";
import type { z } from "zod";
import { addDays, datesOf, resolveRange, startOfDay } from "../reports/range";

export { addDays };

export interface Days {
  from: string;
  to: string;
  timezone: string;
  /** Local midnight at the start of `from` … local midnight after `to` (exclusive). */
  start: Date;
  end: Date;
  /** Every day from `from` to `to`, in order. */
  dates: string[];
}

/** The salon-local days from..to (both included) as instants. */
export function dayRange(from: string, to: string, timezone: string): Days {
  return { from, to, timezone, start: startOfDay(from, timezone), end: startOfDay(addDays(to, 1), timezone), dates: datesOf(from, to) };
}

/** A report's ?from&to (resolveRange: the last 30 days to today when missing; 400 past 366 days) as days. */
export function resolveDays(q: { from?: string; to?: string }, timezone: string, now = Date.now()): Days {
  const r = resolveRange(q, timezone, now);
  return { from: r.from, to: r.to, timezone, start: r.start, end: r.end, dates: datesOf(r.from, r.to) };
}

/** The salon's today at `now`. */
export const salonToday = (now: number, timezone: string) => localDate(now, timezone);

/** ?from&to&format for the call and WhatsApp reports: the other reports' query without the branch and staff filters
 *  (calls and WhatsApp messages belong to the salon, not to a branch or a stylist). */
export const insightsQuerySchema = reportQuerySchema.pick({ from: true, to: true, format: true });
export type InsightsQuery = z.infer<typeof insightsQuerySchema>;
