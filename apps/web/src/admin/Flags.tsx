import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { Alert, useErrorText } from '../auth/kit'
import { Card, CardHead, Empty, PageHead } from '../components/typed'
import { api } from '../lib/api'
import type { FlagOverview } from './data'

/** Feature flags per salon: the catalogue, and which salons have each one on (switched on a salon's own page). */
export default function FlagsPage() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['admin', 'flags'], queryFn: () => api<{ data: FlagOverview[] }>('/admin/flags') })
  return (
    <>
      <PageHead title={t('admin.flags.title')} sub={t('admin.flags.pageSub')} />
      {q.isError ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {(q.data?.data ?? []).map((f) => (
        <Card key={f.key} className="admin-card" data-testid={`flag-${f.key}`}>
          <CardHead title={f.label} sub={`${f.key} · ${f.description}`} />
          {f.tenants.length ? (
            <ul className="admin-list">
              {f.tenants.map((x) => (
                <li key={x.id}>
                  <button type="button" className="link" onClick={() => void navigate(`/admin/tenants/${x.id}`)}>
                    {x.name}
                  </button>
                  <small className="muted">{x.slug}</small>
                </li>
              ))}
            </ul>
          ) : (
            <Empty icon="flag" title={t('admin.flags.noSalons')} />
          )}
        </Card>
      ))}
    </>
  )
}
