/**
 * SaaS billing on the dashboard (Phase 16, Dev A): what the salon's billing state shows (the banner over every page,
 * the lock while suspended) and the numbers on Settings → Billing. Pure, so it is tested without a browser.
 */

export type BillingBanner =
  | { kind: 'trial'; days: number; urgent: boolean }
  | { kind: 'trial_over' }
  | { kind: 'past_due' }
  | { kind: 'read_only' }
  | { kind: 'suspended' }

const DAY = 86_400_000

/** Whole days left until `end`, rounded up (0 once it has passed). The API counts the same way (trialDaysLeft). */
export function daysLeft(end: string | null | undefined, now = Date.now()): number {
  if (!end) return 0
  return Math.max(0, Math.ceil((Date.parse(end) - now) / DAY))
}

/** The banner for a salon's status: trial days left (urgent in the last 3), past due, read-only, suspended; else none. */
export function billingBanner(status: string | null | undefined, trialEndsAt: string | null | undefined, now = Date.now()): BillingBanner | null {
  switch (status) {
    case 'trial': {
      if (!trialEndsAt) return null
      const days = daysLeft(trialEndsAt, now)
      return days > 0 ? { kind: 'trial', days, urgent: days <= 3 } : { kind: 'trial_over' }
    }
    case 'past_due':
      return { kind: 'past_due' }
    case 'read_only':
      return { kind: 'read_only' }
    case 'suspended':
    case 'cancelled':
      return { kind: 'suspended' }
    default:
      return null
  }
}

/** Suspended: every page but Settings → Billing is locked (the API answers 402 for them anyway). */
export function billingLocked(status: string | null | undefined, view: string, param?: string | null): boolean {
  if (status !== 'suspended' && status !== 'cancelled') return false
  return !(view === 'settings' && param === 'billing')
}

export interface Meter {
  metric: string
  used: number
  included: number | null
  hardLimit: number | null
}

/** How full a meter is, 0–100 (unlimited: 0). Over the allowance shows full. */
export function meterPct(m: Pick<Meter, 'used' | 'included'>): number {
  if (m.included === null) return 0
  if (m.included <= 0) return m.used > 0 ? 100 : 0
  return Math.min(100, Math.round((m.used / m.included) * 100))
}

/** The meter's colour: red when the limit is reached (or passed), amber from 80 %. */
export function meterTone(m: Meter): 'red' | 'amber' | 'accent' {
  const limit = m.hardLimit ?? m.included
  if (limit !== null && m.used >= limit && (limit > 0 || m.used > 0)) return 'red'
  return meterPct(m) >= 80 ? 'amber' : 'accent'
}

export interface PlanLike {
  code: string
  priceMonthly: string
  priceYearly: string
}

/** A plan's price for an interval, per month when yearly is shown per month. */
export function planPrice(p: PlanLike, interval: 'month' | 'year'): number {
  return Number(interval === 'year' ? p.priceYearly : p.priceMonthly)
}

/** What choosing `to` from `from` does: start paying, upgrade now, downgrade at the period's end, or nothing. */
export function changeKind(from: (PlanLike & { interval: 'month' | 'year' }) | null, to: PlanLike, interval: 'month' | 'year'): 'subscribe' | 'same' | 'upgrade' | 'downgrade' | 'locked' {
  if (!from) return 'subscribe'
  if (from.code === to.code && from.interval === interval) return 'same'
  if (from.interval === 'year' && interval === 'month') return 'locked'
  if (interval !== from.interval) return 'upgrade'
  return Number(to.priceMonthly) > Number(from.priceMonthly) ? 'upgrade' : 'downgrade'
}

/** Money in the salon's locale (the plans' own currency). */
export function money(amount: number | string, currency: string, locale?: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(Number(amount))
}
