import { QueryClientProvider } from '@tanstack/react-query'
import { Navigate, Outlet, useLocation, useSearchParams } from 'react-router'
import { PAGE_IDS } from './nav'
import { AuthProvider, useAuth } from './auth'
import { queryClient } from './query'
import { RealtimeProvider } from './realtime'
import App from '../App.jsx'
import { Splash } from '../auth/kit'
import { safeReturnTo } from '../auth/safe'

export function Root() {
  const { hash } = useLocation()
  // Links from the old hash-routed dashboard (#/contacts) keep working.
  if (hash.startsWith('#/')) return <Navigate to={safeReturnTo(hash.slice(1))} replace />
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <RealtimeProvider>
          <Outlet />
        </RealtimeProvider>
      </AuthProvider>
    </QueryClientProvider>
  )
}

/** Signed-in only; everyone else goes to /login and comes back afterwards. */
export function RequireAuth() {
  const { status } = useAuth()
  const loc = useLocation()
  if (status === 'loading') return <Splash />
  if (status === 'signed-out') return <Navigate to={`/login?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`} replace />
  return <Outlet />
}

/** Sign-in pages: a signed-in visitor goes straight on. */
export function PublicOnly() {
  const { status } = useAuth()
  const [params] = useSearchParams()
  if (status === 'loading') return <Splash />
  if (status === 'signed-in') return <Navigate to={safeReturnTo(params.get('returnTo'))} replace />
  return <Outlet />
}

/** The dashboard needs a salon; an owner or manager finishes the setup wizard first. */
export function RequireSalon() {
  const { session, can } = useAuth()
  const tenant = session?.tenant
  // Phase 16: a platform admin with no salon of their own goes to the super-admin panel.
  if (!tenant && session?.user.isPlatformAdmin && !session.impersonation) return <Navigate to="/admin" replace />
  if (!tenant) return <Navigate to="/onboarding/new" replace />
  if (!tenant.onboarded && can('settings.manage')) return <Navigate to="/onboarding" replace />
  return <Outlet />
}

export function Dashboard() {
  const { pathname } = useLocation()
  const page = pathname.split('/')[1]
  if (page && !PAGE_IDS.includes(page)) return <Navigate to="/" replace />
  return <App />
}
