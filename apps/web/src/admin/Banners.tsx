import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { useAuth } from '../app/auth'
import { Icon } from '../components/typed'
import { api, endImpersonation } from '../lib/api'
import { useNow } from '../lib/hooks'
import { type AdminAnnouncement, minutesLeft } from './data'
import './admin.css'

/**
 * Phase 16 (Dev B): the dashboard's two platform banners.
 * - Impersonation: while a platform admin acts as this member, who is really acting, until when, and Stop (the
 *   impersonation ends on the server, the admin's own session comes back, and the panel opens on that salon).
 * - Announcements: the platform's live announcements, as plain text; each user closes their own.
 */
export function ImpersonationBanner() {
  const { t } = useTranslation()
  const { session } = useAuth()
  const navigate = useNavigate()
  const now = useNow(15_000) as number
  const [busy, setBusy] = useState(false)
  const imp = session?.impersonation
  if (!imp || !session) return null
  const tenantId = session.tenant?.id
  const stop = async () => {
    setBusy(true)
    // Stop on the server, clear what was loaded as the member, then the admin's own session (lib/api).
    await endImpersonation().catch(() => null)
    void navigate(tenantId ? `/admin/tenants/${tenantId}` : '/admin', { replace: true })
  }
  return (
    <div className="admin-banner imp" role="alert" data-testid="impersonation-banner">
      <Icon name="eye" size={18} />
      <span>
        {t('admin.banner.impersonating', { name: session.user.name, salon: session.tenant?.name ?? '', admin: imp.by.name || imp.by.email })}{' '}
        <small>{t('admin.banner.left', { count: minutesLeft(imp.expiresAt, now) })}</small>
      </span>
      <button type="button" className="btn sm solid" onClick={() => void stop()} disabled={busy}>
        {t('admin.banner.stop')}
      </button>
    </div>
  )
}

export function AnnouncementBanner() {
  const { t } = useTranslation()
  const { session } = useAuth()
  const qc = useQueryClient()
  const on = !!session && !session.impersonation
  const key = ['announcements', session?.user.id]
  const q = useQuery({ queryKey: key, queryFn: () => api<{ data: AdminAnnouncement[] }>('/announcements'), enabled: on, staleTime: 5 * 60_000, refetchInterval: 10 * 60_000 })
  const dismiss = useMutation({
    mutationFn: (id: string) => api(`/announcements/${id}/dismiss`, { method: 'POST' }),
    onMutate: (id) => qc.setQueryData<{ data: AdminAnnouncement[] }>(key, (d) => (d ? { data: d.data.filter((a) => a.id !== id) } : d)),
  })
  if (!on || !q.data?.data.length) return null
  return (
    <div className="admin-banners">
      {q.data.data.map((a) => (
        <div key={a.id} className="admin-banner ann" role="status" data-testid="announcement-banner">
          <Icon name="bell" size={18} />
          {/* Plain text: React escapes it; never dangerouslySetInnerHTML. */}
          <span>
            <strong>{a.title}</strong> {a.body}
          </span>
          <button type="button" className="icon-btn" aria-label={t('admin.banner.dismiss')} onClick={() => dismiss.mutate(a.id)}>
            <Icon name="close" size={16} />
          </button>
        </div>
      ))}
    </div>
  )
}
