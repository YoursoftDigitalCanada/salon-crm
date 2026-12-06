export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
export const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export const DAY = 86400000

/** Join class names, skipping falsy values. */
export const cx = (...xs) => xs.filter(Boolean).join(' ')

export const uid = () => Math.random().toString(36).slice(2, 9)

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

export const sum = (xs) => xs.reduce((s, x) => s + x, 0)

const two = (n) => String(n).padStart(2, '0')

/* ---------- numbers ---------- */
export const num = (n, dp = 0) =>
  n.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })

export const money = (n, dp = 2) => `${n < 0 ? '-' : ''}$${num(Math.abs(n), dp)}`

export const usd = (n) => money(n, 0)

export const compact = (n, prefix = '$') => {
  const a = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (a >= 1e6) return `${sign}${prefix}${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, '')}m`
  if (a >= 1e3) return `${sign}${prefix}${(a / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, '')}k`
  return `${sign}${prefix}${Math.round(a)}`
}

export const pct = (n, dp = 0) => `${num(n, dp)}%`

/* ---------- dates ---------- */
export const startOfDay = (d = new Date()) => {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

export const addDays = (d, n) => {
  const x = new Date(d)
  x.setDate(x.getDate() + n)
  return x
}

/** Monday of the week that contains d. */
export const startOfWeek = (d) => {
  const x = startOfDay(d)
  const shift = (x.getDay() + 6) % 7
  return addDays(x, -shift)
}

export const sameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

export const isoDay = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`

export const fromIsoDay = (s) => {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** 9:30 → "09:30" */
export const hhmm = (d) => `${two(d.getHours())}:${two(d.getMinutes())}`

/** "14:30" → "02:30 PM" */
export const ampm = (t) => {
  const [h, m] = t.split(':').map(Number)
  return `${two(h % 12 || 12)}:${two(m)} ${h < 12 ? 'AM' : 'PM'}`
}

/** "14:30" → "2:30 PM" (no leading zero) */
export const ampmShort = (t) => {
  const [h, m] = t.split(':').map(Number)
  return `${h % 12 || 12}${m ? `:${two(m)}` : ''} ${h < 12 ? 'AM' : 'PM'}`
}

export const minutesOf = (t) => {
  const [h, m] = t.split(':').map(Number)
  return h * 60 + m
}

/** 165 → "02 h 45 m" (the duration style used on the Today tasks card) */
export const duration = (mins) => `${two(Math.floor(mins / 60))} h ${two(mins % 60)} m`

/** 4 May, 09:20 AM */
export const dayTime = (ts) => {
  const d = new Date(ts)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${ampm(hhmm(d))}`
}

/** Sat, 10 May */
export const weekdayDate = (ts) => {
  const d = new Date(ts)
  return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]}`
}

/** 10 May 2026 */
export const dateLong = (ts) => {
  const d = new Date(ts)
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

/** 10 May */
export const dateShort = (ts) => {
  const d = new Date(ts)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`
}

/** "3m ago", "2h ago", "Yesterday", "4 May" */
export const ago = (ts, now = Date.now()) => {
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 45) return 'Just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d === 1) return 'Yesterday'
  if (d < 7) return `${d}d ago`
  return dateShort(ts)
}

/** "in 3 days", "today", "2 days late" */
export const until = (ts, now = Date.now()) => {
  const d = Math.round((startOfDay(new Date(ts)) - startOfDay(new Date(now))) / DAY)
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  if (d === -1) return 'Yesterday'
  return d > 0 ? `in ${d} days` : `${-d} days late`
}

export const greeting = (d = new Date()) => {
  const h = d.getHours()
  if (h < 5) return 'Good night'
  if (h < 12) return 'Good morning'
  if (h < 18) return 'Good afternoon'
  return 'Good evening'
}

/* ---------- people ---------- */
export const initials = (name = '') =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('')

/** Stable hue from a string, for avatars and logos without a set colour. */
export const hueOf = (s = '') => {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360
  return h
}

/** Deterministic pseudo-random generator so seeded demo data looks the same every load. */
export const rng = (seed = 1) => {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}
