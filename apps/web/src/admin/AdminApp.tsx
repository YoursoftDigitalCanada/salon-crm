import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Navigate, NavLink, Route, Routes, useNavigate } from 'react-router'
import { useAuth } from '../app/auth'
import { Splash } from '../auth/kit'
import { BrandMark, Icon } from '../components/typed'
import { api, ApiError } from '../lib/api'
import { ADMIN_TABS } from './data'
import AnnouncementsPage from './Announcements'
import AuditPage from './Audit'
import FlagsPage from './Flags'
import MetricsPage from './Metrics'
import PlansPage from './Plans'
import TenantDetailPage from './TenantDetail'
import TenantsPage from './Tenants'
import AdminTwoFactor from './TwoFactor'
import './admin.css'

/**
 * Phase 16 (Dev B): the super-admin panel (PLAN.md §2 screens "Super-admin: tenants, plans, metrics, announcements",
 * §6 Admin row). Its own frame in the theme's look (the salon dashboard's shell needs a salon). Only platform admins
 * get here: the session says so and GET /admin/me confirms it (anyone else: 404 there, and back to the dashboard
 * here). Someone acting as a member (impersonating) can't open it either.
 */
export default function AdminApp() {
  const { t } = useTranslation()
  const { session, logout } = useAuth()
  const navigate = useNavigate()
  const allowed = !!session?.user.isPlatformAdmin && !session.impersonation
  const me = useQuery({ queryKey: ['admin', 'me'], queryFn: () => api<{ platformAdmin: boolean }>('/admin/me'), enabled: allowed, retry: false, staleTime: 60_000 })

  if (!allowed) return <Navigate to="/" replace />
  if (me.isPending) return <Splash />
  // A platform admin without 2FA: the panel shows how to turn it on (the API refuses every admin route until then).
  if (me.error instanceof ApiError && me.error.code === 'ADMIN_2FA_REQUIRED') return <AdminTwoFactor onSignOut={() => void logout()} />
  if (me.isError || !me.data?.platformAdmin) return <Navigate to="/" replace />

  return (
    <div className="app">
      <div className="shell admin-shell">
        <div className="content">
          <header className="topbar admin-top">
            <button type="button" className="admin-brand" onClick={() => void navigate('/admin/tenants')} aria-label={t('admin.title')}>
              <BrandMark size={40} />
              <span>
                <strong>{t('admin.title')}</strong>
                <small>{session.user.email}</small>
              </span>
            </button>
            <nav className="tabs" aria-label={t('admin.sections')}>
              {ADMIN_TABS.map((tab, i) => (
                <NavLink key={tab.id} to={`/admin/${tab.id}`} className={({ isActive }) => `tab${isActive ? ' on' : ''}`} style={{ '--i': i } as React.CSSProperties}>
                  <Icon name={tab.icon} size={18} />
                  <span className="lbl-txt">{t(`admin.tabs.${tab.id}`)}</span>
                </NavLink>
              ))}
            </nav>
            <div className="top-actions">
              {session.tenant ? (
                <button type="button" className="btn ghost sm" onClick={() => void navigate('/')}>
                  <Icon name="home" size={16} /> {t('admin.toDashboard')}
                </button>
              ) : null}
              <button type="button" className="btn ghost sm" onClick={() => void logout()}>
                <Icon name="logout" size={16} /> {t('admin.signOut')}
              </button>
            </div>
          </header>
          <main className="main quick settled admin-main">
            <Routes>
              <Route index element={<Navigate to="tenants" replace />} />
              <Route path="tenants" element={<TenantsPage />} />
              <Route path="tenants/:id" element={<TenantDetailPage />} />
              <Route path="plans" element={<PlansPage />} />
              <Route path="metrics" element={<MetricsPage />} />
              <Route path="announcements" element={<AnnouncementsPage />} />
              <Route path="flags" element={<FlagsPage />} />
              <Route path="audit" element={<AuditPage />} />
              <Route path="*" element={<Navigate to="tenants" replace />} />
            </Routes>
          </main>
        </div>
      </div>
    </div>
  )
}
