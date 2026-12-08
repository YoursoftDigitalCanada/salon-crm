/**
 * Phase 16 (Dev B): the super-admin panel's types and small helpers (the API: apps/api/src/modules/admin). Pure
 * functions only, so they are tested on their own (data.test.ts).
 */
import { PLAN_CURRENCIES } from '@salon/shared'

export const ADMIN_TABS = [
  { id: 'tenants', icon: 'building' },
  { id: 'plans', icon: 'layers' },
  { id: 'metrics', icon: 'chart' },
  { id: 'announcements', icon: 'bell' },
  { id: 'flags', icon: 'flag' },
  { id: 'audit', icon: 'shield' },
] as const
export type AdminTab = (typeof ADMIN_TABS)[number]['id']

export const TENANT_STATUS_TONE: Record<string, string> = {
  trial: 'blue',
  active: 'green',
  past_due: 'amber',
  read_only: 'amber',
  suspended: 'red',
  cancelled: 'muted',
}

export interface Page<T> {
  data: T[]
  next: string | null
}

export interface AdminTenant {
  id: string
  name: string
  slug: string
  status: string
  plan: { code: string; name: string } | null
  trialEndsAt: string | null
  createdAt: string
  country: string
  currency: string
  owner: { id: string; name: string; email: string; phone: string | null } | null
  members: number
}

export interface MoneyByCurrency {
  currency: string | null
  amount: number
}

export interface TenantUsage {
  month: string
  voice: { calls: number; seconds: number; minutes: number }
  whatsapp: { chargedMessages: number; freeMessages: number; charges: MoneyByCurrency[] }
  /** Billing's own count for the month (usage_counters, updated hourly); null when it hasn't counted this salon. */
  billed: { aiMinutes: number; sms: number; whatsapp: number; countedAt: string } | null
}

export interface ImpersonationRow {
  id: string
  tenantId: string
  tenantName: string | null
  admin: { id: string; name: string; email: string }
  target: { id: string; name: string; email: string }
  reason: string
  startedAt: string
  expiresAt: string
  endedAt: string | null
  endReason: string | null
  state: 'live' | 'ended' | 'expired'
}

export interface AuditRow {
  id: string
  action: string
  entity: string
  entityId: string | null
  tenant?: { id: string; name: string } | null
  user: { id: string; name: string; email?: string } | null
  impersonator: { id: string; name: string } | null
  /** Who it shows as ("Platform support (as <member>)" when an admin acted as the member). */
  actor?: string | null
  diff: unknown
  ip?: string | null
  at: string
}

export interface FlagState {
  key: string
  label: string
  description: string
  enabled: boolean
}

export interface AdminTenantDetail extends Omit<AdminTenant, 'members'> {
  timezone: string
  locale: string
  businessType: string
  modules: string[]
  flags: FlagState[]
  subscription: {
    provider: string
    status: string
    interval: string
    quantity: number
    currentPeriodStart: string | null
    currentPeriodEnd: string | null
    cancelAtPeriodEnd: boolean
    startedAt: string
  } | null
  usage: TenantUsage
  members: {
    membershipId: string
    role: string
    status: string
    joinedAt: string
    user: { id: string; name: string; email: string; phone: string | null; lastLoginAt: string | null; isPlatformAdmin: boolean; deleted: boolean }
  }[]
  impersonations: ImpersonationRow[]
  recentAudit: AuditRow[]
}

export interface AdminPlan {
  id: string
  code: string
  name: string
  priceMonthly: number
  priceYearly: number
  currency: string
  limits: Record<string, unknown>
  features: Record<string, unknown>
  isPublic: boolean
  salons: number
  paying: number
  /** From billing (BillingService.adminPlans): sort, whether the yearly price was set by hand, subscribers, history. */
  sort?: number
  yearlyPriceSet?: boolean
  subscriptions?: { total: number; onCurrentPrice: number; grandfathered: number }
  addOns?: { metric: string; kind: 'extra' | 'pack'; packSize: number | null; monthlyPrice: string | null; recurring: true }[]
  history?: { interval: string; amount: string; currency: string; until: string }[]
}

/** The plan limits the form edits (billing's planLimitsSchema keys); empty = unlimited. */
export const PLAN_LIMIT_KEYS = ['staff', 'branches', 'aiMinutes', 'sms', 'whatsapp', 'phoneNumbers'] as const

export interface PlanDraft {
  code: string
  name: string
  currency: string
  monthly: string
  /** Empty: automatic (billing's 10 × monthly). */
  yearly: string
  limits: Record<string, string>
  active: boolean
}

export function planDraft(p: AdminPlan | null): PlanDraft {
  if (!p) return { code: '', name: '', currency: PLAN_CURRENCIES[0], monthly: '', yearly: '', limits: {}, active: true }
  const limits: Record<string, string> = {}
  for (const k of PLAN_LIMIT_KEYS) {
    const v = p.limits?.[k]
    limits[k] = typeof v === 'number' ? String(v) : ''
  }
  return { code: p.code, name: p.name, currency: p.currency, monthly: String(p.priceMonthly), yearly: p.yearlyPriceSet ? String(p.priceYearly) : '', limits, active: p.isPublic }
}

const num = (v: string) => (v.trim() === '' ? null : Number(v))

/** PATCH /admin/plans/:id: only what changed (billing writes a new provider price only for a changed price). */
export function planPatch(p: AdminPlan, d: PlanDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (d.name.trim() !== p.name) out.name = d.name.trim()
  const monthly = num(d.monthly)
  if (monthly !== p.priceMonthly) out.monthlyPrice = monthly
  const yearly = num(d.yearly)
  if (yearly === null ? !!p.yearlyPriceSet : !p.yearlyPriceSet || yearly !== p.priceYearly) out.yearlyPrice = yearly
  const limits: Record<string, number | null> = {}
  for (const k of PLAN_LIMIT_KEYS) {
    const now = num(d.limits[k] ?? '')
    const was = typeof p.limits?.[k] === 'number' ? (p.limits[k] as number) : null
    if (now !== was) limits[k] = now
  }
  if (Object.keys(limits).length) out.limits = limits
  if (d.active !== p.isPublic) out.active = d.active
  return out
}

/** POST /admin/plans: a new plan (its code, currency and add-on prices are set here once). */
export function planCreateBody(d: PlanDraft): Record<string, unknown> {
  const limits: Record<string, number | null> = {}
  for (const k of PLAN_LIMIT_KEYS) limits[k] = num(d.limits[k] ?? '')
  return { code: d.code.trim(), name: d.name.trim(), currency: d.currency.trim().toUpperCase(), monthlyPrice: num(d.monthly), yearlyPrice: num(d.yearly), limits, active: d.active }
}

export interface AdminMetrics {
  month: string
  /** The current month: its numbers are so far. */
  soFar?: boolean
  from: string
  to: string
  salonsByStatus: Record<string, number>
  signups: number
  mrr: { currency: string; amount: number; subscriptions: number }[]
  churn: { payingAtStart: number; cancelled: number; rate: number | null }
  trials: { ended: number; converted: number; rate: number | null }
  newPaying: number
}

export interface AdminUsage {
  month: string
  soFar?: boolean
  next?: string | null
  data: (TenantUsage & { tenant: { id: string; name: string; slug: string; currency: string } })[]
  totals: { voice: TenantUsage['voice']; whatsapp: TenantUsage['whatsapp']; billed: { aiMinutes: number; sms: number; whatsapp: number } }
}

export interface AdminAnnouncement {
  id: string
  title: string
  body: string
  startsAt: string
  endsAt: string | null
  state?: 'scheduled' | 'live' | 'ended'
  dismissals?: number
}

export interface FlagOverview {
  key: string
  label: string
  description: string
  tenants: { id: string; name: string; slug: string }[]
}

/** Build "?a=1&b=2" from the set values only (empty strings and undefined are left out). */
export function queryString(params: Record<string, string | number | undefined | null>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  const s = q.toString()
  return s ? `?${s}` : ''
}

export const tenantsPath = (f: { q?: string; status?: string }, cursor?: string) => `/admin/tenants${queryString({ q: f.q?.trim(), status: f.status, cursor })}`

export interface AuditFilters {
  tenantId?: string
  userId?: string
  action?: string
  from?: string
  to?: string
}

/** The audit search. `from`/`to` are calendar days (yyyy-mm-dd) in the admin's own time zone; `to` includes its day. */
export function auditPath(f: AuditFilters, cursor?: string): string {
  const day = (d: string | undefined, end: boolean) => {
    if (!d) return undefined
    const at = new Date(`${d}T00:00:00`)
    if (Number.isNaN(at.getTime())) return undefined
    if (end) at.setDate(at.getDate() + 1)
    return at.toISOString()
  }
  return `/admin/audit${queryString({ tenantId: f.tenantId?.trim(), userId: f.userId?.trim(), action: f.action?.trim(), from: day(f.from, false), to: day(f.to, true), cursor })}`
}

/** Money in its own currency, never converted. A missing or odd currency code shows the number and the code. */
export function money(amount: number, currency: string | null, lang = 'en'): string {
  if (!currency) return amount.toLocaleString(lang, { maximumFractionDigits: 4 })
  try {
    return new Intl.NumberFormat(lang, { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount)
  } catch {
    return `${amount.toLocaleString(lang, { maximumFractionDigits: 2 })} ${currency}`
  }
}

/** A rate (0..1) as a percentage with one decimal; no rate (nothing to divide by) is a dash, not 0 %. */
export function percent(rate: number | null, lang = 'en'): string {
  if (rate === null || !Number.isFinite(rate)) return '—'
  return new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 1 }).format(rate)
}

/** Whole minutes left until `iso` (rounded up, never below 0). */
export function minutesLeft(iso: string, now = Date.now()): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000))
}

/** Where an announcement stands at `now` (the API's own rule: live from its start until, not including, its end). */
export function announcementState(a: { startsAt: string; endsAt: string | null }, now = Date.now()): 'scheduled' | 'live' | 'ended' {
  if (Date.parse(a.startsAt) > now) return 'scheduled'
  if (a.endsAt && Date.parse(a.endsAt) <= now) return 'ended'
  return 'live'
}

const pad = (n: number) => String(n).padStart(2, '0')

/** An ISO instant as a <input type="datetime-local"> value, in the browser's time zone. */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A <input type="datetime-local"> value (browser time zone) as an ISO instant; empty → null. */
export function fromLocalInput(v: string): string | null {
  if (!v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** "2026-12" for a date (UTC, as the API's months are), and the month before / after one. */
export function monthOf(d = new Date()): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`
}
export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return monthOf(new Date(Date.UTC(y, m - 1 + by, 1)))
}

/** The members an admin may act as: active, not removed, never another platform admin. Owners first. */
export function impersonable(members: AdminTenantDetail['members']): AdminTenantDetail['members'] {
  return members.filter((m) => m.status === 'active' && !m.user.deleted && !m.user.isPlatformAdmin)
}

/** One line for an audit row's change: "before → after" keys, or the JSON (always shown as text, never as HTML). */
export function diffText(diff: unknown): string {
  if (diff === null || diff === undefined) return ''
  if (typeof diff === 'object' && diff && 'before' in diff && 'after' in diff) {
    const d = diff as { before: unknown; after: unknown }
    return `${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`
  }
  return JSON.stringify(diff)
}
