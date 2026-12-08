// The Analytics page's hooks: a report for the page's range and branch, and its number formats.
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { api } from '../../lib/api'
import { amount, percent, reportPath } from './report'

/** A report from GET /reports/<kind> for the page's range and branch (kept on screen while the next range loads). */
export function useReport(kind, params, enabled = true) {
  return useQuery({
    queryKey: ['reports', kind, params.from, params.to, params.branchId ?? null, params.staffId ?? null],
    queryFn: () => api(reportPath(kind, params)),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  })
}

/** Numbers in the salon's currency and the user's language. */
export function useFmt() {
  const { i18n } = useTranslation()
  const { session } = useAuth()
  const lang = i18n.resolvedLanguage ?? 'en'
  const currency = session?.tenant?.currency ?? 'CAD'
  return useMemo(() => {
    const m = new Intl.NumberFormat(lang, { style: 'currency', currency })
    const mc = new Intl.NumberFormat(lang, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 })
    const int = new Intl.NumberFormat(lang, { maximumFractionDigits: 0 })
    const dec = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 })
    const day = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', timeZone: 'UTC' })
    const month = new Intl.DateTimeFormat(lang, { month: 'short', year: '2-digit', timeZone: 'UTC' })
    const at = (d) => {
      const [y, mo, da] = d.split('-').map(Number)
      return Date.UTC(y, mo - 1, da ?? 1)
    }
    return {
      money: (v) => m.format(amount(v)),
      compact: (v) => mc.format(amount(v)),
      int: (v) => int.format(amount(v)),
      dec: (v) => dec.format(amount(v)),
      /** A 0–1 rate as "12.5 %" in the user's language, or a dash when there was nothing to divide. */
      pct: (rate, digits = 1) => {
        const p = percent(rate, digits)
        return p === null ? '—' : `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits }).format(p)}%`
      },
      day: (d) => day.format(at(d)),
      month: (m) => month.format(at(m)),
    }
  }, [lang, currency])
}
