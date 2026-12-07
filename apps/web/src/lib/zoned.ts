/**
 * Wall-clock times in a salon's time zone <-> instants. Time off is stored as an instant with an offset; the owner
 * types it as the salon's local time, which may not be the browser's (a manager abroad, a branch in another zone).
 */

const fmt = new Map<string, Intl.DateTimeFormat>()
function parts(ms: number, tz: string) {
  let f = fmt.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    fmt.set(tz, f)
  }
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value)
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number }
}

/** Minutes the zone is ahead of UTC at that instant. */
export function offsetMinutes(ms: number, tz: string): number {
  const p = parts(ms, tz)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000)
}

const pad = (n: number) => String(n).padStart(2, '0')
const offsetText = (min: number) => `${min < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(min) / 60))}:${pad(Math.abs(min) % 60)}`

/**
 * "2027-03-14T09:30" in tz -> "2027-03-14T09:30:00-07:00". A time skipped by a DST jump moves forward with the clocks
 * (02:30 on a spring-forward night is 03:30); a repeated one takes its first (earlier) occurrence.
 */
export function zonedToIso(local: string, tz: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local)
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number]
  const wall = Date.UTC(y, mo - 1, d, h, mi)
  // The earlier occurrence wins: try the offset in force before the wall time, then the one after.
  const candidates = [offsetMinutes(wall - 86_400_000, tz), offsetMinutes(wall + 86_400_000, tz)]
  for (const off of [...new Set(candidates)].sort((a, b) => b - a)) {
    const at = wall - off * 60_000
    if (offsetMinutes(at, tz) === off) return isoAt(at, tz)
  }
  // Skipped by a jump: keep the duration from before the gap.
  return isoAt(wall - candidates[0]! * 60_000, tz)
}

function isoAt(ms: number, tz: string): string {
  const off = offsetMinutes(ms, tz)
  const p = parts(ms, tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00${offsetText(off)}`
}

/** An instant as "YYYY-MM-DDTHH:mm" wall time in tz (for datetime-local inputs). */
export function isoToZoned(iso: string, tz: string): string {
  const p = parts(Date.parse(iso), tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`
}
