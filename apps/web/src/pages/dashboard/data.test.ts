import type { TaskView } from '@salon/shared'
import { describe, expect, it } from 'vitest'
import { addDay, change, clampWeek, dashboardPath, hasGoalCards, myDayTasks, pct, revenueSeries, reviewBands, shortcuts, sourceShares, tasksDone, timeIn, topSources, total, WEEK_LIMIT, weekKey, weekPath } from './data'

describe('change', () => {
  it('is the percent change, one decimal; nothing to compare with is null, never Infinity or NaN', () => {
    expect(change('150.00', '100.00')).toBe(50)
    expect(change(2, 3)).toBe(-33.3)
    expect(change(5, 0)).toBeNull()
    expect(change(0, 0)).toBeNull()
    expect(change(null, 3)).toBeNull()
    expect(change(3, undefined)).toBeNull()
    expect(change('x', '1')).toBeNull()
  })
})

describe('pct', () => {
  it('turns a fraction into a whole percent between 0 and 100; null is 0', () => {
    expect(pct(0.3333)).toBe(33)
    expect(pct(1.4)).toBe(100)
    expect(pct(null)).toBe(0)
    expect(pct(Number.NaN)).toBe(0)
  })
})

describe('revenueSeries', () => {
  const rev = {
    today: '30.00',
    sameDayLastWeek: '0.00',
    salesToday: 1,
    week: ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10'].map((date, i) => ({ date, amount: `${i}.50` })),
    month: [
      { date: '2026-10-12', amount: '1.00' },
      { date: '2026-11-10', amount: '2.25' },
    ],
    year: [
      { month: '2025-12', amount: '10.00' },
      { month: '2026-01', amount: '20.10' },
    ],
  }
  it('labels the week by weekday, 30 days by day of month and the year by month, with numbers from the strings', () => {
    expect(revenueSeries(rev, 'week')).toEqual({ labels: ['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue'], values: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5] })
    expect(revenueSeries(rev, 'month')).toEqual({ labels: ['12', '10'], values: [1, 2.25] })
    expect(revenueSeries(rev, 'year')).toEqual({ labels: ['Dec', 'Jan'], values: [10, 20.1] })
    expect(revenueSeries(rev, 'year', 'fr').labels).toEqual(['déc.', 'janv.'])
  })
  it('adds up without floating point crumbs', () => {
    expect(total([0.1, 0.2])).toBe(0.3)
  })
})

describe('sourceShares', () => {
  it('gives each source its share; none is 0, not NaN', () => {
    expect(sourceShares([
      { source: 'instagram', count: 2 },
      { source: 'other', count: 1 },
    ])).toEqual([
      { name: 'instagram', v: 2, share: 66.7 },
      { name: 'other', v: 1, share: 33.3 },
    ])
    expect(sourceShares([{ source: 'x', count: 0 }])).toEqual([{ name: 'x', v: 0, share: 0 }])
  })
})

describe('reviewBands', () => {
  it('splits ratings into 4-5, 3 and 1-2 stars that add up to 100', () => {
    const by = (c: number[]) => [5, 4, 3, 2, 1].map((rating, i) => ({ rating, count: c[i]! }))
    expect(reviewBands(by([1, 1, 0, 0, 0]))).toEqual({ good: 100, mixed: 0, poor: 0 })
    expect(reviewBands(by([1, 0, 1, 0, 1]))).toEqual({ good: 33, mixed: 34, poor: 33 })
    expect(reviewBands(by([0, 0, 0, 0, 0]))).toEqual({ good: 0, mixed: 0, poor: 0 })
  })
})

const task = (id: string, status: TaskView['status'], dueAt: string | null): TaskView => ({
  id,
  title: id,
  description: null,
  status,
  priority: 'normal',
  dueAt,
  assigneeUserId: null,
  assigneeName: null,
  clientId: null,
  clientName: null,
  appointmentId: null,
  leadId: null,
  leadName: null,
  createdBy: null,
  createdByName: null,
  completedAt: null,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
})

describe('my tasks for today', () => {
  it('puts overdue first, then today by time, done last, each once', () => {
    const today = [task('b', 'todo', '2026-11-10T12:00:00Z'), task('a', 'done', '2026-11-10T08:00:00Z'), task('c', 'doing', '2026-11-10T09:00:00Z'), task('o', 'todo', '2026-11-10T01:00:00Z')]
    const overdue = [task('o', 'todo', '2026-11-10T01:00:00Z'), task('old', 'todo', '2026-11-08T01:00:00Z')]
    expect(myDayTasks(today, overdue).map((t) => t.id)).toEqual(['old', 'o', 'c', 'b', 'a'])
  })
  it('counts the done ones of those due today', () => {
    expect(tasksDone([task('a', 'done', null), task('b', 'todo', null)])).toEqual({ done: 1, of: 2, fraction: 0.5 })
    expect(tasksDone([])).toEqual({ done: 0, of: 0, fraction: null })
  })
})

describe('shortcuts', () => {
  it('lists only the pages this member may open, by the nav rule', () => {
    const owner = shortcuts(() => true, () => true).map((s) => s.id)
    expect(owner).toEqual(['calendar', 'contacts', 'pos', 'inbox', 'tasks', 'messages'])
    const staff = new Set(['appointments.own', 'clients.own', 'reports.own', 'calls.own', 'tasks.use', 'chat.use'])
    expect(shortcuts((p) => staff.has(p), () => true).map((s) => s.id)).toEqual(['calendar', 'contacts', 'tasks', 'messages'])
    expect(shortcuts(() => true, (m) => m !== 'bookings' && m !== 'pos').map((s) => s.id)).toEqual(['contacts', 'inbox', 'tasks', 'messages'])
  })
})

describe('the rest', () => {
  it('steps local dates across month ends and clock changes', () => {
    expect(addDay('2026-03-07', 1)).toBe('2026-03-08')
    expect(addDay('2026-11-30', 7)).toBe('2026-12-07')
    expect(addDay('2026-01-02', -7)).toBe('2025-12-26')
  })
  it('asks for another week only when it is not this one', () => {
    expect(dashboardPath(0)).toBe('/reports/dashboard')
    expect(dashboardPath(-1)).toBe('/reports/dashboard?week=-1')
  })
  it('writes times in the salon zone', () => {
    expect(timeIn('2026-11-10T08:30:00Z', 'Asia/Kolkata', 'en-GB')).toBe('14:00')
    expect(timeIn('2026-03-08T07:30:00Z', 'America/Toronto', 'en-GB')).toBe('3:30')
  })
})

// Review fixes (Phase 15 review).
describe('lead sources past six', () => {
  it('folds the rest into the one "other" slice (one key, one legend entry), with leads that had no source', () => {
    const sources = [
      { source: 'instagram', count: 9 },
      { source: 'other', count: 8 },
      { source: 'walk_in', count: 7 },
      { source: 'website', count: 6 },
      { source: 'referral', count: 5 },
      { source: 'facebook', count: 4 },
      { source: 'google', count: 1 },
    ]
    const rows = topSources(sources)
    expect(rows.map((r) => r.name)).toEqual(['instagram', 'walk_in', 'website', 'referral', 'facebook', 'other'])
    expect(rows.filter((r) => r.name === 'other')).toHaveLength(1)
    expect(rows.at(-1)).toEqual({ name: 'other', v: 9, share: 22.5 })
    expect(rows.reduce((s, r) => s + r.v, 0)).toBe(40)
  })
  it('leaves six or fewer as they are', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'other'].map((source, i) => ({ source, count: 6 - i }))
    expect(topSources(six).map((r) => r.name)).toEqual(['a', 'b', 'c', 'd', 'e', 'other'])
    expect(topSources([])).toEqual([])
  })
  it('makes an "other" slice when there was none', () => {
    const rows = topSources(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((source) => ({ source, count: 1 })))
    expect(rows.map((r) => r.name)).toEqual(['a', 'b', 'c', 'd', 'e', 'other'])
    expect(rows.at(-1)).toMatchObject({ v: 3, share: 37.5 })
  })
})

describe('the week calendar', () => {
  it('reads other weeks from their own route, and goes no further than the API allows', () => {
    expect(weekPath(1)).toBe('/reports/dashboard/week?week=1')
    expect(weekPath(-3)).toBe('/reports/dashboard/week?week=-3')
    expect(weekKey(2)).toEqual(['dashboard', 'week', 2])
    expect(WEEK_LIMIT).toBe(104)
    expect([clampWeek(105), clampWeek(-105), clampWeek(3)]).toEqual([104, -104, 3])
  })
})

describe('the goals stack', () => {
  const goals = { month: '2026-11', from: '2026-11-01', to: '2026-11-30', target: '1.00', sales: '0.00', attainment: 0, staff: [] }
  it('shows only when it has a card: a sales goal, or tasks due today once they have loaded', () => {
    expect(hasGoalCards(null, { today: [] })).toBe(false)
    expect(hasGoalCards(null, { today: [task('a', 'todo', null)], loading: true })).toBe(false)
    expect(hasGoalCards(null, { today: [task('a', 'todo', null)], error: new Error('x') })).toBe(false)
    expect(hasGoalCards(null, { today: [task('a', 'todo', null)] })).toBe(true)
    expect(hasGoalCards(goals, { today: [], loading: true })).toBe(true)
  })
})
