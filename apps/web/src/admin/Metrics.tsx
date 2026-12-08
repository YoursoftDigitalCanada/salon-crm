import { useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { TENANT_STATUSES } from '@salon/shared'
import { Alert, useErrorText } from '../auth/kit'
import { Card, CardHead, Empty, Icon, PageHead } from '../components/typed'
import { api } from '../lib/api'
import { type AdminMetrics, type AdminUsage, money, monthOf, percent, shiftMonth } from './data'

/**
 * The platform's numbers for one month (UTC). Definitions: apps/api/src/modules/admin/metrics.service.ts and
 * usage.service.ts. Money stays in its own currency: one line per currency, never added together.
 */
export default function MetricsPage() {
  const { t, i18n } = useTranslation()
  const lang = i18n.resolvedLanguage ?? 'en'
  const errorText = useErrorText()
  const navigate = useNavigate()
  const [month, setMonth] = useState(monthOf())
  const m = useQuery({ queryKey: ['admin', 'metrics', month], queryFn: () => api<AdminMetrics>(`/admin/metrics?month=${month}`) })
  // A page of salons at a time (most AI minutes first); the totals are always the whole month's.
  const u = useInfiniteQuery({
    queryKey: ['admin', 'usage', month],
    queryFn: ({ pageParam }) => api<AdminUsage>(`/admin/usage?month=${month}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const usage = u.data?.pages[0]
  const usageRows = u.data?.pages.flatMap((p) => p.data) ?? []
  const isThisMonth = month >= monthOf()
  const d = m.data

  return (
    <>
      <PageHead title={t('admin.metrics.title')} sub={t('admin.metrics.sub')}>
        <div className="admin-month">
          <button type="button" className="icon-btn" aria-label={t('admin.metrics.prev')} onClick={() => setMonth(shiftMonth(month, -1))}>
            <Icon name="chevLeft" size={18} />
          </button>
          <strong data-testid="admin-month">
            {month} {isThisMonth ? <small className="muted">{t('admin.metrics.soFar')}</small> : null}
          </strong>
          {/* No month after this one: nothing has happened in it (the API says MONTH_IN_FUTURE). */}
          <button type="button" className="icon-btn" aria-label={t('admin.metrics.next')} disabled={isThisMonth} onClick={() => setMonth(shiftMonth(month, 1))}>
            <Icon name="chevRight" size={18} />
          </button>
        </div>
      </PageHead>
      {m.isError ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
      {d ? (
        <div className="admin-kpis" data-testid="admin-kpis">
          <Card className="admin-card admin-kpi">
            <span className="muted">{t('admin.metrics.mrr')}</span>
            {d.mrr.length ? (
              d.mrr.map((x) => (
                <strong key={x.currency}>
                  {money(x.amount, x.currency, lang)} <small className="muted">{t('admin.metrics.subs', { count: x.subscriptions })}</small>
                </strong>
              ))
            ) : (
              <strong>—</strong>
            )}
            <small className="muted">{t('admin.metrics.mrrHint')}</small>
            <small className="muted" data-testid="mrr-addons-note">
              {t('admin.metrics.addonsIn')}
            </small>
          </Card>
          <Card className="admin-card admin-kpi">
            <span className="muted">{t('admin.metrics.churn')}</span>
            <strong>{percent(d.churn.rate, lang)}</strong>
            <small className="muted">{t('admin.metrics.churnHint', { cancelled: d.churn.cancelled, paying: d.churn.payingAtStart })}</small>
            <small className="muted">{t('admin.metrics.churnNote')}</small>
          </Card>
          <Card className="admin-card admin-kpi">
            <span className="muted">{t('admin.metrics.trials')}</span>
            <strong>{percent(d.trials.rate, lang)}</strong>
            <small className="muted">{t('admin.metrics.trialsHint', { converted: d.trials.converted, ended: d.trials.ended })}</small>
            <small className="muted">{t('admin.metrics.trialsNote')}</small>
          </Card>
          <Card className="admin-card admin-kpi">
            <span className="muted">{t('admin.metrics.signups')}</span>
            <strong>{d.signups.toLocaleString(lang)}</strong>
            <small className="muted">{t('admin.metrics.newPaying', { count: d.newPaying })}</small>
          </Card>
          <Card className="admin-card admin-kpi">
            <span className="muted">{t('admin.metrics.byStatus')}</span>
            <ul className="admin-facts">
              {TENANT_STATUSES.map((s) => (
                <li key={s}>
                  {t(`admin.status.${s}`)}: {d.salonsByStatus[s] ?? 0}
                </li>
              ))}
            </ul>
          </Card>
        </div>
      ) : null}

      <Card className="admin-card">
        <CardHead title={t('admin.usage.title')} sub={t('admin.usage.sub')} />
        {/* Two different counts side by side: what the AI talked, and what billing charges against the plan. */}
        <p className="muted admin-note" data-testid="usage-count-note">
          {t('admin.usage.countNote')}
        </p>
        {u.isError ? <Alert tone="error">{errorText(u.error)}</Alert> : null}
        {usage && !usageRows.length ? <Empty icon="phone" title={t('admin.usage.none')} /> : null}
        {usageRows.length ? (
          <div className="table-wrap">
            <table className="table admin-table" data-testid="admin-usage">
              <thead>
                <tr>
                  <th>{t('admin.tenants.salon')}</th>
                  <th>{t('admin.usage.aiMinutes')}</th>
                  <th>{t('admin.usage.aiCalls')}</th>
                  <th title={t('admin.usage.billedHint')}>{t('admin.usage.billedAi')}</th>
                  <th>{t('admin.usage.waCharged')}</th>
                  <th>{t('admin.usage.waFree')}</th>
                  <th>{t('admin.usage.waCost')}</th>
                </tr>
              </thead>
              <tbody>
                {usageRows.map((r) => (
                  <tr key={r.tenant.id} className="click" onClick={() => void navigate(`/admin/tenants/${r.tenant.id}`)}>
                    <td>{r.tenant.name}</td>
                    <td>{r.voice.minutes.toLocaleString(lang)}</td>
                    <td>{r.voice.calls.toLocaleString(lang)}</td>
                    <td>{r.billed ? r.billed.aiMinutes.toLocaleString(lang) : '—'}</td>
                    <td>{r.whatsapp.chargedMessages.toLocaleString(lang)}</td>
                    <td>{r.whatsapp.freeMessages.toLocaleString(lang)}</td>
                    <td>{r.whatsapp.charges.length ? r.whatsapp.charges.map((c) => money(c.amount, c.currency, lang)).join(' · ') : '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th>{t('admin.usage.total')}</th>
                  <th>{usage!.totals.voice.minutes.toLocaleString(lang)}</th>
                  <th>{usage!.totals.voice.calls.toLocaleString(lang)}</th>
                  <th>{usage!.totals.billed.aiMinutes.toLocaleString(lang)}</th>
                  <th>{usage!.totals.whatsapp.chargedMessages.toLocaleString(lang)}</th>
                  <th>{usage!.totals.whatsapp.freeMessages.toLocaleString(lang)}</th>
                  <th>{usage!.totals.whatsapp.charges.map((c) => money(c.amount, c.currency, lang)).join(' · ') || '—'}</th>
                </tr>
              </tfoot>
            </table>
            {u.hasNextPage ? (
              <div className="admin-more">
                <button type="button" className="btn soft" disabled={u.isFetchingNextPage} onClick={() => void u.fetchNextPage()}>
                  {t('admin.more')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>
    </>
  )
}
