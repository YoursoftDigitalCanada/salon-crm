/**
 * The availability engine (PLAN.md §8): which start times can take a chain of services on one local date.
 * Pure: the caller loads the rows; this decides. Shared by the API, the public booking page, the WhatsApp bot and the
 * voice agent, so all of them offer exactly the same slots.
 *
 * It mirrors what the database will accept: every service occupies [start − prep buffer, end + clean-up buffer), the
 * range the exclusion constraints on appointment_items compare (security migration §5). The reference app's rules
 * carry over: the day must be open, the slot must fit inside opening hours and miss the break (lib/booking-availability.ts).
 */
import { clock, daysBetween, localDate, localToInstant, minutesOf, weekdayOf } from "./time";

export interface Interval {
  start: number; // epoch ms, inclusive
  end: number; // epoch ms, exclusive
}

export interface DayHours {
  isClosed: boolean;
  openTime: string | null;
  closeTime: string | null;
  breakStart?: string | null;
  breakEnd?: string | null;
}

export interface Shift {
  weekday: number;
  startTime: string;
  endTime: string;
  breakStart?: string | null;
  breakEnd?: string | null;
  validFrom?: string | null; // "YYYY-MM-DD", inclusive
  validTo?: string | null;
}

/** Something already in a staff member's or a room's diary: its blocked range (buffers included). */
export interface Busy extends Interval {
  /** Part of a group service (capacity > 1): others can share the time, up to that service's capacity. */
  group?: boolean;
}

export interface ServiceSpec {
  id: string;
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  /** More than 1: a group service (several clients share the staff member's time). */
  capacity: number;
  /** Rooms or equipment the service needs: any one of them that is free. Empty = none needed. */
  resourceIds: string[];
}

export interface StaffSpec {
  id: string;
  /** Every shift on record for this person (all weekdays). None at all = they work the branch's opening hours. */
  shifts: Shift[];
  timeOff: Interval[];
  busy: Busy[];
  /** The services they do, with their own length if it differs. */
  services: Record<string, { durationMin?: number | null }>;
}

export interface ResourceSpec {
  id: string;
  busy: Interval[];
}

export interface AvailabilityInput {
  date: string; // local date, "YYYY-MM-DD"
  timezone: string; // the branch's zone
  now: number; // epoch ms
  settings: { slotIntervalMin: number; minNoticeMin: number; maxAdvanceDays: number };
  hours: DayHours | null; // this weekday's opening hours at the branch; null = closed
  closed: boolean; // a holiday or closure covers the date
  services: ServiceSpec[]; // in the order they are done
  staff: StaffSpec[]; // candidates (already limited to the branch, bookable, active)
  resources: ResourceSpec[]; // usable at the branch
}

export interface SlotItem {
  serviceId: string;
  staffId: string;
  resourceId: string | null;
  startsAt: number;
  endsAt: number;
}

export interface Slot {
  time: string; // local "HH:MM"
  startsAt: number; // epoch ms
  endsAt: number; // end of the last service (buffers not included)
  /** Who can take it, with the exact plan for each (items in order). */
  options: { staffId: string; items: SlotItem[] }[];
}

export type ClosedReason = "closed" | "past" | "too_far" | "no_staff" | null;

const MIN = 60_000;

/** a − b for sorted, non-overlapping interval lists. */
export function subtract(a: Interval[], b: Interval[]): Interval[] {
  let out = a.map((x) => ({ ...x }));
  for (const cut of b) {
    const next: Interval[] = [];
    for (const x of out) {
      if (cut.end <= x.start || cut.start >= x.end) next.push(x);
      else {
        if (cut.start > x.start) next.push({ start: x.start, end: cut.start });
        if (cut.end < x.end) next.push({ start: cut.end, end: x.end });
      }
    }
    out = next;
  }
  return out;
}

/** The union of intervals in any order, overlapping or not: sorted, merged (touching ones join). Phase 15. */
export function union(xs: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const x of [...xs].filter((i) => i.end > i.start).sort((p, q) => p.start - q.start)) {
    const last = out[out.length - 1];
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else out.push({ start: x.start, end: x.end });
  }
  return out;
}

/** a ∩ b. */
export function intersect(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const x of a)
    for (const y of b) {
      const s = Math.max(x.start, y.start);
      const e = Math.min(x.end, y.end);
      if (s < e) out.push({ start: s, end: e });
    }
  return out.sort((p, q) => p.start - q.start);
}

const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
const within = (x: Interval, list: Interval[]) =>
  list.some((w) => w.start <= x.start && x.end <= w.end);

/** A same-day local range, with an optional break inside, as instants. Parts that don't exist (DST gap) shrink. */
function dayRange(
  date: string,
  tz: string,
  from: string,
  to: string,
  breakStart?: string | null,
  breakEnd?: string | null,
): Interval[] {
  const at = (hhmm: string) => {
    // A wall time skipped by the clocks going forward: use the first minute that exists after it.
    for (let m = minutesOf(hhmm); m <= minutesOf(hhmm) + 120; m++) {
      const t = localToInstant(date, m, tz);
      if (t !== null) return t;
    }
    return null;
  };
  const s = at(from);
  const e = at(to);
  if (s === null || e === null || e <= s) return [];
  let out: Interval[] = [{ start: s, end: e }];
  if (breakStart && breakEnd) {
    const bs = at(breakStart);
    const be = at(breakEnd);
    if (bs !== null && be !== null && be > bs) out = subtract(out, [{ start: bs, end: be }]);
  }
  return out;
}

/** The hours a staff member works on `date`: their shifts that day, or the opening hours if they have none on record. */
export function workingHours(s: StaffSpec, date: string, tz: string, open: Interval[]): Interval[] {
  if (!s.shifts.length) return open;
  const wd = weekdayOf(date);
  const today = s.shifts.filter(
    (sh) =>
      sh.weekday === wd &&
      (!sh.validFrom || sh.validFrom <= date) &&
      (!sh.validTo || date <= sh.validTo),
  );
  const ranges = today
    .flatMap((sh) => dayRange(date, tz, sh.startTime, sh.endTime, sh.breakStart, sh.breakEnd))
    .sort((a, b) => a.start - b.start);
  return intersect(ranges, open);
}

/**
 * The time a staff member can be booked on a local date, as the slot engine sees it: their working hours inside the
 * branch's opening hours (none on a closed day or a closure), less their time off. Phase 15: the utilisation report's
 * capacity, so "free" there means exactly what the booking page offers.
 */
export function workingIntervals(
  s: Pick<StaffSpec, "shifts" | "timeOff">,
  date: string,
  tz: string,
  hours: DayHours | null,
  closed: boolean,
): Interval[] {
  if (closed || !hours || hours.isClosed || !hours.openTime || !hours.closeTime) return [];
  const open = dayRange(
    date,
    tz,
    hours.openTime,
    hours.closeTime,
    hours.breakStart,
    hours.breakEnd,
  );
  // Overlapping shifts (two rows covering the same hours) count once: the union, then less the (merged) time off.
  const work = union(
    workingHours({ id: "", shifts: s.shifts, timeOff: [], busy: [], services: {} }, date, tz, open),
  );
  return subtract(work, union(s.timeOff));
}

/** The chain of services starting at `t` for one staff member: each item's time and its blocked range. */
function chain(services: ServiceSpec[], staff: StaffSpec, t: number) {
  const items: { svc: ServiceSpec; start: number; end: number; blocked: Interval }[] = [];
  let start = t;
  services.forEach((svc, i) => {
    if (i > 0) start += svc.bufferBeforeMin * MIN; // the previous item's clean-up is already in `start`
    const len = staff.services[svc.id]?.durationMin ?? svc.durationMin;
    const end = start + len * MIN;
    items.push({
      svc,
      start,
      end,
      blocked: { start: start - svc.bufferBeforeMin * MIN, end: end + svc.bufferAfterMin * MIN },
    });
    start = end + svc.bufferAfterMin * MIN;
  });
  return items;
}

/** Can this staff member do the whole chain from `t`? Returns the plan (with a room for each item that needs one) or null. */
function fit(
  input: AvailabilityInput,
  staff: StaffSpec,
  free: Interval[],
  t: number,
): SlotItem[] | null {
  const items = chain(input.services, staff, t);
  const plan: SlotItem[] = [];
  for (const it of items) {
    if (!within(it.blocked, free)) return null;
    const clash = staff.busy.filter((b) => overlaps(b, it.blocked));
    if (it.svc.capacity > 1) {
      // A group service shares the time with the same kind of booking only, up to its capacity.
      if (clash.some((b) => !b.group) || clash.length >= it.svc.capacity) return null;
    } else if (clash.length) return null;
    let resourceId: string | null = null;
    if (it.svc.resourceIds.length) {
      const room = input.resources.find(
        (r) => it.svc.resourceIds.includes(r.id) && !r.busy.some((b) => overlaps(b, it.blocked)),
      );
      if (!room) return null;
      resourceId = room.id;
    }
    plan.push({
      serviceId: it.svc.id,
      staffId: staff.id,
      resourceId,
      startsAt: it.start,
      endsAt: it.end,
    });
  }
  return plan;
}

/** Free start times for the chain on the date, each with the staff who can take it. */
export function availableSlots(input: AvailabilityInput): { slots: Slot[]; reason: ClosedReason } {
  const { date, timezone: tz, settings } = input;
  const today = localDate(input.now, tz);
  const ahead = daysBetween(today, date);
  if (ahead < 0) return { slots: [], reason: "past" };
  if (ahead > settings.maxAdvanceDays) return { slots: [], reason: "too_far" };
  const h = input.hours;
  if (input.closed || !h || h.isClosed || !h.openTime || !h.closeTime)
    return { slots: [], reason: "closed" };
  if (!input.services.length) return { slots: [], reason: null };

  const open = dayRange(date, tz, h.openTime, h.closeTime, h.breakStart, h.breakEnd);
  const staff = input.staff.filter((s) => input.services.every((svc) => svc.id in s.services));
  if (!staff.length) return { slots: [], reason: "no_staff" };
  const free = new Map(
    staff.map((s) => [
      s.id,
      subtract(
        workingHours(s, date, tz, open),
        [...s.timeOff].sort((a, b) => a.start - b.start),
      ),
    ]),
  );

  const earliest = input.now + settings.minNoticeMin * MIN;
  const step = Math.max(5, settings.slotIntervalMin);
  const slots: Slot[] = [];
  const first = Math.ceil(minutesOf(h.openTime) / step) * step;
  for (let m = first; m < minutesOf(h.closeTime); m += step) {
    const t = localToInstant(date, m, tz);
    if (t === null || t < earliest) continue;
    const options: Slot["options"] = [];
    for (const s of staff) {
      const plan = fit(input, s, free.get(s.id)!, t);
      if (plan) options.push({ staffId: s.id, items: plan });
    }
    if (options.length)
      slots.push({
        time: clock(m),
        startsAt: t,
        endsAt: Math.max(...options.map((o) => o.items[o.items.length - 1]!.endsAt)),
        options,
      });
  }
  return { slots, reason: null };
}

/**
 * "Any stylist": of the staff who can take a slot, the one with the least booked time that day (PLAN §8.5), then the
 * first in the list (the salon's sort order) on a tie.
 */
export function pickLeastBusy(
  options: Slot["options"],
  staff: StaffSpec[],
  day: Interval,
): Slot["options"][number] | undefined {
  const load = (id: string) =>
    (staff.find((s) => s.id === id)?.busy ?? []).reduce(
      (n, b) => n + Math.max(0, Math.min(b.end, day.end) - Math.max(b.start, day.start)),
      0,
    );
  return [...options].sort((a, b) => load(a.staffId) - load(b.staffId))[0];
}

export type WorkProblem = "closed" | "time_off" | "hours" | "no_staff";

/**
 * Moving an appointment by hand (drag and drop): can this staff member work these times on the input's date? Says why
 * not: the salon is closed, they are off, or it is outside their hours (shifts, breaks, opening hours). Other bookings
 * are not checked here: the database refuses overlaps. `ranges` are the blocked times, buffers included.
 */
export function workProblem(
  input: AvailabilityInput,
  staffId: string,
  ranges: Interval[],
): WorkProblem | null {
  const h = input.hours;
  if (input.closed || !h || h.isClosed || !h.openTime || !h.closeTime) return "closed";
  const s = input.staff.find((x) => x.id === staffId);
  if (!s) return "no_staff";
  if (ranges.some((r) => s.timeOff.some((o) => overlaps(o, r)))) return "time_off";
  const open = dayRange(
    input.date,
    input.timezone,
    h.openTime,
    h.closeTime,
    h.breakStart,
    h.breakEnd,
  );
  const work = workingHours(s, input.date, input.timezone, open);
  return ranges.every((r) => within(r, work)) ? null : "hours";
}
