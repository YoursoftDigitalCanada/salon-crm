// The home page's data (Phase 15, Dev B): GET /reports/dashboard (everything but notifications and tasks), the member's
// tasks for today (GET /tasks?mine=true, Phase 14) and the plain functions the cards draw with, tested without a
// browser (data.test.ts). Money arrives as the API's decimal strings in the salon's currency; rates are fractions.
import type { TaskView } from '@salon/shared'
import { allowed, NAV } from '../../app/nav'

export interface DashboardAppointment {
  id: string
  refCode: string
  startsAt: string
  endsAt: string
  status: string
  client: string | null
  services: string[]
  staff: string[]
}

/** The API's answer (apps/api/src/modules/insights/dashboard.service.ts DashboardView). */
export interface Dashboard {
  today: string
  timezone: string
  currency: string
  can: { money: boolean; appointments: 'all' | 'own' | null; clients: boolean; leads: boolean; reviews: boolean; noShows: boolean; goals: boolean }
  appointments: null | {
    booked: number
    upcoming: number
    inSalon: number
    completed: number
    noShow: number
    cancelled: number
    sameDayLastWeek: number
    last7: Array<{ date: string; count: number }>
    items: DashboardAppointment[]
  }
  revenue: null | {
    today: string
    sameDayLastWeek: string
    salesToday: number
    week: Array<{ date: string; amount: string }>
    month: Array<{ date: string; amount: string }>
    year: Array<{ month: string; amount: string }>
  }
  newClients: null | { last7: number; previous7: number; days: Array<{ date: string; count: number }> }
  noShowRate: null | { last30: number | null; previous30: number | null }
  week: null | { start: string; days: Array<{ date: string; count: number; items: DashboardAppointment[] }> }
  leadSources: null | { month: string; sources: Array<{ source: string; count: number }> }
  reviews: null | { count: number; average: number | null; byRating: Array<{ rating: number; count: number }> }
  goals: null | {
    month: string
    from: string
    to: string
    target: string
    sales: string
    attainment: number | null
    staff: Array<{ staffId: string; name: string; target: string; sales: string; attainment: number | null }>
  }
}

/**
 * Query keys: the dashboard, the calendar card's other weeks (GET /reports/dashboard/week, so its arrows don't reread
 * the whole dashboard) and my tasks (under ['tasks'], which tasks.changed refetches).
 */
export const DASHBOARD_KEY = ['dashboard'] as const
export const dashboardKey = (week: number) => [...DASHBOARD_KEY, week] as const
export const weekKey = (week: number) => [...DASHBOARD_KEY, 'week', week] as const
export const MY_TASKS_KEY = ['tasks', 'dashboard'] as const
export const dashboardPath = (week: number) => `/reports/dashboard${week ? `?week=${week}` : ''}`
export const weekPath = (week: number) => `/reports/dashboard/week?week=${week}`
/** The calendar card goes this many weeks back or ahead at most (the API's limit). */
export const WEEK_LIMIT = 104
/** A week offset kept within ±WEEK_LIMIT. */
export const clampWeek = (week: number) => Math.max(-WEEK_LIMIT, Math.min(WEEK_LIMIT, week))
/** The page refreshes itself this often (no realtime event carries every figure). */
export const REFRESH_MS = 60_000

/**
 * Change against the previous figure, in percent (one decimal). null when there is nothing to compare with (the
 * previous figure is 0 or unknown): the card then shows no arrow rather than "+∞%".
 */
export function change(current: number | string | null | undefined, previous: number | string | null | undefined): number | null {
  if (current === null || current === undefined || previous === null || previous === undefined) return null
  const c = Number(current)
  const p = Number(previous)
  if (!Number.isFinite(c) || !Number.isFinite(p) || p === 0) return null
  return Math.round(((c - p) / Math.abs(p)) * 1000) / 10
}

/** A fraction as a whole-number percent for rings (0..100, clamped); null reads 0. */
export const pct = (fraction: number | null | undefined) => (fraction === null || fraction === undefined || !Number.isFinite(fraction) ? 0 : Math.max(0, Math.min(100, Math.round(fraction * 100))))

/** The salon's local date "YYYY-MM-DD" as a Date at noon UTC (weekday / day-of-month safe in every browser zone). */
export const dateOf = (iso: string) => new Date(`${iso}T12:00:00Z`)
/** A local date `n` days later (or earlier), as "YYYY-MM-DD". */
export const addDay = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/** Labels and values for the revenue chart: weekday names for the week, day of month for 30 days, month names for the year. */
export function revenueSeries(rev: NonNullable<Dashboard['revenue']>, range: 'week' | 'month' | 'year', lang = 'en'): { labels: string[]; values: number[] } {
  if (range === 'year') {
    const f = new Intl.DateTimeFormat(lang, { month: 'short', timeZone: 'UTC' })
    return { labels: rev.year.map((m) => f.format(dateOf(`${m.month}-01`))), values: rev.year.map((m) => Number(m.amount)) }
  }
  const rows = range === 'week' ? rev.week : rev.month
  const f = range === 'week' ? new Intl.DateTimeFormat(lang, { weekday: 'short', timeZone: 'UTC' }) : null
  return { labels: rows.map((d) => (f ? f.format(dateOf(d.date)) : String(Number(d.date.slice(8))))), values: rows.map((d) => Number(d.amount)) }
}

/** Sum of the chart's values. */
export const total = (values: number[]) => Math.round(values.reduce((s, v) => s + v, 0) * 100) / 100

/** Lead sources for the donut ({name, v}), with each one's share in percent (one decimal; 0 when there are none). */
export function sourceShares(sources: Array<{ source: string; count: number }>): Array<{ name: string; v: number; share: number }> {
  const all = sources.reduce((s, x) => s + x.count, 0)
  return sources.map((x) => ({ name: x.source, v: x.count, share: all ? Math.round((x.count / all) * 1000) / 10 : 0 }))
}

/**
 * The donut's slices: at most `max` (one colour each). With more sources, the biggest `max - 1` named ones stay and the
 * rest, with any "other" (leads without a source), add up to one "other" slice: one key, one legend entry.
 */
export function topSources(sources: Array<{ source: string; count: number }>, max = 6): Array<{ name: string; v: number; share: number }> {
  const all = sourceShares(sources)
  if (all.length <= max) return all
  const keep = all.filter((x) => x.name !== 'other').slice(0, max - 1)
  const rest = all.filter((x) => !keep.includes(x))
  const sum = all.reduce((s, x) => s + x.v, 0)
  const v = rest.reduce((s, x) => s + x.v, 0)
  return [...keep, { name: 'other', v, share: sum ? Math.round((v / sum) * 1000) / 10 : 0 }]
}

/** Reviews in three bands for the satisfaction bar: 4-5 stars, 3, 1-2 (percent of all, whole numbers). */
export function reviewBands(byRating: Array<{ rating: number; count: number }>): { good: number; mixed: number; poor: number } {
  const n = (r: number[]) => byRating.filter((x) => r.includes(x.rating)).reduce((s, x) => s + x.count, 0)
  const all = n([1, 2, 3, 4, 5])
  if (!all) return { good: 0, mixed: 0, poor: 0 }
  const good = Math.round((n([4, 5]) / all) * 100)
  const poor = Math.round((n([1, 2]) / all) * 100)
  return { good, mixed: Math.max(0, 100 - good - poor), poor }
}

/** Today's tasks for me: due today (any status) and overdue (not done), most pressing first, no duplicates. */
export function myDayTasks(today: TaskView[], overdue: TaskView[]): TaskView[] {
  const seen = new Set<string>()
  const rank = (t: TaskView) => (t.status === 'done' ? 2 : t.dueAt && overdue.some((o) => o.id === t.id) ? 0 : 1)
  return [...overdue, ...today]
    .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
    .sort((a, b) => rank(a) - rank(b) || (a.dueAt ?? '').localeCompare(b.dueAt ?? ''))
}

/** "3 of 5 done today": tasks due today that are done, over all due today (null when nothing is due today). */
export function tasksDone(today: TaskView[]): { done: number; of: number; fraction: number | null } {
  const done = today.filter((t) => t.status === 'done').length
  return { done, of: today.length, fraction: today.length ? done / today.length : null }
}

/** Does the goals stack have a card: the month's sales goal, or my tasks due today (once they've loaded)? */
export const hasGoalCards = (goals: Dashboard['goals'], tasks: { today: TaskView[]; loading?: boolean; error?: unknown }) =>
  Boolean(goals) || (!tasks.loading && !tasks.error && tasks.today.length > 0)

/** The shortcuts strip: the salon's main pages this member may open (the nav's own rule), in this order. */
const SHORTCUTS = [
  { id: 'calendar', art: 'planner' },
  { id: 'contacts', art: 'cards' },
  { id: 'pos', art: 'gift' },
  { id: 'inbox', art: 'windows' },
  { id: 'tasks', art: 'rocket' },
  { id: 'messages', art: 'windows' },
] as const
export function shortcuts(can: (p: string) => boolean, hasModule: (m: string) => boolean): Array<{ id: string; art: string }> {
  return SHORTCUTS.filter((s) => {
    const item = NAV.find((n) => n.id === s.id)
    return item ? allowed(item, can, hasModule) : false
  }).map((s) => ({ ...s }))
}

/** Appointment status → the theme's chip tone. */
export const STATUS_TONE: Record<string, string> = {
  pending: 'amber',
  confirmed: 'accent',
  checked_in: 'green',
  in_progress: 'green',
  completed: 'muted',
  no_show: 'red',
  cancelled: 'muted',
}

/** "14:30" style time of an instant in the salon's zone, in the user's language. */
export function timeIn(iso: string, tz: string, lang = 'en'): string {
  return new Intl.DateTimeFormat(lang, { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(new Date(iso))
}
