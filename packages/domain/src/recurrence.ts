import { parseDate } from "./time";

/**
 * Repeating appointments (PLAN.md §C "Recurring appointments"; stored as an RFC 5545 RRULE in recurrences.rule).
 * Salons repeat by the week ("every 4 weeks") or by the month ("the 15th of every month"); that subset is all we
 * write and read.
 */
export interface Repeat {
  every: number; // 1 = every week / month, 2 = every other …
  unit: "week" | "month";
  count: number; // occurrences, the first included
}

export interface Occurrence {
  n: number; // 0 = the first
  /** The local date, or null when the month has no such day (the 31st in April): skipped, as RRULE does. */
  date: string | null;
  /** The month it belongs to ("YYYY-MM"), to say which one was skipped. */
  month: string;
}

const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The local dates of a series starting on `first`. The time of day stays the same wall-clock time. */
export function seriesDates(first: string, r: Repeat): Occurrence[] {
  const [y, m, d] = parseDate(first);
  const out: Occurrence[] = [];
  for (let n = 0; n < r.count; n++) {
    if (r.unit === "week") {
      const t = new Date(Date.UTC(y, m - 1, d + n * 7 * r.every));
      const date = iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
      out.push({ n, date, month: date.slice(0, 7) });
    } else {
      const months = m - 1 + n * r.every;
      const yy = y + Math.floor(months / 12);
      const mm = (months % 12) + 1;
      const days = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
      out.push({ n, date: d <= days ? iso(yy, mm, d) : null, month: iso(yy, mm, 1).slice(0, 7) });
    }
  }
  return out;
}

/** "FREQ=WEEKLY;INTERVAL=2;COUNT=6". */
export function toRRule(r: Repeat): string {
  return `FREQ=${r.unit === "week" ? "WEEKLY" : "MONTHLY"};INTERVAL=${r.every};COUNT=${r.count}`;
}

/** The subset toRRule writes, back again; null for anything else. */
export function fromRRule(rule: string): Repeat | null {
  const parts = Object.fromEntries(rule.split(";").map((p) => p.split("=") as [string, string]));
  const unit = parts.FREQ === "WEEKLY" ? "week" : parts.FREQ === "MONTHLY" ? "month" : null;
  const every = Number(parts.INTERVAL ?? 1);
  const count = Number(parts.COUNT);
  if (!unit || !Number.isInteger(every) || every < 1 || !Number.isInteger(count) || count < 1)
    return null;
  return { unit, every, count };
}
