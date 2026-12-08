// The Analytics page's plain helpers (no React): the date range a preset covers in the salon's zone, the report
// URLs (GET /reports/<kind>?from&to&branchId&format), percentages and changes, and a long range's days grouped into
// weeks or months for the charts. The API answers money as decimal strings and rates as 0–1 fractions (or null).

export type Preset = '7d' | '30d' | '90d' | '12m'
export const PRESETS: Preset[] = ['7d', '30d', '90d', '12m']
/** Days each preset covers, today included (12 months: 365 days, inside the API's 366-day limit). */
export const PRESET_DAYS: Record<Preset, number> = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 }

export type ReportKind = 'revenue' | 'services' | 'products' | 'staff' | 'clients' | 'retention' | 'no-shows' | 'leads' | 'campaigns' | 'csat' | 'z-report'
export type ExportFormat = 'csv' | 'xlsx'

export interface Range {
  from: string
  to: string
}
export interface ReportParams extends Range {
  branchId?: string | null
  staffId?: string | null
}

/** Today's date ("YYYY-MM-DD") in a time zone (the salon's), whatever the device's zone. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** A local date `n` days on (calendar arithmetic: no zone, no DST). */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** The days a preset covers, ending today. */
export function rangeFor(preset: Preset, today: string): Range {
  return { from: addDays(today, -(PRESET_DAYS[preset] - 1)), to: today }
}

/** GET /reports/<kind> with the range and filters (empty ones left out), and the file format for an export. */
export function reportPath(kind: ReportKind, p: ReportParams, format?: ExportFormat): string {
  const q = new URLSearchParams()
  q.set('from', p.from)
  q.set('to', p.to)
  if (p.branchId) q.set('branchId', p.branchId)
  if (p.staffId) q.set('staffId', p.staffId)
  if (format) q.set('format', format)
  return `/reports/${kind}?${q.toString()}`
}

/** The name a download falls back to when the API sends none (it normally does: `<kind>-<from>-<to>.<ext>`). */
export const fallbackName = (kind: ReportKind, r: Range, format: ExportFormat) => `${kind}-${r.from}-${r.to}.${format}`

/** A decimal string (or number) as a number; null and garbage are 0. */
export function amount(v: string | number | null | undefined): number {
  const n = typeof v === 'number' ? v : Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** A 0–1 rate as a percentage rounded to `digits` (null stays null: nothing to divide). */
export function percent(rate: number | null | undefined, digits = 1): number | null {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return null
  const f = 10 ** digits
  return Math.round(rate * 100 * f) / f
}

/** The change from `before` to `now`, in percent (one decimal); null when there was nothing before. */
export function change(now: string | number | null | undefined, before: string | number | null | undefined): number | null {
  const a = amount(now)
  const b = amount(before)
  if (!b) return null
  return Math.round(((a - b) / Math.abs(b)) * 1000) / 10
}

export interface Point {
  date: string
  [k: string]: unknown
}
export type Grain = 'day' | 'week' | 'month'

/** How a range is drawn: by day up to a month, by week up to ~3 months, by month beyond. */
export const grainFor = (days: number): Grain => (days <= 31 ? 'day' : days <= 92 ? 'week' : 'month')

/** The key a day falls under for a grain: the day, the Monday of its week, or its month ("YYYY-MM"). */
export function bucketOf(date: string, grain: Grain): string {
  if (grain === 'month') return date.slice(0, 7)
  if (grain === 'day') return date
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay() // 0 Sunday
  return addDays(date, -((dow + 6) % 7))
}

export interface Bucket {
  key: string
  [field: string]: number | null | string
}

/** Days summed into buckets (in order); each field picked by `fields` is added up as a number (null stays null if all are). */
export function groupDays<T extends Point>(rows: T[], grain: Grain, fields: (keyof T & string)[]): Bucket[] {
  const out = new Map<string, Record<string, number | null>>()
  for (const r of rows) {
    const k = bucketOf(r.date, grain)
    const acc = out.get(k) ?? Object.fromEntries(fields.map((f) => [f, null]))
    for (const f of fields) {
      const v = r[f]
      if (v === null || v === undefined) continue
      acc[f] = Math.round(((acc[f] ?? 0) + amount(v as string | number)) * 100) / 100
    }
    out.set(k, acc)
  }
  return [...out].map(([key, v]) => ({ key, ...v }) as Bucket)
}

/** The kinds of report a section reads, and the module each needs (as the API gates them). */
export const REPORT_MODULE: Record<ReportKind, string | null> = {
  revenue: 'pos',
  services: 'pos',
  products: 'pos',
  'z-report': 'pos',
  staff: 'bookings',
  retention: 'bookings',
  'no-shows': 'bookings',
  clients: 'crm',
  leads: 'crm',
  campaigns: 'notifications',
  csat: null,
}

/** Whether a report can be read with the salon's modules (a switched-off module's report would answer 403). */
export const reportOn = (kind: ReportKind, hasModule: (m: string) => boolean) => {
  const m = REPORT_MODULE[kind]
  return m === null || hasModule(m)
}

/** How many days a range covers, both ends included. */
export function daysIn(r: Range): number {
  const at = (d: string) => {
    const [y, m, day] = d.split('-').map(Number) as [number, number, number]
    return Date.UTC(y, m - 1, day)
  }
  return Math.round((at(r.to) - at(r.from)) / 86_400_000) + 1
}

/**
 * The Overview chart's main line. Against a target it is the before-tax revenue of the stylists who have one
 * (byDay.targetAchieved), the same scope as the target line and the "Target hit" figure; the whole salon's revenue
 * before tax is drawn beside it (salonLine). Without a target: revenue.
 */
export const revenueLine = (targetShown: boolean): 'targetAchieved' | 'revenue' => (targetShown ? 'targetAchieved' : 'revenue')
/** The whole salon's before-tax revenue, its own series next to the targeted stylists' line (null: not drawn). */
export const salonLine = (targetShown: boolean): 'revenueBeforeTax' | null => (targetShown ? 'revenueBeforeTax' : null)

/** Average sale of a bucket, as the KPI works it out: revenue ÷ sales (0 with no sale). */
export const avgOf = (b: { revenue?: number | string | null; sales?: number | string | null }): number => {
  const n = amount(b.sales)
  return n ? Math.round((amount(b.revenue) / n) * 100) / 100 : 0
}

/** A hovered item's index, or null once the list no longer has it (the data changed under the pointer). */
export const clampIndex = (i: number | null, length: number): number | null => (i !== null && i >= 0 && i < length ? i : null)

/** A monthly target as typed: empty (no target) or up to 9 digits with up to 2 decimals (as the API accepts). */
export const targetOk = (v: unknown): boolean => {
  const s = String(v ?? '').trim()
  return s === '' || /^\d{1,9}(\.\d{1,2})?$/.test(s)
}

/** The targets to send: only the stylists whose box changed (an emptied box clears the target). */
export function changedTargets(rows: { staffId: string; monthlyTarget: string | null }[], values: Record<string, unknown>): { staffId: string; monthlyTarget: string | null }[] {
  const norm = (v: unknown) => {
    const s = String(v ?? '').trim()
    return s === '' ? null : Number(s).toFixed(2)
  }
  return rows
    .filter((r) => r.staffId in values && norm(values[r.staffId]) !== norm(r.monthlyTarget))
    .map((r) => ({ staffId: r.staffId, monthlyTarget: String(values[r.staffId] ?? '').trim() || null }))
}

/** Nothing to show on the revenue card: no sale, no refund and no money taken (a gift card sold alone is money taken). */
export const revenueEmpty = (d: { totals: { sales: number; refunds: string; taken?: { payments: string } | null; credit?: { sold: string } } }): boolean =>
  !d.totals.sales && amount(d.totals.refunds) === 0 && amount(d.totals.taken?.payments) === 0 && amount(d.totals.credit?.sold) === 0
