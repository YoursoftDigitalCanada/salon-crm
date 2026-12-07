export interface DayHours {
  weekday: number
  isClosed: boolean
  openTime: string | null
  closeTime: string | null
  breakStart: string | null
  breakEnd: string | null
}

/** Monday first, as salons read their week. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]

/** Monday's hours on every other open day (the wizard's "copy to all"). */
export function copyMonday(days: DayHours[]): DayHours[] {
  const mon = days.find((d) => d.weekday === 1)!
  return days.map((d) => (d.isClosed || d.weekday === 1 ? d : { ...d, openTime: mon.openTime, closeTime: mon.closeTime, breakStart: mon.breakStart, breakEnd: mon.breakEnd }))
}
