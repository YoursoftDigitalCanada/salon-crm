/**
 * The API client (PLAN.md §3 auth design). The access token lives only in memory; the refresh token is an httpOnly
 * cookie the browser sends to /api/v1/auth/* by itself. On a 401 the client refreshes once (shared by every request
 * waiting at that moment) and retries; if the refresh fails the session is over and listeners hear about it.
 */

export const API_ORIGIN = (import.meta.env.VITE_API_URL ?? 'http://localhost:4000').replace(/\/+$/, '')
export const API_URL = `${API_ORIGIN}/api/v1`

export interface SessionUser {
  id: string
  email: string
  name: string
  phone: string | null
  locale: string
  emailVerified: boolean
  totpEnabled: boolean
  avatarUrl: string | null
  /** Phase 16: may open the super-admin panel (/admin). */
  isPlatformAdmin?: boolean
}

export interface SessionTenant {
  id: string
  name: string
  slug: string
  status: string
  role: string
  permissions: string[]
  modules: string[]
  businessType: string
  country: string
  currency: string
  timezone: string
  locale: string
  brandColor: string | null
  logoUrl: string | null
  trialEndsAt: string | null
  onboarded: boolean
}

export interface Session {
  accessToken: string
  expiresIn: number
  user: SessionUser
  tenant: SessionTenant | null
  tenants: { id: string; name: string; slug: string; status: string; role: string; logoUrl: string | null }[]
  /** Phase 16: a platform admin acting as this member (short-lived, no refresh cookie of its own). */
  impersonation?: Impersonation
}

export interface Impersonation {
  sessionId: string
  by: { id: string; name: string; email: string }
  expiresAt: string
}

/**
 * When to act on a session's clock (ms from now). A normal session renews a minute before its access token runs out.
 * An impersonation can't renew (the refresh cookie is the admin's own): at its end the admin's session comes back.
 */
export function sessionTimerMs(s: Pick<Session, 'expiresIn' | 'impersonation'>, now = Date.now()): number {
  if (s.impersonation) return Math.max(0, Date.parse(s.impersonation.expiresAt) - now)
  return Math.max(10_000, (s.expiresIn - 60) * 1000)
}

export class ApiError extends Error {
  /** Seconds to wait, when the API rate-limited the request. */
  retryAfter?: number
  /** Extra facts the app can act on, e.g. { clientId } with PHONE_TAKEN or { matched } with COUNT_CHANGED. */
  details: Record<string, unknown> = {}

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Record<string, string[]> = {},
    readonly requestId?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }

  /** First message for a form field (paths like "data.name" are matched on their last part too). */
  field(name: string): string | undefined {
    const hit = Object.entries(this.fields).find(([k]) => k === name || k.endsWith(`.${name}`))
    return hit?.[1]?.[0]
  }
}

/** The network itself failed (offline, DNS, CORS): not an answer from the API. */
export class NetworkError extends Error {
  constructor() {
    super('Can’t reach the server. Check your connection and try again.')
    this.name = 'NetworkError'
  }
}

type SessionListener = (s: Session | null, reason?: 'expired' | 'signed-out') => void

const TENANT_KEY = 'salon:tenant'
let accessToken: string | null = null
let impersonating = false
let current: Session | null = null
let ending: Promise<Session | null> | null = null
const endListeners = new Set<() => void>()
let refreshing: Promise<Session | null> | null = null
let refreshTimer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<SessionListener>()

export const getAccessToken = () => accessToken
/** Is a platform admin acting as someone in this tab? */
export const isImpersonating = () => impersonating
/** The signed-in salon's status as the session last said it (Phase 16 billing: trial, active, read_only…). */
export const currentTenantStatus = (): string | null => current?.tenant?.status ?? null

/** The salon to come back to after a reload (the API picks the first one otherwise). */
export function rememberedTenant(): string | undefined {
  try {
    return localStorage.getItem(TENANT_KEY) ?? undefined
  } catch {
    return undefined
  }
}

export function onSession(fn: SessionListener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Every session the API hands out passes through here: token kept, salon remembered, refresh scheduled, listeners told. */
export function adoptSession(s: Session | null, reason?: 'expired' | 'signed-out'): Session | null {
  clearTimeout(refreshTimer)
  accessToken = s?.accessToken ?? null
  impersonating = !!s?.impersonation
  current = s
  try {
    // An impersonated salon isn't remembered: the next refresh is the admin's own session.
    if (s?.tenant && !s.impersonation) localStorage.setItem(TENANT_KEY, s.tenant.id)
    else if (s === null && reason === 'signed-out') localStorage.removeItem(TENANT_KEY)
  } catch {
    /* storage unavailable: the API picks a salon */
  }
  if (s) {
    // Renew a minute before the access token runs out, so requests rarely meet a 401 (an impersonation: at its end,
    // the refresh cookie brings the admin's own session back).
    refreshTimer = setTimeout(() => void (s.impersonation ? endImpersonation() : refreshSession()).catch(() => undefined), sessionTimerMs(s))
  }
  listeners.forEach((fn) => fn(s, reason))
  return s
}

async function send(path: string, opts: RequestInit & { auth: boolean; token?: string | null }): Promise<Response> {
  const { token: given, ...init } = opts
  const headers = new Headers(init.headers)
  if (init.body !== undefined && !(init.body instanceof FormData)) headers.set('content-type', 'application/json')
  const token = given === undefined ? accessToken : given
  if (init.auth && token) headers.set('authorization', `Bearer ${token}`)
  try {
    return await fetch(`${API_URL}${path}`, { ...init, headers, credentials: 'include' })
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err
    throw new NetworkError()
  }
}

async function errorOf(res: Response): Promise<ApiError> {
  let body: { error?: { code?: string; message?: string; fields?: Record<string, string[]>; details?: Record<string, unknown>; requestId?: string } } = {}
  try {
    body = await res.json()
  } catch {
    /* not JSON (proxy error page) */
  }
  const e = body.error ?? {}
  const retry = res.headers.get('retry-after')
  const err = new ApiError(res.status, e.code ?? `HTTP_${res.status}`, e.message ?? 'Something went wrong', e.fields ?? {}, e.requestId)
  if (retry) err.retryAfter = Number(retry)
  if (e.details && typeof e.details === 'object') err.details = e.details
  return err
}

/*
 * Refreshes from other pages of this browser (another tab, or the page before a reload whose keepalive request is still
 * landing) share our cookie. Starting a second refresh while one is in flight only earns a 409 race, so wait for it:
 * until it is marked done, or at most REFRESH_SETTLE_MS after it started (a page that unloaded never marks it done).
 * 3 s, not 1 s: under load (the full E2E run) a refresh interrupted by a reload took over a second to land, and the next
 * page then raced it. The wait only happens in that case; a refresh that finished marks itself done.
 */
const REFRESH_KEY = 'salon:refresh'
const REFRESH_SETTLE_MS = 3000

function markRefresh(state: 'started' | 'done'): void {
  try {
    localStorage.setItem(REFRESH_KEY, JSON.stringify({ state, at: Date.now() }))
  } catch {
    /* storage unavailable: the 409 retries still cover it */
  }
}

async function otherRefreshSettled(): Promise<void> {
  for (;;) {
    let mark: { state?: string; at?: number } = {}
    try {
      mark = JSON.parse(localStorage.getItem(REFRESH_KEY) ?? '{}') as typeof mark
    } catch {
      return
    }
    const age = Date.now() - (mark.at ?? 0)
    if (mark.state !== 'started' || age >= REFRESH_SETTLE_MS || age < 0) return
    await new Promise((r) => setTimeout(r, Math.min(50, REFRESH_SETTLE_MS - age)))
  }
}

/**
 * Trade the refresh cookie for a new session. Concurrent callers share one request; a "refreshed in another tab"
 * answer is retried once (the other tab's cookie is ours too). Resolves null when the session is over.
 */
export function refreshSession(tenantId?: string): Promise<Session | null> {
  // While impersonating, the refresh cookie is the admin's own: a refresh would silently swap this tab to the admin
  // (review fix). Reloads (realtime tenant.updated, a settings save) keep the impersonated session as it is; an
  // impersonation ends only through endImpersonation().
  if (impersonating) return Promise.resolve(current)
  return refreshCookie(tenantId)
}

/**
 * End this tab's impersonation properly: stop it on the server while its token still works (best effort), drop
 * everything loaded as the member (onImpersonationEnd: the query cache), then the admin's own session from the
 * refresh cookie — or nothing, when `then` is 'signed-out' (the admin signed out, here or in another tab).
 */
export function endImpersonation(then: 'admin' | 'signed-out' = 'admin'): Promise<Session | null> {
  if (ending) return ending
  if (!impersonating) return then === 'signed-out' ? Promise.resolve(adoptSession(null, 'signed-out')) : refreshCookie()
  const token = accessToken
  const p = (async () => {
    clearTimeout(refreshTimer)
    try {
      await send('/impersonation/stop', { method: 'POST', auth: true, token })
    } catch {
      /* already over, or offline: the server ends it at its expiry */
    }
    impersonating = false
    accessToken = null
    endListeners.forEach((fn) => fn())
    if (then === 'signed-out') return adoptSession(null, 'signed-out')
    return refreshCookie().catch(() => adoptSession(null, 'expired'))
  })().finally(() => {
    ending = null
  })
  ending = p
  return p
}

/** Run when an impersonation ends in this tab (app/query.ts clears the query cache: nothing of the member's stays). */
export function onImpersonationEnd(fn: () => void): () => void {
  endListeners.add(fn)
  return () => endListeners.delete(fn)
}

function refreshCookie(tenantId?: string): Promise<Session | null> {
  if (refreshing && !tenantId) return refreshing
  const run = async (): Promise<Session | null> => {
    await otherRefreshSettled()
    markRefresh('started')
    try {
      return await attempt()
    } finally {
      markRefresh('done')
    }
  }
  const attempt = async (): Promise<Session | null> => {
    for (let attempt = 0; attempt < RACE_RETRIES.length + 1; attempt++) {
      // keepalive: a reload while this is in flight must not cancel it, or the rotated cookie never reaches the jar
      // and the next page meets a spent token.
      const res = await send('/auth/refresh', { method: 'POST', body: JSON.stringify({ tenantId: tenantId ?? rememberedTenant() }), auth: false, keepalive: true })
      if (res.ok) return adoptSession((await res.json()) as Session)
      const wait = RACE_RETRIES[attempt]
      if (res.status === 409 && wait !== undefined) {
        // Another tab (or the page before a reload) is mid-refresh; its new cookie is ours too once it lands.
        await new Promise((r) => setTimeout(r, wait))
        continue
      }
      if (res.status === 400 && tenantId === undefined && rememberedTenant()) {
        // A remembered salon id that no longer parses: forget it and let the API choose.
        localStorage.removeItem(TENANT_KEY)
        continue
      }
      // 401/400: no usable cookie. 409 after the last retry: the cookie was rotated and the new one never arrived.
      if (res.status === 401 || res.status === 400 || res.status === 409) return adoptSession(null, 'expired')
      throw await errorOf(res)
    }
    return adoptSession(null, 'expired')
  }
  const p = run().finally(() => {
    if (refreshing === p) refreshing = null
  })
  refreshing = p
  return p
}

/** Back-off (ms) before retrying a refresh the API answered with REFRESH_RACE. */
const RACE_RETRIES = [250, 500, 1000]

const AUTH_RETRY_CODES = new Set(['SESSION_EXPIRED', 'UNAUTHENTICATED'])

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
  /** Send the access token (default true). */
  auth?: boolean
  headers?: Record<string, string>
}

/** One request to /api/v1, retried once after a token refresh. Throws ApiError for answers ≥ 400. */
async function request(path: string, opts: RequestOptions): Promise<Response> {
  const auth = opts.auth ?? true
  const init = {
    method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
    // FormData (file uploads) goes as is: the browser sets the multipart boundary.
    body: opts.body === undefined ? undefined : opts.body instanceof FormData ? opts.body : JSON.stringify(opts.body),
    signal: opts.signal,
    headers: opts.headers,
    auth,
  }
  // Which token this request carries, and whether it was an impersonation's (review fix: decided per request, not by
  // what the tab is doing when the answer comes back).
  const token = accessToken
  const sentAsImpersonation = impersonating
  let res = await send(path, { ...init, token })
  if (res.status === 401 && auth) {
    const err = await errorOf(res)
    if (!AUTH_RETRY_CODES.has(err.code)) throw err
    if (sentAsImpersonation) {
      // The impersonation ended (stopped or expired): end it in this tab; the request is never refreshed or replayed
      // (it would run as the admin).
      if (impersonating && accessToken === token) await endImpersonation().catch(() => null)
      throw err
    }
    // Sent as someone else than the tab now is (an impersonation began meanwhile): never replay it under that token.
    if (impersonating) throw err
    const s = await refreshSession()
    if (!s) throw err
    res = await send(path, init)
  }
  if (!res.ok) throw await errorOf(res)
  return res
}

/** JSON request to /api/v1. Throws ApiError for API answers ≥ 400 and NetworkError when the API can't be reached. */
export async function api<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
  const res = await request(path, opts)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
}

/**
 * Save a file the API sends (an export, an import report). It needs the access token, so a plain link won't do:
 * fetch it, then hand the browser the bytes under the name the API gave.
 */
export async function download(path: string, fallbackName: string): Promise<void> {
  const res = await request(path, {})
  const blob = await res.blob()
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Print a PDF the API sends (a receipt on the 80 mm roll): fetched with the access token, put in a hidden frame and
 * handed to the browser's print dialog. Where a browser won't print a PDF from a frame, it opens in a new tab instead.
 */
export async function printPdf(path: string): Promise<void> {
  const res = await request(path, {})
  const url = URL.createObjectURL(await res.blob())
  const frame = document.createElement('iframe')
  frame.title = 'print'
  frame.setAttribute('aria-hidden', 'true')
  Object.assign(frame.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' })
  frame.onload = () => {
    try {
      frame.contentWindow?.focus()
      frame.contentWindow?.print()
    } catch {
      window.open(url, '_blank', 'noopener')
    }
  }
  frame.src = url
  document.body.append(frame)
  setTimeout(() => {
    frame.remove()
    URL.revokeObjectURL(url)
  }, 60_000)
}

/** Test hook: forget everything without telling listeners. */
export function resetClientForTests(): void {
  clearTimeout(refreshTimer)
  accessToken = null
  impersonating = false
  current = null
  ending = null
  refreshing = null
  listeners.clear()
  endListeners.clear()
}
