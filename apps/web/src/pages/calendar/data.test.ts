import { describe, expect, it } from 'vitest'
import { addDays, type Appointment, blockColor, canMove, canResize, clockAt, dayStart, hourRange, lanes, minuteOfDay, nextActions, snapMinute, STATUS_COLOR, stepDate, viewDates, weekStart } from './data'

const appt = (startsAt: string, endsAt: string): Appointment => ({
  id: startsAt,
  refCode: 'A00001',
  branchId: 'b',
  status: 'confirmed',
  source: 'staff',
  startsAt,
  endsAt,
  notes: null,
  internalNotes: null,
  client: null,
  recurrenceId: null,
  classId: null,
  createdAt: startsAt,
  items: [],
  total: '0.00',
})

describe('calendar dates', () => {
  it('does calendar arithmetic across months, years and leap days', () => {
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31')
  })

  it('starts weeks on Monday', () => {
    expect(weekStart('2026-12-08')).toBe('2026-12-07') // Tuesday → Monday
    expect(weekStart('2026-12-13')).toBe('2026-12-07') // Sunday → the Monday before
    expect(weekStart('2026-12-07')).toBe('2026-12-07')
  })

  it('knows the dates each view covers and where previous/next go', () => {
    expect(viewDates('day', '2026-12-08')).toEqual({ first: '2026-12-08', last: '2026-12-08' })
    expect(viewDates('week', '2026-12-08')).toEqual({ first: '2026-12-07', last: '2026-12-13' })
    expect(viewDates('month', '2028-02-10')).toEqual({ first: '2028-02-01', last: '2028-02-29' })
    expect(viewDates('list', '2026-12-08')).toEqual({ first: '2026-12-08', last: '2026-12-21' })
    expect(stepDate('day', '2026-12-31', 1)).toBe('2027-01-01')
    expect(stepDate('week', '2026-12-08', -1)).toBe('2026-12-01')
    expect(stepDate('month', '2026-12-31', 1)).toBe('2027-01-01')
    expect(stepDate('month', '2026-01-15', -1)).toBe('2025-12-01')
  })

  it("uses the salon's zone, not the browser's, and survives daylight saving", () => {
    expect(new Date(dayStart('2026-12-08', 'Asia/Kolkata')).toISOString()).toBe('2026-12-07T18:30:00.000Z')
    // New York loses 02:00–03:00 on 8 March 2026: the day still starts at midnight local, and lasts 23 hours
    const ny = 'America/New_York'
    expect(dayStart('2026-03-09', ny) - dayStart('2026-03-08', ny)).toBe(23 * 3_600_000)
    expect(clockAt('2026-12-08T04:30:00Z', 'Asia/Kolkata')).toBe('10:00')
    expect(minuteOfDay(Date.parse('2026-12-08T04:30:00Z'), 'Asia/Kolkata')).toBe(600)
  })
})

describe('calendar layout', () => {
  it('puts overlapping appointments side by side and lets separate ones use the full width', () => {
    const out = lanes([
      { id: 'a', start: 600, end: 660 },
      { id: 'b', start: 630, end: 690 },
      { id: 'c', start: 700, end: 730 },
    ])
    expect(out.map((o) => [o.e.id, o.lane, o.lanes])).toEqual([
      ['a', 0, 2],
      ['b', 1, 2],
      ['c', 0, 1],
    ])
  })

  it('shows 08:00–21:00 at least, wider when bookings fall outside', () => {
    const tz = 'Asia/Kolkata'
    expect(hourRange([], tz)).toEqual([8, 21])
    expect(hourRange([appt('2026-12-08T01:00:00Z', '2026-12-08T02:00:00Z')], tz)).toEqual([6, 21]) // 06:30–07:30
    expect(hourRange([appt('2026-12-08T16:00:00Z', '2026-12-08T17:15:00Z')], tz)).toEqual([8, 23]) // 21:30–22:45
  })
})

describe('status buttons', () => {
  it('offers the next steps of the flow, and no-show only once the time has passed', () => {
    const start = '2026-12-08T10:00:00Z'
    const before = Date.parse(start) - 60_000
    const after = Date.parse(start) + 60_000
    expect(nextActions('confirmed', start, before)).toEqual(['check-in', 'start', 'complete', 'cancel'])
    expect(nextActions('confirmed', start, after)).toEqual(['check-in', 'start', 'complete', 'cancel', 'no-show'])
    expect(nextActions('pending', start, before)).toEqual(['confirm', 'check-in', 'start', 'complete', 'cancel'])
    expect(nextActions('in_progress', start, after)).toEqual(['complete'])
    for (const s of ['completed', 'cancelled', 'no_show'] as const) expect(nextActions(s, start, after)).toEqual([])
  })
})

describe('drag and drop', () => {
  it('snaps to quarter hours and stays inside the grid', () => {
    // 80 px an hour: 20 px is 15 minutes
    expect(snapMinute(600, 0, 80, 480, 1260)).toBe(600)
    expect(snapMinute(600, 9, 80, 480, 1260)).toBe(600) // under half a snap stays
    expect(snapMinute(600, 11, 80, 480, 1260)).toBe(615)
    expect(snapMinute(600, -60, 80, 480, 1260)).toBe(555)
    expect(snapMinute(607, 0, 80, 480, 1260)).toBe(600) // an odd start lands on the grid
    expect(snapMinute(600, -10_000, 80, 480, 1260)).toBe(480)
    expect(snapMinute(600, 10_000, 80, 480, 1230)).toBe(1230)
  })

  it('moves only what can still change', () => {
    expect(['pending', 'confirmed', 'checked_in'].every((s) => canMove(s as Appointment['status']))).toBe(true)
    expect(canMove('in_progress')).toBe(false)
    expect(canResize('in_progress')).toBe(true)
    for (const s of ['completed', 'cancelled', 'no_show'] as const) expect([canMove(s), canResize(s)]).toEqual([false, false])
  })

  it('colours a block by status, stylist or service', () => {
    const a: Appointment = {
      ...appt('2026-12-08T04:30:00Z', '2026-12-08T05:30:00Z'),
      items: [
        {
          id: '1',
          serviceId: 's1',
          serviceName: 'Cut',
          color: '#111111',
          staffId: 'asha',
          staffName: 'Asha',
          staffColor: '#aa0000',
          resourceId: null,
          resourceName: null,
          startsAt: '',
          endsAt: '',
          durationMin: 30,
          price: '0',
          status: 'confirmed',
        },
        {
          id: '2',
          serviceId: 's2',
          serviceName: 'Colour',
          color: null,
          staffId: 'bela',
          staffName: 'Bela',
          staffColor: '#00aa00',
          resourceId: null,
          resourceName: null,
          startsAt: '',
          endsAt: '',
          durationMin: 30,
          price: '0',
          status: 'confirmed',
        },
      ],
    }
    expect(blockColor(a, 'status')).toBe(STATUS_COLOR.confirmed)
    expect(blockColor(a, 'staff')).toBe('#aa0000')
    expect(blockColor(a, 'staff', 'bela')).toBe('#00aa00') // a stylist's column uses their part
    expect(blockColor(a, 'service')).toBe('#111111')
    expect(blockColor(a, 'service', 'bela')).toBe('#7c5cff') // no colour set: the theme's accent
  })
})
