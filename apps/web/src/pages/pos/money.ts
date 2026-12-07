import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../app/auth'

/** Money in the salon's currency and the user's language. */
export function useMoney() {
  const { i18n } = useTranslation()
  const { session } = useAuth()
  return useMemo(() => {
    const f = new Intl.NumberFormat(i18n.resolvedLanguage ?? 'en', { style: 'currency', currency: session?.tenant?.currency ?? 'CAD' })
    return (v: string | number) => f.format(Number(v))
  }, [i18n.resolvedLanguage, session?.tenant?.currency])
}
