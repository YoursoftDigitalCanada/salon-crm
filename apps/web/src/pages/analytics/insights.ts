// The Analytics page's calls and WhatsApp sections (Phase 15, Dev B): the API's answers (GET /reports/calls,
// GET /reports/whatsapp), the range they ask for, and the plain functions the cards draw with (insights.test.ts).
// Rates are fractions (null when there was nothing to count); salon money is the API's decimal strings; WhatsApp cost
// is Meta's number in the WhatsApp account's currency.

/** Query keys (under ['reports'], as the page's other reports). */
export const CALLS_KEY = ['reports', 'calls'] as const
export const WHATSAPP_KEY = ['reports', 'whatsapp'] as const

export interface CallReport {
  from: string
  to: string
  timezone: string
  currency: string
  setup: { liveAgents: number; activeNumbers: number }
  totals: {
    calls: number
    inbound: number
    outbound: number
    inboundAnswered: number
    inboundAnsweredByAi: number
    inboundAnsweredBySalon: number
    inboundMissed: number
    inboundRinging: number
    answerRate: number | null
    outboundReached: number
    outboundVoicemail: number
    outboundNotReached: number
    outboundRinging: number
    reachRate: number | null
    talkSeconds: number
    avgDurationS: number | null
    aiBookings: number
    aiBookingsCompleted: number
    /** null when the POS module is off. */
    aiBookedRevenue: string | null
  }
  /** answered: inbound calls answered; reached: outbound calls a person picked up. */
  days: Array<{ date: string; inbound: number; outbound: number; answered: number; reached: number; missed: number; aiBookings: number }>
  outcomes: Array<{ outcome: string; count: number }>
  sentiment: Array<{ sentiment: 'positive' | 'neutral' | 'negative'; count: number }>
}

export interface WhatsAppReport {
  from: string
  to: string
  timezone: string
  currency: string
  connected: boolean
  totals: {
    messages: number
    queued: number
    /** Messages Meta took (failed after it took them included); notSent: failed before Meta took them. */
    sent: number
    notSent: number
    delivered: number
    read: number
    failed: number
    deliveryRate: number | null
    readRate: number | null
    botReplies: number
    received: number
  }
  days: Array<{ date: string; sent: number; delivered: number; read: number; failed: number; notSent: number; received: number }>
  events: Array<{ event: string; sent: number; delivered: number; read: number; failed: number; notSent: number }>
  /** byAi: the WhatsApp AI; byFlow: the WhatsApp booking form; other: added by the team with source WhatsApp. revenue: null when the POS module is off. */
  bookings: { total: number; byAi: number; byFlow: number; other: number; completed: number; cancelled: number; revenue: string | null }
  cost: {
    currency: string | null
    syncedAt: string | null
    categories: Array<{ category: string; sent: number; charged: number; free: number; cost: number }>
    totalCost: number
  }
}

/** The ranges the sections offer on their own (when the page doesn't pass one): salon days, today included. */
export type RangeKey = '7d' | '30d' | '90d'
export const RANGE_DAYS: Record<RangeKey, number> = { '7d': 7, '30d': 30, '90d': 90 }

const shift = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/** The `days` salon days that end with `today`. */
export function rangeOf(key: RangeKey, today: string): { from: string; to: string } {
  return { from: shift(today, -(RANGE_DAYS[key] - 1)), to: today }
}

/** GET /reports/<kind>?from&to[&format] */
export function reportPath(kind: 'calls' | 'whatsapp', range: { from: string; to: string }, format?: 'csv' | 'xlsx'): string {
  const q = new URLSearchParams({ from: range.from, to: range.to })
  if (format) q.set('format', format)
  return `/reports/${kind}?${q.toString()}`
}

/** A rate as "62.5%"; nothing to count is a dash, never NaN. */
export function rateText(fraction: number | null | undefined, lang = 'en'): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '—'
  return new Intl.NumberFormat(lang, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(fraction)
}

/** Seconds as "1h 02m", "3m 05s" or "45s". */
export function durationText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`
  if (m) return `${m}m ${String(r).padStart(2, '0')}s`
  return `${r}s`
}

/** Day labels for a chart: day of month, or weekday for a week or less (in the user's language). */
export function dayLabels(dates: string[], lang = 'en'): string[] {
  const f = dates.length <= 7 ? new Intl.DateTimeFormat(lang, { weekday: 'short', timeZone: 'UTC' }) : new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', timeZone: 'UTC' })
  return dates.map((d) => f.format(new Date(`${d}T12:00:00Z`)))
}

/**
 * How many labels to skip between ticks so a long range stays readable (about 8 ticks). The chart always shows the last
 * label too, so the step is picked so the last regular tick isn't right next to it.
 */
export function tickEvery(n: number): number {
  const base = Math.max(1, Math.ceil(n / 8))
  for (let e = base; e <= base * 2; e++) {
    const rest = (n - 1) % e
    if (rest === 0 || rest >= e / 2) return e
  }
  return base
}

/** The non-zero rows of a count list, largest first (ties keep the API's order). */
export function nonZero<T extends { count: number }>(rows: T[]): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .filter((x) => x.r.count > 0)
    .sort((a, b) => b.r.count - a.r.count || a.i - b.i)
    .map((x) => x.r)
}

/** Meta's charges in the WhatsApp account's currency (up to 4 decimals, as Settings → WhatsApp shows them). */
export function metaMoney(n: number, currency: string | null, lang = 'en'): string {
  return currency ? new Intl.NumberFormat(lang, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(n) : String(n)
}

/** Cost per message Meta charged for (null when none was charged). */
export function costPerCharged(cost: WhatsAppReport['cost']): number | null {
  const charged = cost.categories.reduce((s, c) => s + c.charged, 0)
  return charged ? Math.round((cost.totalCost / charged) * 10_000) / 10_000 : null
}

/** A notification event's name as words ("booking_confirmed" → "Booking confirmed"); the API's own names, untranslated. */
export const eventLabel = (event: string) => {
  const s = event.replace(/[_.]+/g, ' ').trim()
  return s ? s[0]!.toUpperCase() + s.slice(1) : event
}
