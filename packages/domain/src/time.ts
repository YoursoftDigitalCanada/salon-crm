/**
 * Wall-clock ↔ instant conversion in a named IANA zone, with no date library: Intl knows every zone's rules.
 * The reference app converts with the zone's offset at noon (fine on most days); here the offset is taken at the
 * instant itself, so times next to a daylight-saving change land correctly, and a wall time that doesn't exist that
 * day (the hour skipped when clocks go forward) is reported as such instead of silently shifting.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall clock in `tz` at an instant, as numbers. */
export function wallClock(
  ms: number,
  tz: string,
): { y: number; m: number; d: number; hh: number; mm: number; ss: number } {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms)))
    if (part.type !== "literal") p[part.type] = Number(part.value);
  return { y: p.year!, m: p.month!, d: p.day!, hh: p.hour! % 24, mm: p.minute!, ss: p.second! };
}

/** How far `tz` is ahead of UTC at an instant, in ms (IST: +5h30). */
export function offsetAt(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  return Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mm, w.ss) - Math.floor(ms / 1000) * 1000;
}

/** "YYYY-MM-DD" → [y, m, d]. */
export function parseDate(date: string): [number, number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [y!, m!, d!];
}

/** "HH:MM" → minutes after midnight. */
export const minutesOf = (hhmm: string): number =>
  Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Minutes after midnight → "HH:MM". */
export const clock = (min: number): string =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/**
 * The instant at which the wall clock in `tz` reads `date` + `minutes` after midnight, or null when that wall time
 * doesn't exist (skipped by a daylight-saving change). When it exists twice (clocks going back), the first one.
 */
export function localToInstant(date: string, minutes: number, tz: string): number | null {
  const [y, m, d] = parseDate(date);
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  // Try the offsets in force a day either side: one of them is the offset at the wanted instant.
  const candidates = [
    ...new Set([
      offsetAt(wall - 86_400_000, tz),
      offsetAt(wall, tz),
      offsetAt(wall + 86_400_000, tz),
    ]),
  ]
    .map((off) => wall - off)
    .filter((t) => offsetAt(t, tz) === wall - t)
    .sort((a, b) => a - b);
  return candidates[0] ?? null;
}

/** The local calendar date ("YYYY-MM-DD") in `tz` at an instant. */
export function localDate(ms: number, tz: string): string {
  const w = wallClock(ms, tz);
  return `${w.y}-${String(w.m).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
}

/** Day of the week for a calendar date, 0 = Sunday … 6 = Saturday (the convention of business_hours and shifts). */
export function weekdayOf(date: string): number {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Whole days from `a` to `b` (both "YYYY-MM-DD"). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = parseDate(a);
  const [by, bm, bd] = parseDate(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}
