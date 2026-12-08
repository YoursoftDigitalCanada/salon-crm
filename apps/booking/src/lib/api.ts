/**
 * The public booking API (PLAN.md §7 "Public"). No sign-in and no cookies: the API answers any site on these routes,
 * so the same build works on our booking host, a salon's own domain and inside the embed widget.
 */
export const API_ORIGIN = (import.meta.env.VITE_API_URL ?? 'http://localhost:4000').replace(/\/+$/, '')
export const API_URL = `${API_ORIGIN}/api/v1`

/** The API's error envelope: `{error: {code, message, fields?}}`, plus the status and Retry-After. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Record<string, string[]> = {},
    readonly retryAfterS: number | null = null,
  ) {
    super(message)
  }
}

/** The network itself failed (offline, DNS): not an answer from the API. */
export class NetworkError extends Error {}

export async function api<T>(path: string, init: { method?: string; body?: unknown; idempotencyKey?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {}
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey
  let res: Response
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: 'omit',
    })
  } catch (err) {
    throw new NetworkError(String(err))
  }
  const text = await res.text()
  const data = text ? (JSON.parse(text) as unknown) : null
  if (!res.ok) {
    const e = (data as { error?: { code?: string; message?: string; fields?: Record<string, string[]> } } | null)?.error
    const retry = Number(res.headers.get('retry-after'))
    throw new ApiError(res.status, e?.code ?? 'ERROR', e?.message ?? res.statusText, e?.fields ?? {}, Number.isFinite(retry) && retry > 0 ? retry : null)
  }
  return data as T
}

/** A fresh key per attempt: a double tap or a retry after a lost answer books once. */
export const newKey = () => (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)

export interface Salon {
  salon: {
    name: string
    slug: string
    businessType: string | null
    logoUrl: string | null
    brandColor: string | null
    currency: string
    timezone: string
    locale: string | null
    country: string
    takesBookings: boolean
  }
  branches: {
    id: string
    name: string
    address: string | null
    city: string | null
    lat: number | null
    lng: number | null
    phone: string | null
    timezone: string
    isDefault: boolean
    hours: { weekday: number; isClosed: boolean; openTime: string | null; closeTime: string | null }[]
  }[]
  categories: { id: string; name: string }[]
  services: {
    id: string
    name: string
    description: string | null
    categoryId: string | null
    durationMin: number
    price: string
    priceType: 'fixed' | 'from' | 'free'
    capacity: number | null
    imageUrl: string | null
    /** The service's own deposit rule; null follows the salon's policy. */
    deposit: { mode: 'none' | 'percent' | 'fixed' | 'full'; value: string } | null
    staff: { id: string; price: string; durationMin: number }[]
  }[]
  staff: { id: string; name: string; title: string | null; bio: string | null; avatarUrl: string | null; color: string | null; branchId: string | null }[]
  booking: {
    allowAnyStaff: boolean
    requireOtp: boolean
    minNoticeMin: number
    maxAdvanceDays: number
    cancelWindowH: number
    rescheduleWindowH: number
    depositMode: 'none' | 'percent' | 'fixed' | 'full'
    depositValue: string
    /** Deposits are taken only once the salon has connected online payments. */
    deposits: boolean
    waitlistEnabled: boolean
    termsText: string | null
    /** The bot-check widget (Turnstile or hCaptcha); null when the check is off. */
    captcha?: { provider: 'turnstile' | 'hcaptcha'; siteKey: string | null } | null
    /** Older, Turnstile-only field. */
    turnstileSiteKey: string | null
  }
}

export interface Slots {
  date: string
  timezone: string
  branchId: string
  reason: 'past' | 'too_far' | 'closed' | 'no_staff' | null
  slots: { time: string; startsAt: string; endsAt: string; staffIds: string[] }[]
}

export interface Booked {
  ref: string
  status: 'confirmed' | 'pending'
  startsAt: string
  endsAt: string
  items: { serviceName: string; staffName: string; startsAt: string; endsAt: string; price: string }[]
  total: string
  currency: string
  manageUrl: string
  deposit: Deposit | null
}

/** A deposit asked for online: pay it at `payUrl` by `dueAt`, or the booking is released. */
export interface Deposit {
  amount: string
  currency: string
  status: 'pending' | 'paid' | 'expired' | 'refunded' | 'refund_failed'
  dueAt: string | null
  paidAt: string | null
  payUrl: string | null
}

export interface Managed {
  ref: string
  status: string
  startsAt: string
  endsAt: string
  firstName: string | null
  salon: { name: string; slug: string; currency: string }
  branch: { id: string; name: string; address: string | null; phone: string | null; timezone: string }
  items: { serviceId: string; serviceName: string; staffName: string; startsAt: string; endsAt: string; price: string }[]
  total: string
  staffId: string | null
  deposit: Deposit | null
  canCancel: boolean
  canReschedule: boolean
  cancelBefore: string
  rescheduleBefore: string
}

/** GET /public/:slug/reviews: published reviews, newest first; `next` is the cursor for older ones. */
export interface PublicReviews {
  average: number | null
  count: number
  data: { id: string; rating: number; comment: string | null; name: string | null; staffName: string | null; createdAt: string; reply: string | null }[]
  next: string | null
}
