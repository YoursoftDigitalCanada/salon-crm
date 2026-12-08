/* eslint-disable react-refresh/only-export-components */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { adoptUserLocale } from '../i18n'
import { adoptSession, api, endImpersonation, isImpersonating, onSession, refreshSession, type Session } from '../lib/api'

export type AuthStatus = 'loading' | 'signed-out' | 'signed-in'

export interface LoginResult {
  mfaToken?: string
}

export interface RegisterInput {
  name: string
  email: string
  password: string
  businessName: string
  businessType?: string
  country?: string
  timezone?: string
  locale?: string
  /** The bot-check token, when the API asks for one (GET /auth/captcha). */
  captchaToken?: string
}

interface AuthValue {
  status: AuthStatus
  session: Session | null
  /** Why the last session ended ('expired' shows "please sign in again"). */
  endReason: 'expired' | 'signed-out' | null
  login(email: string, password: string): Promise<LoginResult>
  verifyMfa(mfaToken: string, code: string): Promise<void>
  register(input: RegisterInput): Promise<void>
  acceptInvite(token: string, body: { name?: string; password?: string }): Promise<void>
  logout(): Promise<void>
  /** Fresh session from the server (after onboarding, profile or permission changes). */
  reload(): Promise<Session | null>
  switchTenant(tenantId: string): Promise<void>
  createTenant(body: { businessName: string; businessType: string }): Promise<void>
  can(permission: string): boolean
  hasModule(module: string): boolean
}

const AuthContext = createContext<AuthValue | null>(null)

export function useAuth(): AuthValue {
  const v = useContext(AuthContext)
  if (!v) throw new Error('useAuth outside AuthProvider')
  return v
}

/** Tabs of the same browser share the refresh cookie: tell the others when this one signs out or changes salon. */
const channel: BroadcastChannel | null = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('salon-auth')

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [endReason, setEndReason] = useState<AuthValue['endReason']>(null)

  useEffect(() => {
    // A visitor who never had a session here (first visit, cookie long gone) isn't told their session "ended".
    let hadSession = false
    const off = onSession((s, reason) => {
      setSession(s)
      setStatus(s ? 'signed-in' : 'signed-out')
      if (!s) setEndReason(hadSession || reason === 'signed-out' ? (reason ?? null) : null)
      else {
        hadSession = true
        setEndReason(null)
        adoptUserLocale(s.user.locale)
      }
    })
    // Start-up: the refresh cookie (if any) tells us who is here.
    refreshSession().catch(() => {
      setStatus((cur) => (cur === 'loading' ? 'signed-out' : cur))
    })
    const onMessage = (e: MessageEvent<{ type: string }>) => {
      // While this tab impersonates, another tab's sign-in, switch or sign-out ends the impersonation properly (stop,
      // clear what was loaded as the member, then the admin's own session or none) rather than swapping it silently.
      if (isImpersonating() && ['signed-out', 'switched', 'signed-in'].includes(e.data?.type)) {
        void endImpersonation(e.data.type === 'signed-out' ? 'signed-out' : 'admin').catch(() => undefined)
        return
      }
      if (e.data?.type === 'signed-out') adoptSession(null, 'signed-out')
      if (e.data?.type === 'switched' || e.data?.type === 'signed-in') void refreshSession().catch(() => undefined)
    }
    channel?.addEventListener('message', onMessage)
    return () => {
      off()
      channel?.removeEventListener('message', onMessage)
    }
  }, [])

  const login = useCallback(async (email: string, password: string): Promise<LoginResult> => {
    const r = await api<Session | { mfaRequired: true; mfaToken: string }>('/auth/login', { body: { email, password }, auth: false })
    if ('mfaRequired' in r) return { mfaToken: r.mfaToken }
    adoptSession(r)
    channel?.postMessage({ type: 'signed-in' })
    return {}
  }, [])

  const verifyMfa = useCallback(async (mfaToken: string, code: string) => {
    adoptSession(await api<Session>('/auth/2fa/verify', { body: { mfaToken, code }, auth: false }))
    channel?.postMessage({ type: 'signed-in' })
  }, [])

  const register = useCallback(async (input: RegisterInput) => {
    adoptSession(await api<Session>('/auth/register', { body: input, auth: false }))
  }, [])

  const acceptInvite = useCallback(async (token: string, body: { name?: string; password?: string }) => {
    adoptSession(await api<Session>(`/invitations/${encodeURIComponent(token)}/accept`, { body }))
  }, [])

  const logout = useCallback(async () => {
    // Signing out while acting as someone stops that first (review fix), so no impersonation is left live.
    if (isImpersonating()) await endImpersonation('signed-out').catch(() => undefined)
    try {
      await api('/auth/logout', { method: 'POST', auth: false })
    } finally {
      adoptSession(null, 'signed-out')
      channel?.postMessage({ type: 'signed-out' })
    }
  }, [])

  const reload = useCallback(() => refreshSession(session?.tenant?.id), [session?.tenant?.id])

  const switchTenant = useCallback(async (tenantId: string) => {
    adoptSession(await api<Session>('/me/switch-tenant', { body: { tenantId } }))
    channel?.postMessage({ type: 'switched' })
  }, [])

  const createTenant = useCallback(async (body: { businessName: string; businessType: string }) => {
    adoptSession(await api<Session>('/tenants', { body }))
  }, [])

  const value = useMemo<AuthValue>(() => {
    const perms = new Set(session?.tenant?.permissions ?? [])
    const mods = new Set(session?.tenant?.modules ?? [])
    return {
      status,
      session,
      endReason,
      login,
      verifyMfa,
      register,
      acceptInvite,
      logout,
      reload,
      switchTenant,
      createTenant,
      can: (p) => perms.has(p),
      hasModule: (m) => mods.has(m),
    }
  }, [status, session, endReason, login, verifyMfa, register, acceptInvite, logout, reload, switchTenant, createTenant])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
