import { describe, expect, it } from 'vitest'
import { isoToZoned, offsetMinutes, zonedToIso } from './zoned'

describe('zoned times', () => {
  it('reads a wall time in a fixed-offset zone', () => {
    expect(zonedToIso('2027-01-10T09:00', 'Asia/Kolkata')).toBe('2027-01-10T09:00:00+05:30')
    expect(zonedToIso('2027-01-10T23:45', 'UTC')).toBe('2027-01-10T23:45:00+00:00')
  })

  it('follows daylight saving on either side of the change', () => {
    expect(zonedToIso('2027-01-10T09:00', 'America/New_York')).toBe('2027-01-10T09:00:00-05:00')
    expect(zonedToIso('2027-07-10T09:00', 'America/New_York')).toBe('2027-07-10T09:00:00-04:00')
    expect(zonedToIso('2027-07-10T09:00', 'Europe/Rome')).toBe('2027-07-10T09:00:00+02:00')
  })

  it('moves a time skipped by spring-forward on with the clocks', () => {
    // 14 Mar 2027, New York: 02:00 jumps to 03:00.
    expect(zonedToIso('2027-03-14T02:30', 'America/New_York')).toBe('2027-03-14T03:30:00-04:00')
  })

  it('takes the first of a repeated fall-back time', () => {
    // 7 Nov 2027, New York: 01:00–02:00 happens twice.
    expect(zonedToIso('2027-11-07T01:30', 'America/New_York')).toBe('2027-11-07T01:30:00-04:00')
  })

  it('round-trips through the input format, and refuses junk', () => {
    const iso = zonedToIso('2027-05-01T18:15', 'Asia/Kolkata')!
    expect(isoToZoned(iso, 'Asia/Kolkata')).toBe('2027-05-01T18:15')
    expect(isoToZoned('2027-05-01T12:45:00Z', 'Asia/Kolkata')).toBe('2027-05-01T18:15')
    expect(zonedToIso('2027-05-01', 'UTC')).toBeNull()
    expect(offsetMinutes(Date.parse('2027-05-01T00:00:00Z'), 'Asia/Kathmandu')).toBe(345)
  })
})
