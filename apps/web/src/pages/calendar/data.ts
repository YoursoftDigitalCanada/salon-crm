import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { localDate, localToInstant, wallClock, weekdayOf } from '@salon/domain'
import { STATUS_ACTIONS, type StatusAction } from '@salon/shared'
import { api } from '../../lib/api'

/** What the appointments API returns (apps/api/src/modules/appointments/appointments.service.ts presentAppointment). */
export type Status = 'pending' | 'confirmed' | 'checked_in' | 'in_progress' | 'completed' | 'cancelled' | 'no_show'
export interface Item {
  id: string
  serviceId: string
  serviceName: string
  color: string | null
  staffId: string
  staffName: string
  staffColor: string | null
  resourceId: string | null
  resourceName: string | null
  startsAt: string
  endsAt: string
  durationMin: number
  price: string
  status: Status
}
export interface Appointment {
  id: string
  refCode: string
  branchId: string
  status: Status
  source: string
  startsAt: string
  endsAt: string
  notes: string | null
  internalNotes: string | null
  client: { id: string; name: string; phone: string | null } | null
  recurrenceId: string | null
  classId: string | null
  createdAt: string
  items: Item[]
  total: string
  /** A deposit asked for online, in the salon's currency (PaymentsService). */
  deposit?: { amount: string; status: 'pending' | 'paid' | 'expired' | 'refunded' | 'refund_failed'; dueAt: string | null; paidAt: string | null } | null
  /** Only in the answer to a booking that repeats. */
  series?: SeriesResult
}
/** POST /appointments with `repeat`: what was booked and what was skipped (a date, or a month without the day). */
export interface SeriesResult {
  id: string
  rule: string
  booked: { id: string; startsAt: string }[]
  skipped: { date: string; reason: 'unavailable' | 'closed' | 'too_far' | 'no_such_day' | 'no_such_time' }[]
}
export interface TimeOff {
  id: string
  staffId: string
  startsAt: string
  endsAt: string
  reason: string | null
}
export interface CalendarData {
  branchId: string
  timezone: string
  from: string
  to: string
  truncated: boolean
  appointments: Appointment[]
  timeOff: TimeOff[]
  classes: ClassSession[]
}
/** A group class (apps/api/src/modules/appointments/classes.service.ts presentClass). */
export interface ClassSession {
  id: string
  serviceId: string
  serviceName: string
  color: string | null
  staffId: string
  staffName: string
  staffColor: string | null
  startsAt: string
  endsAt: string
  capacity: number
  booked: number
  spotsLeft: number
  attendees?: { id: string; clientId: string; name: string; phone: string | null; appointmentId: string | null; status: Status }[]
}
export interface Staff {
  id: string
  name: string
  color: string | null
  branchId: string | null
  isBookable: boolean
  isActive: boolean
}
export interface Service {
  id: string
  name: string
  durationMin: number
  price: string
  color: string | null
  capacity: number
  isActive: boolean
}
export interface Branch {
  id: string
  name: string
  timezone: string
  isDefault: boolean
}
export interface SlotsData {
  date: string
  timezone: string
  branchId: string
  reason: 'closed' | 'past' | 'too_far' | 'no_staff' | null
  slots: { time: string; startsAt: string; endsAt: string; staffIds: string[] }[]
}

export const calendarKeys = {
  all: ['calendar'] as const,
  range: (branchId: string | undefined, from: string, to: string, cancelled: boolean) => ['calendar', 'range', branchId ?? 'main', from, to, cancelled] as const,
  one: (id: string) => ['calendar', 'one', id] as const,
  classOne: (id: string) => ['calendar', 'class', id] as const,
  waitlist: ['calendar', 'waitlist'] as const,
  walkIns: (branchId: string | undefined, all: boolean) => ['calendar', 'walk-ins', branchId ?? 'main', all] as const,
  slots: (q: string) => ['calendar', 'slots', q] as const,
  staff: ['calendar', 'staff'] as const,
  services: ['calendar', 'services'] as const,
  branches: ['calendar', 'branches'] as const,
}

const list =
  <T>(path: string) =>
  () =>
    api<{ data: T[] }>(path).then((r) => r.data)
export const useStaff = () => useQuery({ queryKey: calendarKeys.staff, queryFn: list<Staff>('/staff') })
export const useServices = () => useQuery({ queryKey: calendarKeys.services, queryFn: list<Service>('/services') })
export const useBranches = () => useQuery({ queryKey: calendarKeys.branches, queryFn: list<Branch>('/branches') })

/** The appointments and time off between two instants; the previous range stays on screen while the next loads. */
export function useCalendar(branchId: string | undefined, from: number, to: number, includeCancelled: boolean) {
  const f = new Date(from).toISOString()
  const t = new Date(to).toISOString()
  return useQuery({
    queryKey: calendarKeys.range(branchId, f, t, includeCancelled),
    queryFn: () => {
      const p = new URLSearchParams({ from: f, to: t })
      if (branchId) p.set('branchId', branchId)
      if (includeCancelled) p.set('includeCancelled', 'true')
      return api<CalendarData>(`/calendar?${p}`)
    },
    placeholderData: keepPreviousData,
  })
}

/* ---------------- dates in the salon's time zone ---------------- */

/** "YYYY-MM-DD" ± n days (pure calendar arithmetic, no time zone involved). */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}
/** Monday of the week holding `date`. */
export const weekStart = (date: string) => addDays(date, -((weekdayOf(date) + 6) % 7))
export const monthStart = (date: string) => `${date.slice(0, 7)}-01`
export const nextMonth = (date: string) => {
  const [y, m] = date.split('-').map(Number) as [number, number]
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
}
/** The instant a local date starts in tz (the first minute that exists, if a DST jump skips midnight). */
export function dayStart(date: string, tz: string): number {
  for (let m = 0; m < 180; m++) {
    const t = localToInstant(date, m, tz)
    if (t !== null) return t
  }
  throw new Error(`no start for ${date} in ${tz}`)
}
export const today = (tz: string, now = Date.now()) => localDate(now, tz)
/** Minutes after local midnight of an instant, in tz. */
export function minuteOfDay(ms: number, tz: string): number {
  const w = wallClock(ms, tz)
  return w.hh * 60 + w.mm
}
/** "14:05" for an instant in tz. */
export const clockAt = (ms: number | string, tz: string) => {
  const w = wallClock(typeof ms === 'string' ? Date.parse(ms) : ms, tz)
  return `${String(w.hh).padStart(2, '0')}:${String(w.mm).padStart(2, '0')}`
}
export const dateOf = (iso: string, tz: string) => localDate(Date.parse(iso), tz)

/* ---------------- what each view shows ---------------- */

export const VIEWS = ['day', 'staff', 'week', 'month', 'list'] as const
export type View = (typeof VIEWS)[number]
export const LIST_DAYS = 14

/** The local dates a view covers, first to last (inclusive), for the selected date. */
export function viewDates(view: View, sel: string): { first: string; last: string } {
  switch (view) {
    case 'week': {
      const first = weekStart(sel)
      return { first, last: addDays(first, 6) }
    }
    case 'month': {
      const first = monthStart(sel)
      return { first, last: addDays(nextMonth(sel), -1) }
    }
    case 'list':
      return { first: sel, last: addDays(sel, LIST_DAYS - 1) }
    default:
      return { first: sel, last: sel }
  }
}

/** Where "previous / next" goes from the selected date. */
export function stepDate(view: View, sel: string, dir: 1 | -1): string {
  if (view === 'week') return addDays(sel, 7 * dir)
  if (view === 'list') return addDays(sel, LIST_DAYS * dir)
  if (view === 'month') {
    const [y, m] = sel.split('-').map(Number) as [number, number]
    return new Date(Date.UTC(y, m - 1 + dir, 1)).toISOString().slice(0, 10)
  }
  return addDays(sel, dir)
}

/* ---------------- status ---------------- */

/** One colour per status, from the theme's palette. */
export const STATUS_COLOR: Record<Status, string> = {
  pending: '#f59e0b',
  confirmed: '#7c5cff',
  checked_in: '#4f7cff',
  in_progress: '#14b8a6',
  completed: '#22c55e',
  cancelled: '#64748b',
  no_show: '#f43f5e',
}

/** The buttons an appointment in this status offers, in the order of the flow (shared with the API's rules). */
export function nextActions(status: Status, startsAt: string, now = Date.now()): StatusAction[] {
  return (Object.keys(STATUS_ACTIONS) as StatusAction[]).filter((a) => {
    const rule = STATUS_ACTIONS[a]
    if (!(rule.from as readonly string[]).includes(status)) return false
    return a !== 'no-show' || Date.parse(startsAt) <= now
  })
}

/** Appointments of one day, side by side where they overlap (the theme's lane layout). */
export function lanes<T extends { start: number; end: number }>(list: T[]): { e: T; lane: number; lanes: number }[] {
  const sorted = [...list].sort((a, b) => a.start - b.start || b.end - a.end)
  const out: { e: T; lane: number; lanes: number }[] = []
  // Group events that overlap each other (transitively), so lanes only shrink where needed.
  let group: { e: T; lane: number }[] = []
  let groupEnd = -Infinity
  const flush = () => {
    const n = Math.max(1, ...group.map((g) => g.lane + 1))
    for (const g of group) out.push({ ...g, lanes: n })
    group = []
  }
  for (const e of sorted) {
    if (e.start >= groupEnd) {
      flush()
      groupEnd = -Infinity
    }
    const used = group.filter((g) => g.e.end > e.start).map((g) => g.lane)
    let lane = 0
    while (used.includes(lane)) lane++
    group.push({ e, lane })
    groupEnd = Math.max(groupEnd, e.end)
  }
  flush()
  return out
}

/** The hours the grid shows: at least 08:00–21:00, widened to whatever is booked outside that. */
export function hourRange(appts: { startsAt: string; endsAt: string }[], tz: string): [number, number] {
  let h0 = 8
  let h1 = 21
  for (const a of appts) {
    const s = minuteOfDay(Date.parse(a.startsAt), tz)
    const e = minuteOfDay(Date.parse(a.endsAt), tz)
    h0 = Math.min(h0, Math.floor(s / 60))
    if (e > s) h1 = Math.max(h1, Math.ceil(e / 60))
  }
  return [h0, Math.min(24, h1)]
}

/* ---------------- drag and drop ---------------- */

/** Minutes a drag snaps to. */
export const SNAP = 15
/** Statuses that can still be dragged to another time or stylist (the API's rule). */
export const canMove = (s: Status) => s === 'pending' || s === 'confirmed' || s === 'checked_in'
/** Statuses whose length can still change: an appointment in progress may run over. */
export const canResize = (s: Status) => canMove(s) || s === 'in_progress'

/** A minute of the day moved by `dy` pixels (at `rowPx` an hour), snapped to the grid and kept within [lo, hi]. */
export function snapMinute(min: number, dy: number, rowPx: number, lo: number, hi: number): number {
  const raw = min + (dy / rowPx) * 60
  return Math.max(lo, Math.min(hi, Math.round(raw / SNAP) * SNAP))
}

/** What the appointment blocks are coloured by. */
export const COLOR_BY = ['status', 'staff', 'service'] as const
export type ColorBy = (typeof COLOR_BY)[number]

const FALLBACK = '#7c5cff'
/** A block's colour: its status, its stylist's colour or its first service's colour. */
export function blockColor(a: Appointment, by: ColorBy, staffId?: string): string {
  if (by === 'status') return STATUS_COLOR[a.status]
  const item = (staffId && a.items.find((i) => i.staffId === staffId)) || a.items[0]
  return (by === 'staff' ? item?.staffColor : item?.color) || FALLBACK
}

/** The waitlist (GET /waitlist): who wants a time that isn't free, and what they've been offered. */
export const WAITLIST_TIMES = ['any', 'morning', 'afternoon', 'evening'] as const
export interface WaitlistEntry {
  id: string
  clientId: string
  clientName: string
  clientPhone: string | null
  serviceId: string
  serviceName: string
  durationMin: number
  staffId: string | null
  staffName: string | null
  branchId: string | null
  dateFrom: string
  dateTo: string
  timePref: (typeof WAITLIST_TIMES)[number]
  status: 'waiting' | 'offered' | 'booked' | 'expired' | 'cancelled'
  notes: string | null
  offer: { startsAt: string; endsAt: string; staffId: string | null; staffName: string | null; expiresAt: string; offeredAt: string | null } | null
  appointment: { id: string; refCode: string | null; startsAt: string | null; status: string | null } | null
  createdAt: string
}

/** The waitlist, oldest first. Shared by the panel and the toolbar button's count. */
export const useWaitlist = (enabled: boolean) => useQuery({ queryKey: calendarKeys.waitlist, queryFn: () => api<WaitlistEntry[]>('/waitlist'), enabled })

/** Today's walk-in queue at a branch (GET /walk-ins). */
export interface WalkIn {
  id: string
  branchId: string
  place: number | null
  name: string
  clientId: string | null
  phone: string | null
  serviceId: string | null
  serviceName: string | null
  durationMin: number | null
  staffId: string | null
  staffName: string | null
  status: 'waiting' | 'serving' | 'done' | 'left'
  notes: string | null
  joinedAt: string
  servedAt: string | null
  finishedAt: string | null
  appointment: { id: string; refCode: string | null; status: string | null; endsAt: string | null } | null
}
export const useWalkIns = (branchId: string | undefined, all: boolean, enabled = true) =>
  useQuery({
    queryKey: calendarKeys.walkIns(branchId, all),
    queryFn: () => api<WalkIn[]>(`/walk-ins?${new URLSearchParams({ ...(branchId ? { branchId } : {}), ...(all ? { all: 'true' } : {}) })}`),
    enabled,
  })
