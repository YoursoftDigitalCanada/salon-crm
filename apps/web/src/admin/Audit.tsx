import { type FormEvent, useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'
import { Alert, useErrorText } from '../auth/kit'
import { Card, Empty, PageHead } from '../components/typed'
import { api } from '../lib/api'
import { type AuditFilters, auditPath, type AuditRow, diffText, type Page } from './data'

/**
 * The audit trail across every salon: by salon, by person (who did it, or who was acting as them), by action (an
 * exact name, or a prefix ending in "." such as "admin.") and by days. Newest first, a page at a time.
 */
export default function AuditPage() {
  const { t, i18n } = useTranslation()
  const lang = i18n.resolvedLanguage ?? 'en'
  const errorText = useErrorText()
  const [params] = useSearchParams()
  const [draft, setDraft] = useState<AuditFilters>({ tenantId: params.get('tenantId') ?? '', userId: '', action: '', from: '', to: '' })
  const [filters, setFilters] = useState<AuditFilters>(draft)
  const q = useInfiniteQuery({
    queryKey: ['admin', 'audit', filters],
    queryFn: ({ pageParam }) => api<Page<AuditRow>>(auditPath(filters, pageParam || undefined)),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const rows = q.data?.pages.flatMap((p) => p.data) ?? []
  const when = (iso: string) => new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(iso))
  const set = (k: keyof AuditFilters) => (e: React.ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [k]: e.target.value }))
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setFilters(draft)
  }

  return (
    <>
      <PageHead title={t('admin.audit.title')} sub={t('admin.audit.sub')} />
      <Card className="admin-card">
        <form className="admin-audit-form" onSubmit={submit}>
          <input className="input" aria-label={t('admin.audit.tenantId')} placeholder={t('admin.audit.tenantId')} value={draft.tenantId} onChange={set('tenantId')} />
          <input className="input" aria-label={t('admin.audit.userId')} placeholder={t('admin.audit.userId')} value={draft.userId} onChange={set('userId')} />
          <input className="input" aria-label={t('admin.audit.action')} placeholder={t('admin.audit.actionHint')} value={draft.action} onChange={set('action')} />
          <input className="input" type="date" aria-label={t('admin.audit.from')} value={draft.from} onChange={set('from')} />
          <input className="input" type="date" aria-label={t('admin.audit.to')} value={draft.to} onChange={set('to')} />
          <button type="submit" className="btn accent">
            {t('admin.audit.search')}
          </button>
          {/* Billing records a second paid subscription for a manual refund (Dev A): one click to list them. */}
          <button
            type="button"
            className="btn soft"
            onClick={() => {
              const f = { ...draft, action: 'billing.duplicate_subscription' }
              setDraft(f)
              setFilters(f)
            }}
          >
            {t('admin.audit.duplicates')}
          </button>
        </form>
        {q.isError ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
        {q.isSuccess && !rows.length ? (
          <Empty icon="shield" title={t('admin.audit.none')} />
        ) : (
          <div className="table-wrap">
            <table className="table admin-table" data-testid="admin-audit">
              <thead>
                <tr>
                  <th>{t('admin.audit.when')}</th>
                  <th>{t('admin.audit.action')}</th>
                  <th>{t('admin.tenants.salon')}</th>
                  <th>{t('admin.audit.who')}</th>
                  <th>{t('admin.audit.what')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>{when(r.at)}</td>
                    <td>
                      <code>{r.action}</code>
                    </td>
                    <td>{r.tenant?.name ?? '—'}</td>
                    <td>
                      {r.impersonator ? t('admin.audit.support', { name: r.user?.name || r.user?.email || '' }) : r.user?.name || r.user?.email || '—'}
                      {r.impersonator ? <small className="muted admin-sub">{t('admin.audit.via', { name: r.impersonator.name })}</small> : null}
                    </td>
                    <td className="admin-diff">
                      {r.entity}
                      {r.entityId ? ` ${r.entityId.slice(0, 8)}` : ''} <small className="muted">{diffText(r.diff)}</small>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {q.hasNextPage ? (
          <div className="admin-more">
            <button type="button" className="btn soft" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
              {t('admin.more')}
            </button>
          </div>
        ) : null}
      </Card>
    </>
  )
}
