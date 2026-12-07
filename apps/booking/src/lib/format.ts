/** Money, dates and times for the visitor's language, in the salon's time zone. */
export const money = (amount: string | number, currency: string, locale: string) => {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: Number(amount) % 1 === 0 ? 0 : 2 }).format(Number(amount))
  } catch {
    return `${amount} ${currency}`
  }
}

/** Pronto's `uses12HourClock`: does this language write times with AM/PM? */
export const uses12h = (locale: string) =>
  new Intl.DateTimeFormat(locale, { hour: 'numeric' }).formatToParts(new Date(2000, 0, 1, 13)).some((p) => p.type === 'dayPeriod')

export const time = (iso: string, tz: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: uses12h(locale), timeZone: tz }).format(new Date(iso))

/** A slot's wall time ("14:30") as the visitor's language writes it (Pronto's formatSlot). */
export const clock = (hhmm: string, locale: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: uses12h(locale) }).format(new Date(2000, 0, 1, h, m))
}

export const longDate = (iso: string, tz: string, locale: string) =>
  new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: tz }).format(new Date(iso))

/** A calendar day ("2026-12-08") as "Tue 8": no time zone involved. */
export const dayParts = (day: string, locale: string) => {
  const d = new Date(`${day}T12:00:00Z`)
  return {
    weekday: new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(d),
    day: d.getUTCDate(),
    month: new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' }).format(d),
    weekdayIndex: d.getUTCDay(),
  }
}

/** Today in a time zone, as "YYYY-MM-DD". */
export const todayIn = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/**
 * The locale to write dates, times and money in: the browser's own (as Pronto's booking form does with
 * `navigator.language`, so en-GB gets 24-hour times and en-US AM/PM) when it's the language shown, else that language.
 */
export const formatLocale = (lang: string) => {
  const nav = typeof navigator !== 'undefined' ? navigator.language : ''
  if (nav && nav.toLowerCase().split('-')[0] === lang.toLowerCase()) return nav
  // Our French is Canadian (PLAN.md §0): its dates and times read the Quebec way.
  return lang === 'fr' ? 'fr-CA' : lang
}
