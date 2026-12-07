import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, NetworkError, onSession, refreshSession, resetClientForTests, type Session } from './api'

const session = (token = 'tok-1'): Session => ({
  accessToken: token,
  expiresIn: 900,
  user: { id: 'u1', email: 'a@b.test', name: 'A', phone: null, locale: 'en', emailVerified: true, totpEnabled: false, avatarUrl: null },
  tenant: null,
  tenants: [],
})

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const err = (status: number, code: string, extra: Record<string, unknown> = {}) => json(status, { error: { code, message: code, ...extra } })

let fetchMock: ReturnType<typeof vi.fn>
const calls = () => fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit).method} ${String(url).replace(/^.*\/api\/v1/, '')}`)
const authOf = (i: number) => new Headers((fetchMock.mock.calls[i]![1] as RequestInit).headers).get('authorization')

beforeEach(() => {
  resetClientForTests()
  vi.useFakeTimers()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('refreshSession', () => {
  it('adopts the new session and tells listeners', async () => {
    const heard: (string | null)[] = []
    onSession((s) => heard.push(s?.accessToken ?? null))
    fetchMock.mockResolvedValueOnce(json(200, session('fresh')))
    await expect(refreshSession()).resolves.toMatchObject({ accessToken: 'fresh' })
    expect(heard).toEqual(['fresh'])
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ credentials: 'include', keepalive: true })
  })

  it('shares one request between concurrent callers', async () => {
    fetchMock.mockResolvedValueOnce(json(200, session()))
    const [a, b] = await Promise.all([refreshSession(), refreshSession()])
    expect(a).toBe(b)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a refresh race with back-off, then succeeds', async () => {
    fetchMock.mockResolvedValueOnce(err(409, 'REFRESH_RACE')).mockResolvedValueOnce(err(409, 'REFRESH_RACE')).mockResolvedValueOnce(json(200, session('after-race')))
    const p = refreshSession()
    await vi.advanceTimersByTimeAsync(250 + 500)
    await expect(p).resolves.toMatchObject({ accessToken: 'after-race' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('gives up after the last race retry and ends the session as expired', async () => {
    const reasons: (string | undefined)[] = []
    onSession((_s, r) => reasons.push(r))
    fetchMock.mockResolvedValue(err(409, 'REFRESH_RACE'))
    const p = refreshSession()
    await vi.advanceTimersByTimeAsync(250 + 500 + 1000)
    await expect(p).resolves.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(reasons).toEqual(['expired'])
  })

  it('a missing or spent cookie (401) means signed out', async () => {
    fetchMock.mockResolvedValueOnce(err(401, 'SESSION_EXPIRED'))
    await expect(refreshSession()).resolves.toBeNull()
  })

  it('a server error is thrown, not treated as sign-out', async () => {
    fetchMock.mockResolvedValueOnce(err(503, 'UNAVAILABLE'))
    await expect(refreshSession()).rejects.toBeInstanceOf(ApiError)
  })

  it('renews the token a minute before it runs out', async () => {
    fetchMock.mockResolvedValueOnce(json(200, session('one'))).mockResolvedValueOnce(json(200, session('two')))
    await refreshSession()
    await vi.advanceTimersByTimeAsync((900 - 60) * 1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('api', () => {
  it('sends a FormData body untouched, so the browser sets the multipart boundary', async () => {
    const fd = new FormData()
    fd.append('logo', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), 'logo.png')
    fetchMock.mockResolvedValueOnce(json(200, { logoUrl: 'x' }))
    await api('/business/logo', { method: 'POST', body: fd })
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.body).toBe(fd)
    expect(new Headers(init.headers).get('content-type')).toBeNull()
  })

  it('sends JSON with the access token and parses the answer', async () => {
    fetchMock.mockResolvedValueOnce(json(200, session('t1'))).mockResolvedValueOnce(json(200, { ok: true }))
    await refreshSession()
    await expect(api('/onboarding', { method: 'PATCH', body: { step: 'team', data: {} } })).resolves.toEqual({ ok: true })
    expect(authOf(1)).toBe('Bearer t1')
    expect(new Headers((fetchMock.mock.calls[1]![1] as RequestInit).headers).get('content-type')).toBe('application/json')
  })

  it('on an expired token: refreshes once, then retries with the new token', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, session('old')))
      .mockResolvedValueOnce(err(401, 'SESSION_EXPIRED'))
      .mockResolvedValueOnce(json(200, session('new')))
      .mockResolvedValueOnce(json(200, { id: 1 }))
    await refreshSession()
    await expect(api('/me')).resolves.toEqual({ id: 1 })
    expect(calls()).toEqual(['POST /auth/refresh', 'GET /me', 'POST /auth/refresh', 'GET /me'])
    expect(authOf(3)).toBe('Bearer new')
  })

  it('does not refresh for other 401s (wrong password)', async () => {
    fetchMock.mockResolvedValueOnce(err(401, 'INVALID_CREDENTIALS'))
    await expect(api('/auth/login', { body: {}, auth: false })).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('carries field errors and Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: { code: 'RATE_LIMITED', message: 'slow down', fields: { email: ['bad'] } } }, { 'retry-after': '120' }))
    const e = (await api('/x').catch((x: unknown) => x)) as ApiError
    expect(e).toBeInstanceOf(ApiError)
    expect(e.retryAfter).toBe(120)
    expect(e.field('email')).toBe('bad')
  })

  it('a non-JSON error page still becomes an ApiError', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))
    await expect(api('/x')).rejects.toMatchObject({ status: 502, code: 'HTTP_502' })
  })

  it('a network failure is a NetworkError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(api('/x')).rejects.toBeInstanceOf(NetworkError)
  })

  it('204 resolves to undefined', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(api('/x', { method: 'DELETE' })).resolves.toBeUndefined()
  })
})

describe('refresh started by another page', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    })
  })

  it('waits for it (up to 3 seconds) instead of racing it', async () => {
    store.set('salon:refresh', JSON.stringify({ state: 'started', at: Date.now() }))
    fetchMock.mockResolvedValueOnce(json(200, session()))
    const p = refreshSession()
    await vi.advanceTimersByTimeAsync(2900)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(150)
    await expect(p).resolves.toMatchObject({ accessToken: 'tok-1' })
    expect(JSON.parse(store.get('salon:refresh')!)).toMatchObject({ state: 'done' })
  })

  it('stops waiting as soon as the other page marks its refresh done', async () => {
    store.set('salon:refresh', JSON.stringify({ state: 'started', at: Date.now() }))
    fetchMock.mockResolvedValueOnce(json(200, session()))
    const p = refreshSession()
    await vi.advanceTimersByTimeAsync(300)
    expect(fetchMock).not.toHaveBeenCalled()
    store.set('salon:refresh', JSON.stringify({ state: 'done', at: Date.now() }))
    await vi.advanceTimersByTimeAsync(60)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(p).resolves.toMatchObject({ accessToken: 'tok-1' })
  })

  it('goes straight ahead once the other refresh is done', async () => {
    store.set('salon:refresh', JSON.stringify({ state: 'done', at: Date.now() }))
    fetchMock.mockResolvedValueOnce(json(200, session()))
    await expect(refreshSession()).resolves.toMatchObject({ accessToken: 'tok-1' })
  })
})
