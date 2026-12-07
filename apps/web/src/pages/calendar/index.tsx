import CalendarPage from './CalendarPage'

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** /calendar shows today; /calendar/2026-12-08 opens that date. */
export default function Calendar({ param }: { param?: string }) {
  const date = param && DATE.test(param) ? param : undefined
  return <CalendarPage key={date ?? 'today'} initial={date} />
}
