import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { DeletedTenant } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, CardHead, Icon } from '../../components/typed'
import { api } from '../../lib/api'

const DELETED_KEY = ['me', 'deleted-tenants'] as const

/**
 * Phase 17 review (item 7): the salons this person deleted and can still restore, with the last day for each (the
 * server's TENANT_PURGE_DAYS, never a number of our own). Shown on "Create your salon" (an owner whose only salon is
 * deleted lands there) and in Settings → Your data. Nothing is shown when there is none.
 */
export default function DeletedSalons({ onRestored }: { onRestored?: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const { switchTenant } = useAuth()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: DELETED_KEY, queryFn: () => api<{ data: DeletedTenant[]; purgeDays: number }>('/me/deleted-tenants') })
  const restore = useMutation({
    mutationFn: async (id: string) => {
      await api(`/me/tenants/${id}/restore`, { method: 'POST' })
      await switchTenant(id)
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: DELETED_KEY })
      onRestored?.()
    },
  })
  if (!q.data?.data.length) return null
  const date = (iso: string) => new Date(iso).toLocaleDateString(i18n.language, { dateStyle: 'medium' })
  return (
    <Card className="st-card" d={200}>
      <CardHead title={t('settings.data.deletedSalonsTitle')} sub={t('settings.data.deletedSalonsSub')} />
      {restore.error ? <Alert tone="error">{errorText(restore.error)}</Alert> : null}
      <ul className="st-list" aria-label={t('settings.data.deletedSalonsTitle')}>
        {q.data.data.map((s) => (
          <li key={s.id} className="st-row">
            <span className="st-row-ic">
              <Icon name="trash" size={18} />
            </span>
            <div>
              <strong>{s.name}</strong>
              <small>{t('settings.data.restoreUntil', { date: date(s.restoreUntil) })}</small>
            </div>
            <div className="st-actions">
              <button type="button" className="btn ghost sm" disabled={restore.isPending} onClick={() => restore.mutate(s.id)}>
                {t('settings.data.restore')}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  )
}
