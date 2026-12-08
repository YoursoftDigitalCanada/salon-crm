import { describe, expect, it } from 'vitest'
import { leadKpis, leadQuery, stageColor, stageTone } from './data'
import { byUrgency, dueFromForm, taskTest } from '../tasks/data'
import { searchHits, splitLink } from '../../layout/search'
import { activityQuery } from '../activity/data'

const stages = [
  { id: 'a', kind: 'open' as const },
  { id: 'b', kind: 'open' as const },
  { id: 'w', kind: 'won' as const },
  { id: 'l', kind: 'lost' as const },
]

describe('leads data', () => {
  it('builds the list query with only what is set', () => {
    expect(leadQuery({})).toBe('?limit=200')
    expect(leadQuery({ q: ' asha ', owner: 'all', sort: 'value_desc' })).toBe('?limit=200&q=asha&sort=value_desc')
    expect(leadQuery({ owner: 'me', status: 'won' })).toBe('?limit=200&owner=me&status=won')
  })
  it('colours stages by position, won green, lost muted', () => {
    expect(stageColor(stages, 'a')).toBe('var(--accent-2)')
    expect(stageColor(stages, 'b')).toBe('var(--blue)')
    expect(stageColor(stages, 'w')).toBe('var(--green)')
    expect(stageColor(stages, 'l')).toBe('var(--muted)')
    expect(stageColor(stages, 'x')).toBe('var(--muted)')
    expect(stageTone('won')).toBe('green')
  })
  it('works out the KPI strip', () => {
    const now = Date.parse('2026-12-15T12:00:00Z')
    const k = leadKpis(
      [
        { value: '100', stage: { id: 'a', name: 'New', kind: 'open' }, updatedAt: '2026-12-10T00:00:00Z' },
        { value: '300', stage: { id: 'w', name: 'Booked', kind: 'won' }, updatedAt: '2026-12-12T00:00:00Z' },
        { value: '500', stage: { id: 'w', name: 'Booked', kind: 'won' }, updatedAt: '2026-10-12T00:00:00Z' },
        { value: '900', stage: { id: 'l', name: 'Lost', kind: 'lost' }, updatedAt: '2026-12-12T00:00:00Z' },
      ],
      now,
    )
    expect(k).toEqual({ open: 100, openCount: 1, wonMonth: 300, wonMonthCount: 1, avg: 300, winRate: 2 / 3 })
    expect(leadKpis([], now).winRate).toBe(0)
  })
})

describe('tasks data', () => {
  const now = new Date(2026, 11, 15, 12, 0).getTime()
  const at = (h: number, d = 15) => new Date(2026, 11, d, h).toISOString()
  it('filters today, overdue, upcoming, done', () => {
    expect(taskTest('today', now)({ status: 'todo', dueAt: at(18) })).toBe(true)
    expect(taskTest('today', now)({ status: 'todo', dueAt: null })).toBe(false)
    expect(taskTest('overdue', now)({ status: 'todo', dueAt: at(9) })).toBe(true)
    expect(taskTest('overdue', now)({ status: 'done', dueAt: at(9) })).toBe(false)
    expect(taskTest('upcoming', now)({ status: 'todo', dueAt: at(9, 16) })).toBe(true)
    expect(taskTest('done', now)({ status: 'done', dueAt: null })).toBe(true)
  })
  it('orders by priority, then due date, no date last', () => {
    const xs = [
      { id: 1, priority: 'normal' as const, dueAt: null },
      { id: 2, priority: 'normal' as const, dueAt: at(9) },
      { id: 3, priority: 'urgent' as const, dueAt: at(20) },
    ]
    expect([...xs].sort(byUrgency).map((x) => x.id)).toEqual([3, 2, 1])
  })
  it('reads the form date and time as a local instant', () => {
    expect(dueFromForm('', '10:00')).toBeNull()
    expect(dueFromForm('2026-12-15', '09:30')).toBe(new Date(2026, 11, 15, 9, 30).toISOString())
    expect(dueFromForm('2026-12-15', '')).toBe(new Date(2026, 11, 15, 17, 0).toISOString())
  })
})

describe('search hits', () => {
  it('turns API links into pages to open, in group order', () => {
    expect(splitLink('/deals/abc')).toEqual({ view: 'deals', param: 'abc' })
    expect(splitLink('https://evil.test')).toBeNull()
    const hits = searchHits({
      products: [{ id: 'p', title: 'Serum', subtitle: null, link: '/inventory/p' }],
      clients: [{ id: 'c', title: 'Asha', subtitle: '+91', link: '/contacts/c' }],
      appointments: [],
      leads: [],
      tasks: [],
    })
    expect(hits.map((h) => [h.group, h.view, h.param, h.meta])).toEqual([
      ['clients', 'contacts', 'c', '+91'],
      ['products', 'inventory', 'p', ''],
    ])
    expect(searchHits(null)).toEqual([])
  })
})

describe('activity query', () => {
  it('sends only what is set', () => {
    expect(activityQuery({ type: 'all', q: '' })).toBe('/activity?limit=30')
    expect(activityQuery({ type: 'deal', q: ' x ' }, 'c1')).toBe('/activity?limit=30&type=deal&q=x&cursor=c1')
  })
})
