import { describe, expect, it } from 'vitest'
import { type AdminPlan, announcementState, auditPath, diffText, fromLocalInput, impersonable, minutesLeft, money, monthOf, percent, planCreateBody, planDraft, planPatch, queryString, shiftMonth, tenantsPath, toLocalInput } from './data'

describe('admin helpers', () => {
  it('query strings carry only the set values', () => {
    expect(queryString({ a: '1', b: '', c: undefined, d: null, e: 0 })).toBe('?a=1&e=0')
    expect(queryString({})).toBe('')
    expect(tenantsPath({ q: '  glow ', status: '' })).toBe('/admin/tenants?q=glow')
    expect(tenantsPath({ status: 'suspended' }, 'abc')).toBe('/admin/tenants?status=suspended&cursor=abc')
  })

  it('audit search: days become instants, the end day is included', () => {
    const p = new URL(`http://x${auditPath({ action: 'admin.', from: '2026-03-01', to: '2026-03-01', tenantId: ' t ' })}`)
    expect(p.pathname).toBe('/admin/audit')
    expect(p.searchParams.get('action')).toBe('admin.')
    expect(p.searchParams.get('tenantId')).toBe('t')
    const from = Date.parse(p.searchParams.get('from')!)
    const to = Date.parse(p.searchParams.get('to')!)
    expect(to - from).toBeGreaterThanOrEqual(23 * 3600_000) // one whole local day (23–25 h across a clock change)
    expect(auditPath({ from: 'nonsense' })).toBe('/admin/audit')
  })

  it('money stays in its own currency; an odd code still shows', () => {
    expect(money(178, 'CAD', 'en')).toBe('CA$178.00')
    expect(money(3.75, 'USD', 'en')).toBe('$3.75')
    expect(money(10, 'NOT-A-CODE', 'en')).toBe('10 NOT-A-CODE')
    expect(money(1.2345, null, 'en')).toBe('1.2345')
  })

  it('rates: a percentage, and a dash when there was nothing to divide by', () => {
    expect(percent(0.3333, 'en')).toBe('33.3%')
    expect(percent(0, 'en')).toBe('0%')
    expect(percent(null, 'en')).toBe('—')
  })

  it('minutes left round up and never go below zero', () => {
    const now = Date.parse('2026-12-08T10:00:00Z')
    expect(minutesLeft('2026-12-08T10:14:01Z', now)).toBe(15)
    expect(minutesLeft('2026-12-08T10:00:30Z', now)).toBe(1)
    expect(minutesLeft('2026-12-08T09:00:00Z', now)).toBe(0)
  })

  it('announcement state follows the API rule (live until, not including, the end)', () => {
    const now = Date.parse('2026-12-08T10:00:00Z')
    expect(announcementState({ startsAt: '2026-12-08T11:00:00Z', endsAt: null }, now)).toBe('scheduled')
    expect(announcementState({ startsAt: '2026-12-08T09:00:00Z', endsAt: null }, now)).toBe('live')
    expect(announcementState({ startsAt: '2026-12-08T09:00:00Z', endsAt: '2026-12-08T10:00:00Z' }, now)).toBe('ended')
  })

  it('datetime-local values round-trip in the browser time zone', () => {
    const iso = '2026-12-08T10:30:00.000Z'
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso)
    expect(toLocalInput(null)).toBe('')
    expect(fromLocalInput('')).toBeNull()
  })

  it('months: UTC, and stepping across a year', () => {
    expect(monthOf(new Date('2026-01-31T23:59:00Z'))).toBe('2026-01')
    expect(shiftMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftMonth('2026-12', 1)).toBe('2027-01')
  })

  it('never offers another platform admin, a removed or a disabled member to act as', () => {
    const m = (id: string, over: { status?: string; deleted?: boolean; isPlatformAdmin?: boolean } = {}) => ({
      membershipId: id,
      role: 'staff',
      status: over.status ?? 'active',
      joinedAt: '',
      user: { id, name: id, email: `${id}@x.test`, phone: null, lastLoginAt: null, isPlatformAdmin: over.isPlatformAdmin ?? false, deleted: over.deleted ?? false },
    })
    expect(impersonable([m('a'), m('b', { isPlatformAdmin: true }), m('c', { deleted: true }), m('d', { status: 'disabled' })]).map((x) => x.user.id)).toEqual(['a'])
  })

  it('audit changes are shown as text (HTML stays text)', () => {
    expect(diffText({ before: { a: 1 }, after: { a: 2 } })).toBe('{"a":1} → {"a":2}')
    expect(diffText({ route: '<b>x</b>' })).toBe('{"route":"<b>x</b>"}')
    expect(diffText(null)).toBe('')
  })
})

describe('plan form (PATCH sends only what changed; empty = unlimited / automatic)', () => {
  const plan: AdminPlan = {
    id: 'p1',
    code: 'solo',
    name: 'Solo',
    priceMonthly: 29,
    priceYearly: 290,
    currency: 'CAD',
    limits: { staff: 1, branches: 1, sms: null },
    features: {},
    isPublic: true,
    salons: 3,
    paying: 2,
    yearlyPriceSet: false,
  }

  it('an untouched form changes nothing', () => {
    expect(planPatch(plan, planDraft(plan))).toEqual({})
  })

  it('a new price, a limit made unlimited, taken off sale', () => {
    const d = planDraft(plan)
    expect(d).toMatchObject({ monthly: '29', yearly: '', limits: { staff: '1', branches: '1', sms: '' }, active: true })
    const changed = { ...d, monthly: '35', limits: { ...d.limits, staff: '', aiMinutes: '100' }, active: false }
    expect(planPatch(plan, changed)).toEqual({ monthlyPrice: 35, limits: { staff: null, aiMinutes: 100 }, active: false })
  })

  it('yearly: set by hand, or back to automatic (null)', () => {
    expect(planPatch(plan, { ...planDraft(plan), yearly: '300' })).toEqual({ yearlyPrice: 300 })
    const byHand = { ...plan, yearlyPriceSet: true, priceYearly: 300 }
    expect(planDraft(byHand).yearly).toBe('300')
    expect(planPatch(byHand, { ...planDraft(byHand), yearly: '' })).toEqual({ yearlyPrice: null })
  })

  it('a new plan: code, currency and every limit (empty = unlimited)', () => {
    // A new plan starts in the first currency billing accepts (PLAN_CURRENCIES[0]).
    expect(planDraft(null).currency).toBe('CAD')
    const body = planCreateBody({ ...planDraft(null), code: ' pro ', name: 'Pro', currency: 'cad', monthly: '49', limits: { staff: '5' } })
    expect(body).toEqual({ code: 'pro', name: 'Pro', currency: 'CAD', monthlyPrice: 49, yearlyPrice: null, limits: { staff: 5, branches: null, aiMinutes: null, sms: null, whatsapp: null, phoneNumbers: null }, active: true })
  })
})
