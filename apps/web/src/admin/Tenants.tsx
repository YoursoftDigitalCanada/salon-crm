import { useEffect, useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { TENANT_STATUSES } from '@salon/shared'
import { Alert, useErrorText } from '../auth/kit'
import { Card, Chip, Empty, PageHead, SearchInput, Select } from '../components/typed'
import { api } from '../lib/api'
import { type AdminTenant, type Page, TENANT_STATUS_TONE, tenantsPath } from './data'

/** Every salon: search by name, address (slug), owner email or phone; filter by status; newest first, a page at a time. */
export default function TenantsPage() {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [term, setTerm] = useState('')
  const [status, setStatus] = useState('')
  useEffect(() => {
    const id = window.setTimeout(() => setTerm(q), 300)
    return () => window.clearTimeout(id)
  }, [q])

  const list = useInfiniteQuery({
    queryKey: ['admin', 'tenants', term, status],
    queryFn: ({ pageParam }) => api<Page<AdminTenant>>(tenantsPath({ q: term, status }, pageParam || undefined)),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const rows = list.data?.pages.flatMap((p) => p.data) ?? []
  const date = (iso: string | null) => (iso ? new Intl.DateTimeFormat(i18n.resolvedLanguage, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso)) : '—')

  return (
    <>
      <PageHead title={t('admin.tenants.title')} sub={t('admin.tenants.sub')} />
      <Card className="admin-card">
        <div className="admin-filters">
          <SearchInput value={q} onChange={setQ} placeholder={t('admin.tenants.search')} />
          <Select
            label={t('admin.tenants.status')}
            icon="filter"
            value={status}
            onChange={setStatus}
            options={[{ value: '', label: t('admin.tenants.anyStatus') }, ...TENANT_STATUSES.map((s) => ({ value: s, label: t(`admin.status.${s}`) }))]}
          />
        </div>
        {list.isError ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {list.isSuccess && !rows.length ? (
          <Empty icon="building" title={t('admin.tenants.none')} />
        ) : (
          <div className="table-wrap">
            <table className="table admin-table" data-testid="admin-tenants">
              <thead>
                <tr>
                  <th>{t('admin.tenants.salon')}</th>
                  <th>{t('admin.tenants.owner')}</th>
                  <th>{t('admin.tenants.plan')}</th>
                  <th>{t('admin.tenants.status')}</th>
                  <th>{t('admin.tenants.trialEnds')}</th>
                  <th>{t('admin.tenants.members')}</th>
                  <th>{t('admin.tenants.created')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.id} className="click" style={{ '--i': Math.min(i, 12) } as React.CSSProperties} onClick={() => void navigate(`/admin/tenants/${r.id}`)}>
                    <td>
                      <a
                        href={`/admin/tenants/${r.id}`}
                        onClick={(e) => {
                          e.preventDefault()
                          void navigate(`/admin/tenants/${r.id}`)
                        }}
                      >
                        <strong>{r.name}</strong>
                      </a>
                      <small className="muted admin-sub">{r.slug}</small>
                    </td>
                    <td>
                      {r.owner ? (
                        <>
                          {r.owner.name}
                          <small className="muted admin-sub">{r.owner.email}</small>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>{r.plan?.name ?? '—'}</td>
                    <td>
                      <Chip tone={TENANT_STATUS_TONE[r.status] ?? 'muted'} dot>
                        {t(`admin.status.${r.status}`, { defaultValue: r.status })}
                      </Chip>
                    </td>
                    <td>{date(r.trialEndsAt)}</td>
                    <td>{r.members}</td>
                    <td>{date(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.hasNextPage ? (
          <div className="admin-more">
            <button type="button" className="btn soft" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {t('admin.more')}
            </button>
          </div>
        ) : null}
      </Card>
    </>
  )
}
