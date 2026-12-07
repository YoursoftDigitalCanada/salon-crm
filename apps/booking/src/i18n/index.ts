import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from './locales/en.json'
import es from './locales/es.json'
import fr from './locales/fr.json'
import hi from './locales/hi.json'
import it from './locales/it.json'
import pt from './locales/pt.json'

/** The dashboard's languages (`LOCALES` in @salon/shared; a test keeps them equal). Not imported: that would bring
 * every schema into the public page. */
export const LOCALES = ['en', 'fr', 'hi', 'es', 'pt', 'it'] as const
export type Locale = (typeof LOCALES)[number]
/** Names in the language picker, each in its own language (as in the dashboard). */
export const LOCALE_NAMES: Record<Locale, string> = { en: 'English', fr: 'Français', hi: 'हिन्दी', es: 'Español', pt: 'Português', it: 'Italiano' }
const KEY = 'salon:lang'
const isLocale = (v: unknown): v is Locale => typeof v === 'string' && (LOCALES as readonly string[]).includes(v)

/** `?lang=`, then a saved choice, then the browser's language, then English. */
export function initialLocale(): Locale {
  const asked = new URLSearchParams(window.location.search).get('lang')
  if (isLocale(asked)) return asked
  try {
    const saved = localStorage.getItem(KEY)
    if (isLocale(saved)) return saved
  } catch {
    /* storage unavailable (some embeds) */
  }
  const nav = (navigator.languages ?? [navigator.language]).map((l) => l.slice(0, 2).toLowerCase())
  return nav.find(isLocale) ?? 'en'
}

export function setLocale(l: string): void {
  if (!isLocale(l)) return
  try {
    localStorage.setItem(KEY, l)
  } catch {
    /* storage unavailable */
  }
  void i18n.changeLanguage(l)
  document.documentElement.lang = l
}

void i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, fr: { translation: fr }, hi: { translation: hi }, es: { translation: es }, pt: { translation: pt }, it: { translation: it } },
  lng: initialLocale(),
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
})
document.documentElement.lang = i18n.language

export default i18n
