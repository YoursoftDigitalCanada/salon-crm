import { describe, expect, it, vi } from 'vitest'
import { addDays, amount, avgOf, bucketOf, change, changedTargets, clampIndex, daysIn, fallbackName, grainFor, groupDays, percent, PRESET_DAYS, rangeFor, reportOn, reportPath, revenueLine, salonLine, targetOk, todayIn } from './report'
import { pluginSections, RESERVED_IDS, visibleSections, type AnalyticsSection } from './sections'

describe('dates', () => {
  it("today is the salon's date, not the device's", () => {
    const at = new Date('2026-03-08T03:30:00Z') // still the 7th in Toronto, already the 8th in Kolkata
    expect(todayIn('America/Toronto', at)).toBe('2026-03-07')
    expect(todayIn('Asia/Kolkata', at)).toBe('2026-03-08')
  })
  it('adds days across months, years and DST changes (calendar days, no clock)', () => {
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08')
    expect(addDays('2026-11-01', -1)).toBe('2026-10-31')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })
  it('a preset covers its days, today included, and 12 months stays inside the 366-day limit', () => {
    expect(rangeFor('7d', '2026-12-08')).toEqual({ from: '2026-12-02', to: '2026-12-08' })
    expect(rangeFor('30d', '2026-03-10')).toEqual({ from: '2026-02-09', to: '2026-03-10' })
    for (const p of ['7d', '30d', '90d', '12m'] as const) expect(daysIn(rangeFor(p, '2026-12-08'))).toBe(PRESET_DAYS[p])
    expect(daysIn(rangeFor('12m', '2028-12-31'))).toBeLessThanOrEqual(366)
  })
})

describe('report URLs', () => {
  it('puts the range and set filters in the query, and the format for a file', () => {
    expect(reportPath('revenue', { from: '2026-12-01', to: '2026-12-08' })).toBe('/reports/revenue?from=2026-12-01&to=2026-12-08')
    expect(reportPath('no-shows', { from: '2026-12-01', to: '2026-12-08', branchId: 'b1', staffId: null }, 'xlsx')).toBe('/reports/no-shows?from=2026-12-01&to=2026-12-08&branchId=b1&format=xlsx')
    expect(fallbackName('z-report', { from: '2026-12-01', to: '2026-12-08' }, 'csv')).toBe('z-report-2026-12-01-2026-12-08.csv')
  })
  it('a report is only asked for when its module is on (the API would answer 403)', () => {
    const only = (m: string[]) => (x: string) => m.includes(x)
    expect(reportOn('revenue', only(['bookings']))).toBe(false)
    expect(reportOn('staff', only(['bookings']))).toBe(true)
    expect(reportOn('campaigns', only(['crm']))).toBe(false)
    expect(reportOn('csat', only([]))).toBe(true)
  })
})

describe('numbers', () => {
  it('reads decimal strings, and garbage is 0', () => {
    expect(amount('1234.50')).toBe(1234.5)
    expect(amount(null)).toBe(0)
    expect(amount('x')).toBe(0)
  })
  it('turns rates into percentages, leaving "nothing to divide" as null', () => {
    expect(percent(0.71428)).toBe(71.4)
    expect(percent(1)).toBe(100)
    expect(percent(0.25, 0)).toBe(25)
    expect(percent(null)).toBeNull()
  })
  it('works out the change against the period before', () => {
    expect(change('150.00', '100.00')).toBe(50)
    expect(change('50', '100')).toBe(-50)
    expect(change('10', '-20')).toBe(150)
    expect(change('100', '0.00')).toBeNull()
  })
})

describe('chart grouping', () => {
  it('picks days, weeks or months by length', () => {
    expect(grainFor(7)).toBe('day')
    expect(grainFor(31)).toBe('day')
    expect(grainFor(90)).toBe('week')
    expect(grainFor(365)).toBe('month')
  })
  it('weeks start on Monday', () => {
    expect(bucketOf('2026-12-06', 'week')).toBe('2026-11-30') // a Sunday
    expect(bucketOf('2026-12-07', 'week')).toBe('2026-12-07') // a Monday
    expect(bucketOf('2026-12-07', 'month')).toBe('2026-12')
  })
  it('adds up money exactly to the cent; a field that is null on every day stays null', () => {
    const rows = [
      { date: '2026-11-30', net: '0.10', target: null },
      { date: '2026-12-01', net: '0.20', target: null },
      { date: '2026-12-02', net: '10.05', target: null },
    ]
    expect(groupDays(rows, 'month', ['net', 'target'])).toEqual([
      { key: '2026-11', net: 0.1, target: null },
      { key: '2026-12', net: 10.25, target: null },
    ])
    expect(groupDays(rows, 'week', ['net'])).toEqual([{ key: '2026-11-30', net: 10.35 }])
  })
})

describe('sections', () => {
  const C = () => null
  const built: AnalyticsSection[] = [
    { id: 'overview', order: 10, labelKey: 'a', Component: C },
    { id: 'sales', order: 20, labelKey: 'b', module: 'pos', Component: C },
  ]
  it('a plugged-in section joins in its order, if the user may see it and its module is on', () => {
    const calls: AnalyticsSection = { id: 'calls', order: 15, labelKey: 'c', module: 'voice', Component: C }
    const secret: AnalyticsSection = { id: 'x', order: 70, labelKey: 'x', perm: 'settings.manage', Component: C }
    const all = (_: string) => true
    expect(visibleSections(built, [calls, secret], (p) => p === 'reports.all', all).map((s) => s.id)).toEqual(['overview', 'calls', 'sales'])
    expect(visibleSections(built, [calls], all, (m) => m === 'pos').map((s) => s.id)).toEqual(['overview', 'sales'])
  })
  it('a plugged-in section cannot replace a built-in one, and files without a section are ignored', () => {
    const fake: AnalyticsSection = { id: 'sales', order: 1, labelKey: 'z', Component: C }
    expect(visibleSections(built, [fake], () => true, () => true, () => undefined).map((s) => s.labelKey)).toEqual(['a', 'b'])
    expect(pluginSections({ './sections/a.tsx': { default: fake }, './sections/b.ts': {}, './sections/c.ts': { default: { id: 1 } as never } })).toEqual([fake])
  })
})

describe('Phase 15 review', () => {
  const C = () => null
  const built: AnalyticsSection[] = [
    { id: 'overview', order: 10, labelKey: 'a', Component: C },
    { id: 'clients', order: 40, labelKey: 'c', modules: ['crm', 'bookings'], Component: C },
    { id: 'marketing', order: 50, labelKey: 'm', modules: ['notifications', 'crm'], Component: C },
  ]
  it('a plugged-in section cannot take a built-in or reserved id (warned and skipped), nor repeat another plugged-in one', () => {
    const warn = vi.fn()
    const commissions: AnalyticsSection = { id: 'commissions', order: 70, labelKey: 'x', Component: C }
    const overview: AnalyticsSection = { id: 'overview', order: 71, labelKey: 'y', Component: C }
    const calls: AnalyticsSection = { id: 'calls', order: 72, labelKey: 'z', Component: C }
    const calls2: AnalyticsSection = { id: 'calls', order: 73, labelKey: 'z2', Component: C }
    expect(RESERVED_IDS).toContain('commissions')
    expect(visibleSections(built, [commissions, overview, calls, calls2], () => true, () => true, warn).map((s) => s.labelKey)).toEqual(['a', 'c', 'm', 'z'])
    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn.mock.calls[0]![0]).toContain('"commissions"')
  })
  it('the Clients and Marketing tabs are hidden when all their modules are off', () => {
    const ids = (on: string[]) => visibleSections(built, [], () => true, (m) => on.includes(m)).map((s) => s.id)
    expect(ids([])).toEqual(['overview'])
    expect(ids(['bookings'])).toEqual(['overview', 'clients'])
    expect(ids(['notifications'])).toEqual(['overview', 'marketing'])
    expect(ids(['crm'])).toEqual(['overview', 'clients', 'marketing'])
  })
  it("against a target the chart draws the targeted stylists' revenue before tax (the target's scope), the salon's beside it", () => {
    expect(revenueLine(true)).toBe('targetAchieved')
    expect(revenueLine(false)).toBe('revenue')
    expect(salonLine(true)).toBe('revenueBeforeTax')
    expect(salonLine(false)).toBeNull()
    // Asha has a target, Bela doesn't: the salon made 500 + 100 before tax, Asha 300 + 0.
    const byDay = [
      { date: '2026-11-02', revenue: '565.00', revenueBeforeTax: '500.00', targetAchieved: '300.00', sales: 1, target: '100.00' },
      { date: '2026-11-03', revenue: '113.00', revenueBeforeTax: '100.00', targetAchieved: '0.00', sales: 1, target: '100.00' },
    ]
    const series = groupDays(byDay, 'week', ['revenue', 'revenueBeforeTax', 'targetAchieved', 'sales', 'target'])
    expect(series.map((p) => p[revenueLine(true)])).toEqual([300])
    expect(series.map((p) => p.target)).toEqual([200])
    expect(series.map((p) => p[salonLine(true)!])).toEqual([600])
    expect(series.map((p) => p[revenueLine(false)])).toEqual([678])
  })
  it('average sale is revenue ÷ sales for every bucket, as the KPI', () => {
    expect(avgOf({ revenue: 678, sales: 2 })).toBe(339)
    expect(avgOf({ revenue: '100.00', sales: 3 })).toBe(33.33)
    expect(avgOf({ revenue: 50, sales: 0 })).toBe(0)
  })
  it("a hovered way of paying is dropped once the list doesn't have it", () => {
    expect(clampIndex(2, 3)).toBe(2)
    expect(clampIndex(3, 3)).toBeNull()
    expect(clampIndex(0, 0)).toBeNull()
    expect(clampIndex(null, 3)).toBeNull()
  })
  it('targets: up to 9 digits like the API, and only changed boxes are sent', () => {
    expect(['', ' ', '5000', '5000.5', '123456789.99'].every(targetOk)).toBe(true)
    expect(['1234567890', '-1', '1.234', 'abc'].some(targetOk)).toBe(false)
    const rows = [
      { staffId: 'a', monthlyTarget: '3000.00' },
      { staffId: 'b', monthlyTarget: null },
      { staffId: 'c', monthlyTarget: '100.00' },
    ]
    expect(changedTargets(rows, { a: '3000', b: '', c: '' })).toEqual([{ staffId: 'c', monthlyTarget: null }])
    expect(changedTargets(rows, { a: '3000.00', b: ' 50 ', c: '100' })).toEqual([{ staffId: 'b', monthlyTarget: '50' }])
  })
})
