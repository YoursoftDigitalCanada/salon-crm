import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../app/auth'
import { type Section, SECTIONS } from './data'

/** Dates and times in the salon's time zone, as the client timeline shows them. */
export function useWhen() {
  const { i18n } = useTranslation()
  const { session } = useAuth()
  return useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short', timeZone: session?.tenant?.timezone }), [i18n.resolvedLanguage, session?.tenant?.timezone])
}

/** Which sections of AI & Calls this member may open: calls with calls.listen, the set-up ones with settings.manage. */
export function useSections(): Section[] {
  const { can } = useAuth()
  return SECTIONS.filter((s) => (s === 'calls' ? can('calls.listen') : can('settings.manage')))
}
