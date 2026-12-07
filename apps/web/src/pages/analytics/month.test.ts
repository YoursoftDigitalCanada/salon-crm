import { describe, expect, it } from 'vitest'
import { shiftMonth, thisMonth } from './month'

describe('commission months', () => {
  it('steps over the turn of the year both ways', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01')
    expect(shiftMonth('2027-01', -1)).toBe('2026-12')
    expect(shiftMonth('2026-03', -15)).toBe('2024-12')
    expect(thisMonth(new Date(2026, 0, 31))).toBe('2026-01')
  })
})
