// Phase 14 review: the Tasks page's "today", "overdue", due dates and the task form use the salon's time zone, not
// the browser's. The browser here is put far from the salon (Kiritimati, UTC+14, vs Toronto, UTC-5/-4).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dueFromForm, fetchTasks, formFromDue, salonDateShort, salonDay, salonTomorrow, salonUntil, type Task, taskTest } from './data'
import { fetchAll } from '../../lib/paging'

const SALON = 'America/Toronto'
let tz0: string | undefined
beforeAll(() => {
  tz0 = process.env.TZ
  process.env.TZ = 'Pacific/Kiritimati'
})
afterAll(() => {
  process.env.TZ = tz0
})

describe('salon time zone, browser elsewhere', () => {
  it('the browser really is in another zone', () => {
    expect(new Date(Date.parse('2027-03-10T15:00:00Z')).getHours()).toBe(5) // 15:00 UTC is 05:00 next day in UTC+14
  })

  it("today is the salon's day: 23:30 in Toronto is still that day though the browser is already on the next", () => {
    const now = Date.parse('2027-03-11T04:30:00Z') // 23:30 on 10 March in Toronto (EST), 18:30 on 11 March in Kiritimati
    const d = salonDay(now, SALON)
    expect(new Date(d.start).toISOString()).toBe('2027-03-10T05:00:00.000Z')
    expect(new Date(d.end).toISOString()).toBe('2027-03-11T05:00:00.000Z')
    const today = taskTest('today', now, SALON)
    expect(today({ status: 'todo', dueAt: '2027-03-10T14:00:00.000Z' })).toBe(true) // 09:00 Toronto, 10 March
    expect(today({ status: 'todo', dueAt: '2027-03-11T06:00:00.000Z' })).toBe(false) // 01:00 Toronto, 11 March
    expect(taskTest('upcoming', now, SALON)({ status: 'todo', dueAt: '2027-03-11T06:00:00.000Z' })).toBe(true)
    expect(taskTest('overdue', now, SALON)({ status: 'todo', dueAt: '2027-03-11T04:00:00.000Z' })).toBe(true)
    expect(taskTest('overdue', now, SALON)({ status: 'done', dueAt: '2027-03-11T04:00:00.000Z' })).toBe(false)
  })

  it("a spring-forward day in the salon is 23 hours", () => {
    const d = salonDay(Date.parse('2027-03-14T15:00:00Z'), SALON)
    expect(new Date(d.start).toISOString()).toBe('2027-03-14T05:00:00.000Z')
    expect(d.end - d.start).toBe(23 * 3_600_000)
  })

  it("the form's date and time are the salon's, both ways (as @salon/domain localToInstant)", () => {
    expect(dueFromForm('2027-03-10', '17:00', SALON)).toBe('2027-03-10T22:00:00.000Z')
    expect(dueFromForm('2027-07-10', '09:30', SALON)).toBe('2027-07-10T13:30:00.000Z')
    expect(formFromDue('2027-03-10T22:00:00.000Z', SALON)).toEqual({ date: '2027-03-10', time: '17:00' })
    // 02:30 doesn't exist on the spring-forward night: it moves forward with the clocks
    expect(dueFromForm('2027-03-14', '02:30', SALON)).toBe('2027-03-14T07:30:00.000Z')
    expect(dueFromForm('', '10:00', SALON)).toBeNull()
    expect(dueFromForm('2027-03-10', 'xx', SALON)).toBeNull()
    expect(salonTomorrow(SALON, Date.parse('2027-03-11T04:30:00Z'))).toBe('2027-03-11')
  })

  it("due labels count the salon's days", () => {
    const now = Date.parse('2027-03-11T04:30:00Z')
    expect(salonUntil(Date.parse('2027-03-10T14:00:00Z'), now, SALON)).toBe('Today')
    expect(salonUntil(Date.parse('2027-03-11T06:00:00Z'), now, SALON)).toBe('Tomorrow')
    expect(salonUntil(Date.parse('2027-03-08T14:00:00Z'), now, SALON)).toBe('2 days late')
    expect(salonDateShort(Date.parse('2027-03-11T04:30:00Z'), SALON, 'en-GB')).toBe('10 Mar')
  })
})

const task = (id: number, status: Task['status']) => ({ id: String(id), status }) as Task

describe('reading every row', () => {
  it('follows next to the end', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => i)
    const seen: string[] = []
    const get = async (path: string) => {
      seen.push(path)
      const at = Number(new URLSearchParams(path.split('?')[1]).get('cursor') ?? 0)
      return { data: rows.slice(at, at + 200), next: at + 200 < rows.length ? String(at + 200) : null }
    }
    const r = await fetchAll(get, '/leads?limit=200')
    expect(r.data).toEqual(rows)
    expect(r.capped).toBe(false)
    expect(seen).toEqual(['/leads?limit=200', '/leads?limit=200&cursor=200', '/leads?limit=200&cursor=400'])
  })

  it('stops at the cap and says so', async () => {
    const get = async (path: string) => {
      const at = Number(new URLSearchParams(path.split('?')[1]).get('cursor') ?? 0)
      return { data: [at, at + 1, at + 2], next: String(at + 3) }
    }
    const r = await fetchAll(get, '/x', 7)
    expect(r.data).toHaveLength(7)
    expect(r.capped).toBe(true)
  })

  it('open tasks come first and are never crowded out by done ones', async () => {
    const by: Record<string, Task[]> = {
      todo: [task(1, 'todo'), task(2, 'todo')],
      doing: [task(3, 'doing')],
      done: Array.from({ length: 10 }, (_, i) => task(100 + i, 'done')),
    }
    const get = async (path: string) => ({ data: by[new URLSearchParams(path.split('?')[1]).get('status')!]!, next: null })
    const r = await fetchTasks(get, 5)
    expect(r.data.map((x) => x.id)).toEqual(['1', '2', '3', '100', '101'])
    expect(r.capped).toBe(true)
    const small = await fetchTasks(get, 2)
    expect(small.data.map((x) => x.status)).toEqual(['todo', 'todo'])
  })
})
