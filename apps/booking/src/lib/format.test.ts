import { afterEach, describe, expect, it, vi } from 'vitest'
import { addDays, clock, dayParts, formatLocale, money, time, todayIn, uses12h } from './format'

afterEach(() => vi.unstubAllGlobals())

describe('format', () => {
  it("the browser's own locale when it's the language shown", () => {
    vi.stubGlobal('navigator', { language: 'en-GB' })
    expect(formatLocale('en')).toBe('en-GB')
    expect(formatLocale('hi')).toBe('hi')
    // French is Canadian unless the browser says which French
    expect(formatLocale('fr')).toBe('fr-CA')
    vi.stubGlobal('navigator', { language: 'fr-FR' })
    expect(formatLocale('fr')).toBe('fr-FR')
  })
  it('12- or 24-hour by locale, in the salon zone whatever the browser zone', () => {
    expect(uses12h('en-US')).toBe(true)
    expect(uses12h('en-GB')).toBe(false)
    expect(clock('15:30', 'en-GB')).toBe('15:30')
    expect(clock('15:30', 'en-US')).toMatch(/03:30\s?PM/)
    expect(time('2026-12-15T10:00:00.000Z', 'Asia/Kolkata', 'en-GB')).toBe('15:30')
  })
  it('days and money', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(dayParts('2026-12-15', 'en-GB')).toMatchObject({ weekday: 'Tue', day: 15, weekdayIndex: 2 })
    expect(money('2500', 'INR', 'en-IN')).toBe('₹2,500')
    expect(money('12.5', 'EUR', 'it')).toMatch(/12,50/)
    expect(todayIn('Asia/Kolkata')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
