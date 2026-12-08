import { describe, expect, it } from 'vitest'
import { costPerCharged, dayLabels, eventLabel, durationText, metaMoney, nonZero, rangeOf, rateText, reportPath, tickEvery } from './insights'

describe('ranges', () => {
  it('ends with the salon today and counts today in', () => {
    expect(rangeOf('7d', '2026-11-10')).toEqual({ from: '2026-11-04', to: '2026-11-10' })
    expect(rangeOf('30d', '2026-03-08')).toEqual({ from: '2026-02-07', to: '2026-03-08' })
    expect(rangeOf('90d', '2026-01-15')).toEqual({ from: '2025-10-18', to: '2026-01-15' })
  })
  it('builds the report address, with a download format when asked', () => {
    expect(reportPath('calls', { from: '2026-11-01', to: '2026-11-30' })).toBe('/reports/calls?from=2026-11-01&to=2026-11-30')
    expect(reportPath('whatsapp', { from: '2026-11-01', to: '2026-11-30' }, 'xlsx')).toBe('/reports/whatsapp?from=2026-11-01&to=2026-11-30&format=xlsx')
  })
})

describe('numbers', () => {
  it('writes rates as percents and nothing-to-count as a dash', () => {
    expect(rateText(0.625)).toBe('62.5%')
    expect(rateText(1)).toBe('100.0%')
    expect(rateText(null)).toBe('—')
    expect(rateText(Number.NaN)).toBe('—')
  })
  it('writes durations', () => {
    expect(durationText(45)).toBe('45s')
    expect(durationText(185)).toBe('3m 05s')
    expect(durationText(3720)).toBe('1h 02m')
    expect(durationText(null)).toBe('—')
  })
  it("writes Meta's charges in the WhatsApp account's currency, up to 4 decimals", () => {
    expect(metaMoney(0.1254, 'USD')).toBe('$0.1254')
    expect(metaMoney(2, 'USD')).toBe('$2.00')
    expect(metaMoney(0, null)).toBe('0')
  })
  it('works out the cost per charged message', () => {
    const cost = { currency: 'USD', syncedAt: null, totalCost: 0.5, categories: [{ category: 'utility', sent: 5, charged: 4, free: 1, cost: 0.5 }] }
    expect(costPerCharged(cost)).toBe(0.125)
    expect(costPerCharged({ ...cost, totalCost: 0, categories: [] })).toBeNull()
  })
})

describe('charts', () => {
  it('labels a week by weekday and longer ranges by date', () => {
    expect(dayLabels(['2026-11-09', '2026-11-10'])).toEqual(['Mon', 'Tue'])
    expect(dayLabels(Array.from({ length: 8 }, (_, i) => `2026-11-0${i + 1}`)).slice(0, 2)).toEqual(['Nov 1', 'Nov 2'])
    expect(tickEvery(7)).toBe(1)
    // 30 days: every 5th (the 29th label would sit on top of the last one with every 4th).
    expect(tickEvery(30)).toBe(5)
    expect(tickEvery(90)).toBe(13)
    expect(tickEvery(31)).toBe(4)
  })
  it('keeps the counted rows, largest first', () => {
    expect(nonZero([
      { k: 'a', count: 0 },
      { k: 'b', count: 2 },
      { k: 'c', count: 5 },
      { k: 'd', count: 2 },
    ]).map((r) => r.k)).toEqual(['c', 'b', 'd'])
  })
})

describe('eventLabel', () => {
  it('turns an event name into words', () => {
    expect(eventLabel('booking_confirmed')).toBe('Booking confirmed')
    expect(eventLabel('inbox_reply')).toBe('Inbox reply')
  })
})
