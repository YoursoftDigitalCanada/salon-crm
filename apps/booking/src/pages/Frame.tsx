import { type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { LOCALE_NAMES, setLocale, type Locale } from '../i18n'

/** The page around every screen: content in a narrow column, the language picker at the foot. */
export function Frame({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation()
  return (
    <div className="bk-page">
      <main className="bk-main">{children}</main>
      <footer className="bk-foot">
        <label className="bk-lang">
          <span className="sr-only">{t('common.language')}</span>
          <select value={i18n.language} onChange={(e) => setLocale(e.target.value)} aria-label={t('common.language')}>
            {(Object.keys(LOCALE_NAMES) as Locale[]).map((l) => (
              <option key={l} value={l}>
                {LOCALE_NAMES[l]}
              </option>
            ))}
          </select>
        </label>
      </footer>
    </div>
  )
}
