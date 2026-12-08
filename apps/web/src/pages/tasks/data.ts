import { localDate, localToInstant, wallClock } from '@salon/domain'
import type { TaskPriority, TaskStatus, TaskView } from '@salon/shared'
import { fetchAll, LIST_CAP, type Page } from '../../lib/paging'

export { LIST_CAP }

/**
 * Tasks (Phase 14; the theme's Tasks page): GET /tasks rows, the query key the realtime event refetches
 * (tasks.changed → ['tasks']), the theme's columns mapped to the API's statuses (its "In progress" is `doing`; "In
 * review" is gone) and its priorities (its "medium" is `normal`, plus `urgent`).
 */
export type Task = TaskView
export interface TaskList {
  data: Task[]
  total: number
  next: string | null
}
export const TASKS_KEY = ['tasks'] as const

export const STATUS_ICON: Record<TaskStatus, string> = { todo: 'note', doing: 'clock', done: 'checkCircle' }
export const STATUS_TONE: Record<TaskStatus, string> = { todo: 'muted', doing: 'accent', done: 'green' }
export const PRI_RANK: Record<TaskPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 }
/** The theme's <Priority> knows high / medium / low; urgent shows as high, normal as medium. */
export const THEME_PRIORITY: Record<TaskPriority, string> = { urgent: 'high', high: 'high', normal: 'medium', low: 'low' }

export type TaskFilter = 'all' | 'today' | 'upcoming' | 'overdue' | 'done'

/**
 * Every time on the Tasks page is the salon's (its time zone, as the API's due=today/overdue filters and the
 * task-due notice), not the browser's: a manager abroad sees the salon's "today" (Phase 14 review). The conversion is
 * @salon/domain's localToInstant, as the calendar's.
 */
const BROWSER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone

/** The instant a local time (minutes after midnight) falls at in tz; a time skipped by a DST jump moves forward with the clocks. */
function instantAt(date: string, minutes: number, tz: string): number | null {
  for (let m = minutes; m < minutes + 180; m++) {
    const t = localToInstant(date, m, tz)
    if (t !== null) return t
  }
  return null
}

const nextDate = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

/** The salon's day [start, end) around `now`. */
export function salonDay(now: number, tz: string = BROWSER_TZ) {
  const date = localDate(now, tz)
  return { start: instantAt(date, 0, tz) ?? now, end: instantAt(nextDate(date), 0, tz) ?? now + 86_400_000 }
}

/** Which tasks a filter keeps (tasks with no due date are only in "all" and, when done, "done"). */
export function taskTest(filter: TaskFilter, now: number, tz: string = BROWSER_TZ): (t: Pick<Task, 'status' | 'dueAt'>) => boolean {
  const d = salonDay(now, tz)
  const due = (t: Pick<Task, 'dueAt'>) => (t.dueAt ? Date.parse(t.dueAt) : null)
  switch (filter) {
    case 'today':
      return (t) => {
        const x = due(t)
        return x !== null && x >= d.start && x < d.end
      }
    case 'upcoming':
      return (t) => t.status !== 'done' && (due(t) ?? -1) >= d.end
    case 'overdue':
      return (t) => t.status !== 'done' && due(t) !== null && due(t)! < now
    case 'done':
      return (t) => t.status === 'done'
    default:
      return () => true
  }
}

/** Board / list order: most urgent first, then soonest due (no due date last). */
export function byUrgency(a: Pick<Task, 'priority' | 'dueAt'>, b: Pick<Task, 'priority' | 'dueAt'>): number {
  const p = PRI_RANK[a.priority] - PRI_RANK[b.priority]
  if (p) return p
  const da = a.dueAt ? Date.parse(a.dueAt) : Infinity
  const db = b.dueAt ? Date.parse(b.dueAt) : Infinity
  return da === db ? 0 : da < db ? -1 : 1
}

/** The form's date (yyyy-mm-dd) and time (hh:mm), in the salon's zone, as an ISO instant; null when no date. */
export function dueFromForm(date: string, time: string, tz: string = BROWSER_TZ): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return null
  const [hh, mm] = (time || '17:00').split(':').map(Number)
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null
  const m = (hh ?? 17) * 60 + (mm ?? 0)
  let at = localToInstant(date, m, tz)
  // A time skipped by a DST jump moves forward with the clocks (02:30 on a spring-forward night is 03:30), as
  // lib/zoned.ts: the duration from the last minute before the gap is kept.
  for (let back = 1; at === null && back <= 180; back++) {
    const before = localToInstant(date, m - back, tz)
    if (before !== null) at = before + back * 60_000
  }
  return at === null ? null : new Date(at).toISOString()
}

const pad = (n: number) => String(n).padStart(2, '0')

/** A due instant as the form's date and time in the salon's zone. */
export function formFromDue(iso: string, tz: string = BROWSER_TZ): { date: string; time: string } {
  const w = wallClock(Date.parse(iso), tz)
  return { date: `${w.y}-${pad(w.m)}-${pad(w.d)}`, time: `${pad(w.hh)}:${pad(w.mm)}` }
}

/** Tomorrow's date in the salon (the form's default). */
export const salonTomorrow = (tz: string = BROWSER_TZ, now: number = Date.now()) => nextDate(localDate(now, tz))

/** "12 May", the salon's day. */
export function salonDateShort(ms: number, tz: string = BROWSER_TZ, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { timeZone: tz, day: 'numeric', month: 'short' }).format(new Date(ms))
}

/** "Today", "Tomorrow", "Yesterday", "in 3 days", "2 days late", counted in the salon's days. */
export function salonUntil(ms: number, now: number, tz: string = BROWSER_TZ): string {
  const day = (x: number) => Date.parse(`${localDate(x, tz)}T00:00:00Z`)
  const d = Math.round((day(ms) - day(now)) / 86_400_000)
  // The theme's until() wording (lib/format.js), counted in the salon's days.
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  if (d === -1) return 'Yesterday'
  return d > 0 ? `in ${d} days` : `${-d} days late`
}

/** The salon's time zone from the session (the browser's when there is none). */
export const salonZone = (session: { tenant?: { timezone?: string } | null } | null | undefined) => session?.tenant?.timezone || BROWSER_TZ

/** The tasks for the page: open ones (to do, in progress) first, so done ones can never crowd them out of the cap. */
export async function fetchTasks(get: (path: string) => Promise<Page<Task>>, cap: number = LIST_CAP): Promise<{ data: Task[]; capped: boolean }> {
  const open: Task[] = []
  let capped = false
  for (const status of ['todo', 'doing'] as const) {
    const r = await fetchAll<Task>(get, `/tasks?status=${status}&limit=200`, cap - open.length)
    open.push(...r.data)
    capped ||= r.capped
    if (open.length >= cap) return { data: open, capped: true }
  }
  const done = await fetchAll<Task>(get, '/tasks?status=done&limit=200', cap - open.length)
  return { data: [...open, ...done.data], capped: capped || done.capped }
}
