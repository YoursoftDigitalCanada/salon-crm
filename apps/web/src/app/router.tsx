import { createBrowserRouter } from 'react-router'
import { patternOf, setRoutePattern } from '../lib/sentry'
import { Dashboard, PublicOnly, RequireAuth, RequireSalon, Root } from './gates'
import AcceptInvite from '../auth/AcceptInvite'
import AuthCallback from '../auth/AuthCallback'
import Forgot from '../auth/Forgot'
import Login from '../auth/Login'
import Register from '../auth/Register'
import Reset from '../auth/Reset'
import VerifyEmail from '../auth/VerifyEmail'
import NewSalon from '../onboarding/NewSalon'
import Onboarding from '../onboarding/Onboarding'

export const router = createBrowserRouter([
  {
    element: <Root />,
    children: [
      {
        element: <PublicOnly />,
        children: [
          { path: '/login', element: <Login /> },
          { path: '/register', element: <Register /> },
          { path: '/forgot', element: <Forgot /> },
        ],
      },
      { path: '/reset-password', element: <Reset /> },
      { path: '/verify-email', element: <VerifyEmail /> },
      { path: '/invite', element: <AcceptInvite /> },
      { path: '/auth/callback', element: <AuthCallback /> },
      {
        element: <RequireAuth />,
        children: [
          { path: '/onboarding/new', element: <NewSalon /> },
          { path: '/onboarding', element: <Onboarding /> },
          // Phase 16: the super-admin panel (platform admins only; its own gate). Not inside RequireSalon: an admin
          // needn't belong to a salon.
          { path: '/admin/*', lazy: () => import('../admin/AdminApp').then((m) => ({ Component: m.default })) },
          { element: <RequireSalon />, children: [{ path: '*', element: <Dashboard /> }] },
        ],
      },
    ],
  },
])

// Phase 17 review: error reports name the page by its route pattern (/clients/:id), never the ids in the address.
setRoutePattern(() => patternOf(router.state.matches))
