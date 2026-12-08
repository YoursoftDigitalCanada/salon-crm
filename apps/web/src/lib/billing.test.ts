import { describe, expect, it } from 'vitest'
import { billingBanner, billingLocked, changeKind, daysLeft, meterPct, meterTone, money, planPrice } from './billing'

const NOW = Date.parse('2027-03-01T12:00:00Z')
const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

describe('billing banner', () => {
  it('counts trial days rounded up, urgent in the last three, "over" once it has passed', () => {
    expect(daysLeft(iso(NOW + 14 * DAY), NOW)).toBe(14)
    expect(daysLeft(iso(NOW + 2 * DAY + 1), NOW)).toBe(3)
    expect(daysLeft(iso(NOW - 1), NOW)).toBe(0)
    expect(daysLeft(null, NOW)).toBe(0)
    expect(billingBanner('trial', iso(NOW + 10 * DAY), NOW)).toEqual({ kind: 'trial', days: 10, urgent: false })
    expect(billingBanner('trial', iso(NOW + 3 * DAY), NOW)).toEqual({ kind: 'trial', days: 3, urgent: true })
    expect(billingBanner('trial', iso(NOW - DAY), NOW)).toEqual({ kind: 'trial_over' })
    expect(billingBanner('trial', null, NOW)).toBeNull()
  })
  it('says past due, read-only and suspended; nothing for an active salon', () => {
    expect(billingBanner('past_due', null)).toEqual({ kind: 'past_due' })
    expect(billingBanner('read_only', null)).toEqual({ kind: 'read_only' })
    expect(billingBanner('suspended', null)).toEqual({ kind: 'suspended' })
    expect(billingBanner('active', iso(NOW - DAY), NOW)).toBeNull()
    expect(billingBanner(undefined, null)).toBeNull()
  })
  it('locks every page but Settings → Billing while suspended', () => {
    expect(billingLocked('suspended', 'dashboard')).toBe(true)
    expect(billingLocked('suspended', 'settings', 'team')).toBe(true)
    expect(billingLocked('suspended', 'settings', 'billing')).toBe(false)
    expect(billingLocked('read_only', 'dashboard')).toBe(false)
    expect(billingLocked('active', 'dashboard')).toBe(false)
  })
})

describe('meters', () => {
  it('fills by the allowance; unlimited stays empty; over shows full', () => {
    expect(meterPct({ used: 250, included: 500 })).toBe(50)
    expect(meterPct({ used: 900, included: 500 })).toBe(100)
    expect(meterPct({ used: 4, included: null })).toBe(0)
    expect(meterPct({ used: 0, included: 0 })).toBe(0)
    expect(meterPct({ used: 1, included: 0 })).toBe(100)
  })
  it('turns amber from 80 % and red at the limit', () => {
    expect(meterTone({ metric: 'sms', used: 100, included: 500, hardLimit: 500 })).toBe('accent')
    expect(meterTone({ metric: 'sms', used: 400, included: 500, hardLimit: 500 })).toBe('amber')
    expect(meterTone({ metric: 'sms', used: 500, included: 500, hardLimit: 500 })).toBe('red')
    expect(meterTone({ metric: 'aiMinutes', used: 0, included: 0, hardLimit: 0 })).toBe('accent')
    // Team's extra staff are billed, not refused: over the allowance is red but still allowed.
    expect(meterTone({ metric: 'staff', used: 5, included: 3, hardLimit: null })).toBe('red')
    expect(meterTone({ metric: 'staff', used: 5, included: null, hardLimit: null })).toBe('accent')
  })
})

describe('plans', () => {
  const solo = { code: 'solo', priceMonthly: '39.00', priceYearly: '390.00' }
  const team = { code: 'team', priceMonthly: '79.00', priceYearly: '790.00' }
  it('prices by interval', () => {
    expect(planPrice(team, 'month')).toBe(79)
    expect(planPrice(team, 'year')).toBe(790)
  })
  it('tells a subscription, an upgrade (now), a downgrade (period end), the same plan, and yearly → monthly (locked)', () => {
    expect(changeKind(null, solo, 'month')).toBe('subscribe')
    expect(changeKind({ ...solo, interval: 'month' }, team, 'month')).toBe('upgrade')
    expect(changeKind({ ...team, interval: 'month' }, solo, 'month')).toBe('downgrade')
    expect(changeKind({ ...team, interval: 'month' }, team, 'month')).toBe('same')
    expect(changeKind({ ...team, interval: 'month' }, team, 'year')).toBe('upgrade')
    expect(changeKind({ ...team, interval: 'year' }, team, 'month')).toBe('locked')
  })
  it('formats money in the plan currency', () => {
    expect(money('79.00', 'CAD', 'en-CA')).toBe('$79.00')
    expect(money(1990, 'CAD', 'en-US')).toBe('CA$1,990.00')
  })
})
