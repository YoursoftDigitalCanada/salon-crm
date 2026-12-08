import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adoptSession, api, endImpersonation, getAccessToken, isImpersonating, onImpersonationEnd, refreshSession, resetClientForTests, type Session, sessionTimerMs } from '../lib/api'

const user = { id: 'u1', email: 'a@b.test', name: 'A', phone: null, locale: 'en', emailVerified: true, totpEnabled: false, avatarUrl: null }
const tenant = { id: 't1', name: 'Glow', slug: 'glow', status: 'active', role: 'owner', permissions: [], modules: [], businessType: 'salon', country: 'CA', currency: 'CAD', timezone: 'America/Toronto', locale: 'en', brandColor: null, logoUrl: null, trialEndsAt: null, onboarded: true }
const admin = (token = 'admin-tok'): Session => ({ accessToken: token, expiresIn: 900, user: { ...user, id: 'adm', isPlatformAdmin: true }, tenant: null, tenants: [] })
const acting = (expiresAt: string): Session => ({
  accessToken: 'imp-tok',
  expiresIn: 900,
  user,
  tenant,
  tenants: [],
  impersonation: { sessionId: 's1', by: { id: 'adm', name: 'Admin', email: 'admin@x.test' }, expiresAt },
})
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
const store = new Map<string, string>()
beforeEach(() => {
  resetClientForTests()
  store.clear()
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) })
  vi.useFakeTimers()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('impersonation in the API client', () => {
  it('a normal session renews a minute early; an impersonation acts at its end', () => {
    const now = Date.parse('2026-12-08T10:00:00Z')
    expect(sessionTimerMs({ expiresIn: 900 }, now)).toBe(840_000)
    expect(sessionTimerMs({ expiresIn: 30 }, now)).toBe(10_000)
    expect(sessionTimerMs({ expiresIn: 900, impersonation: { sessionId: 's', by: { id: '', name: '', email: '' }, expiresAt: '2026-12-08T10:10:00Z' } }, now)).toBe(600_000)
    expect(sessionTimerMs({ expiresIn: 900, impersonation: { sessionId: 's', by: { id: '', name: '', email: '' }, expiresAt: '2026-12-08T09:00:00Z' } }, now)).toBe(0)
  })

  it('the impersonated salon is not remembered for the admin’s next session', () => {
    adoptSession(acting(new Date(Date.now() + 600_000).toISOString()))
    expect(isImpersonating()).toBe(true)
    expect(localStorage.getItem('salon:tenant')).toBeNull()
  })

  // Review fix: an impersonation now ends with a stop (best effort) before the admin's session comes back.
  it('at its end it is stopped, then the admin’s own session comes back (from the refresh cookie)', async () => {
    adoptSession(acting(new Date(Date.now() + 60_000).toISOString()))
    fetchMock.mockResolvedValueOnce(json(401, { error: { code: 'SESSION_EXPIRED', message: 'x' } })).mockResolvedValueOnce(json(200, admin('back')))
    await vi.advanceTimersByTimeAsync(60_000)
    const urls = fetchMock.mock.calls.map(([u]) => String(u).replace(/^.*\/api\/v1/, ''))
    expect(urls).toEqual(['/impersonation/stop', '/auth/refresh'])
    expect(isImpersonating()).toBe(false)
    expect(getAccessToken()).toBe('back')
  })

  it('a 401 while impersonating ends it in the tab (stop, cleared cache, admin) and is never replayed as the admin', async () => {
    adoptSession(acting(new Date(Date.now() + 600_000).toISOString()))
    const cleared = vi.fn()
    onImpersonationEnd(cleared)
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'SESSION_EXPIRED', message: 'x' } }))
      .mockResolvedValueOnce(json(401, { error: { code: 'SESSION_EXPIRED', message: 'x' } }))
      .mockResolvedValueOnce(json(200, admin('back')))
    await expect(api('/clients', { method: 'POST', body: { name: 'x' } })).rejects.toMatchObject({ status: 401 })
    const calls = fetchMock.mock.calls.map(([u, init]) => [String(u).replace(/^.*\/api\/v1/, ''), new Headers((init as RequestInit).headers).get('authorization')])
    expect(calls).toEqual([
      ['/clients', 'Bearer imp-tok'],
      ['/impersonation/stop', 'Bearer imp-tok'],
      ['/auth/refresh', null],
    ])
    expect(cleared).toHaveBeenCalledTimes(1)
    expect(isImpersonating()).toBe(false)
  })

  it('a 401 for a request sent with the impersonation token, arriving after the tab is back to the admin: no refresh, no replay', async () => {
    adoptSession(acting(new Date(Date.now() + 600_000).toISOString()))
    let answer!: (r: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((res) => (answer = res)))
    const pending = api('/clients', { method: 'POST', body: { name: 'x' } })
    adoptSession(admin('admin-tok'))
    answer(json(401, { error: { code: 'SESSION_EXPIRED', message: 'x' } }))
    await expect(pending).rejects.toMatchObject({ status: 401 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getAccessToken()).toBe('admin-tok')
  })

  it('a 401 for a request sent as the admin, arriving once an impersonation began: never refreshed into the admin', async () => {
    adoptSession(admin('admin-tok'))
    let answer!: (r: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((res) => (answer = res)))
    const pending = api('/admin/tenants')
    adoptSession(acting(new Date(Date.now() + 600_000).toISOString()))
    answer(json(401, { error: { code: 'SESSION_EXPIRED', message: 'x' } }))
    await expect(pending).rejects.toMatchObject({ status: 401 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(isImpersonating()).toBe(true)
  })

  it('reloads while impersonating (realtime tenant.updated, a settings save) keep the impersonated session: no swap', async () => {
    const s = acting(new Date(Date.now() + 600_000).toISOString())
    adoptSession(s)
    await expect(refreshSession()).resolves.toBe(s)
    await expect(refreshSession('t1')).resolves.toBe(s)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getAccessToken()).toBe('imp-tok')
  })

  it('signing out (here or in another tab) while impersonating: stopped first, then no session at all', async () => {
    adoptSession(acting(new Date(Date.now() + 600_000).toISOString()))
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(endImpersonation('signed-out')).resolves.toBeNull()
    expect(fetchMock.mock.calls.map(([u]) => String(u).replace(/^.*\/api\/v1/, ''))).toEqual(['/impersonation/stop'])
    expect(getAccessToken()).toBeNull()
    expect(isImpersonating()).toBe(false)
  })
})
