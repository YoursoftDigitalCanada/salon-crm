/** This month as "2026-12" (the device's calendar). */
export const thisMonth = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`

/** The month `n` months from `period` ("2026-12" + 1 → "2027-01"). */
export function shiftMonth(period: string, n: number): string {
  const [y, m] = period.split('-').map(Number) as [number, number]
  const i = y * 12 + (m - 1) + n
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`
}
