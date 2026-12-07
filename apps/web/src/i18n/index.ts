import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { LOCALES } from '@salon/shared'
import en from './locales/en.json'
import es from './locales/es.json'
import fr from './locales/fr.json'
import hi from './locales/hi.json'
import it from './locales/it.json'
import pt from './locales/pt.json'

export type Locale = (typeof LOCALES)[number]
export { LOCALES }

/** Names shown in the language picker, each in its own language. */
export const LOCALE_NAMES: Record<Locale, string> = { en: 'English', fr: 'Français', hi: 'हिन्दी', es: 'Español', pt: 'Português', it: 'Italiano' }

const KEY = 'salon:lang'
const isLocale = (v: unknown): v is Locale => typeof v === 'string' && (LOCALES as readonly string[]).includes(v)

/** Saved choice, else the browser's language, else English. */
export function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(KEY)
    if (isLocale(saved)) return saved
  } catch {
    /* storage unavailable */
  }
  const nav = (typeof navigator !== 'undefined' ? navigator.languages ?? [navigator.language] : []).map((l) => l.slice(0, 2).toLowerCase())
  return nav.find(isLocale) ?? 'en'
}

export function setLocale(l: string, remember = true): void {
  if (!isLocale(l)) return
  if (remember) {
    try {
      localStorage.setItem(KEY, l)
    } catch {
      /* storage unavailable */
    }
  }
  void i18n.changeLanguage(l)
}

/** The user's profile language, unless they picked one on this device. */
export function adoptUserLocale(l: string | undefined): void {
  let saved: string | null = null
  try {
    saved = localStorage.getItem(KEY)
  } catch {
    /* storage unavailable */
  }
  if (!saved && l) setLocale(l, false)
}

i18n.on('languageChanged', (l) => {
  document.documentElement.lang = l
})

void i18n.use(initReactI18next).init({
  resources: { en: { translation: en }, fr: { translation: fr }, hi: { translation: hi }, es: { translation: es }, pt: { translation: pt }, it: { translation: it } },
  lng: initialLocale(),
  fallbackLng: 'en',
  supportedLngs: [...LOCALES],
  interpolation: { escapeValue: false },
  returnNull: false,
})

export default i18n
