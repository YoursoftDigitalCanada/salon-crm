import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import Icon from '../../components/Icon'
import { Card, CardHead, Chip, Modal } from '../../components/ui'
import { Bars } from '../../components/Charts'
import { useAuth } from '../../app/auth'
import { useApp } from '../../app/store'
import { Alert, useErrorText } from '../../auth/kit'
import { api } from '../../lib/api'
import { ExportMenu, Pending, ReportTable, StaffBoard } from './Parts'
import { useFmt, useReport } from './hooks'
import { amount, changedTargets, daysIn, reportOn, revenueEmpty, targetOk } from './report'
import { cx } from '../../lib/format'

function useCtx(range, branchId) {
  const { t } = useTranslation()
  const { hasModule } = useAuth()
  const f = useFmt()
  return {
    t,
    f,
    params: { ...range, branchId },
    on: (k) => reportOn(k, hasModule),
    sub: t('analytics.rangeLabel', { from: f.day(range.from), to: f.day(range.to), count: daysIn(range) }),
  }
}

/** A card with a report's export menu. */
function ReportCard({ title, sub, kind, params, d = 0, children, actions }) {
  const { t } = useTranslation()
  return (
    <Card className="an-card" d={d} aria-label={title}>
      <CardHead title={title} sub={sub}>
        {actions}
        {kind ? <ExportMenu kind={kind} params={params} label={t('analytics.exportOf', { report: title })} /> : null}
      </CardHead>
      {children}
    </Card>
  )
}

/** Small figures in a row (the theme's revenue summary strip). */
function Figures({ items }) {
  return (
    <div className="an-rev-sum">
      {items.map((x) => (
        <div key={x.label}>
          <small>{x.label}</small>
          <strong data-testid={x.testId}>{x.value}</strong>
        </div>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ sales */

export function Sales({ range, branchId }) {
  const { t, f, params, sub } = useCtx(range, branchId)
  const rev = useReport('revenue', params)
  const services = useReport('services', params)
  const products = useReport('products', params)
  const itemCols = (nameKey) => [
    { key: 'name', label: t(nameKey), render: (r) => r.name || t('analytics.unnamed') },
    { key: 'category', label: t('analytics.sales.category'), render: (r) => r.category ?? '—' },
    { key: 'qty', label: t('analytics.sales.qty'), num: true, render: (r) => f.dec(r.qty - r.refundedQty) },
    { key: 'net', label: t('analytics.sales.net'), num: true, render: (r) => f.money(r.net) },
    { key: 'share', label: t('analytics.sales.share'), num: true, render: (r) => f.pct(r.share) },
  ]
  return (
    <>
      <ReportCard title={t('analytics.sales.revenue')} sub={sub} kind="revenue" params={params} d={120}>
        <Pending q={rev} empty={revenueEmpty} emptyTitle={t('analytics.revenue.empty')} icon="dollar">
          {(d) => (
            <>
              <Figures
                items={[
                  { label: t('analytics.revenue.sold'), value: f.money(d.totals.gross) },
                  { label: t('analytics.revenue.refunds'), value: f.money(d.totals.refunds) },
                  { label: t('analytics.revenue.total'), value: f.money(d.totals.revenue), testId: 'sales-net' },
                  { label: t('analytics.revenue.beforeTax'), value: f.money(d.totals.revenueBeforeTax) },
                  { label: t('analytics.revenue.tax'), value: f.money(d.totals.tax) },
                  { label: t('analytics.revenue.tips'), value: f.money(d.totals.tips) },
                  { label: t('analytics.revenue.moneyTaken'), value: d.totals.taken ? f.money(d.totals.taken.net) : '—', testId: 'sales-taken' },
                  { label: t('analytics.revenue.creditSold'), value: f.money(d.totals.credit.sold) },
                ]}
              />
              <p className="field-hint an-note">{t('analytics.revenue.definition')}</p>
              <div className="an-row r2">
                <ReportTable
                  label={t('analytics.sales.byType')}
                  rows={d.byType}
                  rowKey={(r) => r.type}
                  columns={[
                    {
                      key: 'type',
                      label: t('analytics.sales.type'),
                      render: (r) => (
                        <>
                          {t(`analytics.types.${r.type}`, { defaultValue: r.type })} {r.inRevenue ? null : <Chip tone="muted">{t('analytics.sales.notRevenue')}</Chip>}
                        </>
                      ),
                    },
                    { key: 'gross', label: t('analytics.revenue.sold'), num: true, render: (r) => f.money(r.gross) },
                    { key: 'refunds', label: t('analytics.revenue.refunds'), num: true, render: (r) => f.money(r.refunds) },
                    { key: 'net', label: t('analytics.sales.net'), num: true, render: (r) => f.money(r.net) },
                  ]}
                />
                <ReportTable
                  label={t('analytics.sales.byBranch')}
                  rows={d.byBranch}
                  rowKey={(r) => r.branchId}
                  columns={[
                    { key: 'name', label: t('analytics.branch'), render: (r) => r.name ?? '—' },
                    { key: 'sales', label: t('analytics.kpi.sales'), num: true, render: (r) => (r.sales === null ? '—' : f.int(r.sales)) },
                    { key: 'revenue', label: t('analytics.revenue.net'), num: true, render: (r) => f.money(r.revenue) },
                  ]}
                />
              </div>
            </>
          )}
        </Pending>
      </ReportCard>
      <div className="an-row r3">
        <ReportCard title={t('analytics.sales.services')} sub={sub} kind="services" params={params} d={200}>
          <Pending q={services} empty={(d) => !d.data.length} emptyTitle={t('analytics.sales.noServices')} icon="sparkle">
            {(d) => <ReportTable label={t('analytics.sales.services')} rows={d.data} rowKey={(r, i) => r.serviceId ?? `x${i}`} columns={itemCols('analytics.sales.service')} testId="service-row" />}
          </Pending>
        </ReportCard>
        <ReportCard title={t('analytics.sales.products')} sub={sub} kind="products" params={params} d={260}>
          <Pending q={products} empty={(d) => !d.data.length} emptyTitle={t('analytics.sales.noProducts')} icon="tag">
            {(d) => <ReportTable label={t('analytics.sales.products')} rows={d.data} rowKey={(r, i) => r.productId ?? `x${i}`} columns={itemCols('analytics.sales.product')} />}
          </Pending>
        </ReportCard>
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ team */

export function Team({ range, branchId }) {
  const { t, f, params, sub } = useCtx(range, branchId)
  const { can } = useAuth()
  const staff = useReport('staff', params)
  const noShows = useReport('no-shows', params)
  const [editing, setEditing] = useState(false)
  const hours = (min) => f.dec(Math.round((min / 60) * 10) / 10)
  return (
    <>
      <ReportCard
        title={t('analytics.staff.board')}
        sub={sub}
        kind="staff"
        params={params}
        d={120}
        actions={
          can('settings.manage') && staff.data?.data.length ? (
            <button type="button" className="btn soft sm" onClick={() => setEditing(true)}>
              <Icon name="target" size={15} /> {t('analytics.targets.edit')}
            </button>
          ) : null
        }
      >
        <Pending q={staff} empty={(d) => !d.data.length} emptyTitle={t('analytics.staff.empty')} icon="users">
          {(d) => (
            <>
              <Figures
                items={[
                  { label: t('analytics.staff.utilisation'), value: f.pct(d.totals.utilisation), testId: 'team-utilisation' },
                  { label: t('analytics.staff.booked'), value: t('analytics.staff.hours', { hours: hours(d.totals.bookedMinutes) }) },
                  { label: t('analytics.staff.working'), value: t('analytics.staff.hours', { hours: hours(d.totals.workingMinutes) }) },
                  { label: t('analytics.staff.attainment'), value: d.totals.attainment === null ? '—' : f.pct(d.totals.attainment, 0) },
                ]}
              />
              <StaffBoard rows={d.data} />
            </>
          )}
        </Pending>
      </ReportCard>
      <ReportCard title={t('analytics.noShows.title')} sub={sub} kind="no-shows" params={params} d={200}>
        <Pending q={noShows} empty={(d) => !d.totals.appointments} emptyTitle={t('analytics.noShows.empty')} icon="calendar">
          {(d) => (
            <>
              <Figures
                items={[
                  { label: t('analytics.noShows.appointments'), value: f.int(d.totals.appointments) },
                  { label: t('analytics.noShows.noShows'), value: f.int(d.totals.noShows) },
                  { label: t('analytics.noShows.rate'), value: f.pct(d.totals.rate), testId: 'no-show-rate' },
                  { label: t('analytics.noShows.cancelled'), value: f.int(d.totals.cancelled) },
                ]}
              />
              {d.byStaff.length ? (
                <ReportTable
                  label={t('analytics.noShows.byStaff')}
                  rows={d.byStaff}
                  rowKey={(r) => r.staffId}
                  columns={[
                    { key: 'name', label: t('analytics.staff.stylist'), render: (r) => r.name ?? '—' },
                    { key: 'appointments', label: t('analytics.noShows.appointments'), num: true, render: (r) => f.int(r.appointments) },
                    { key: 'noShows', label: t('analytics.noShows.noShows'), num: true, render: (r) => f.int(r.noShows) },
                    { key: 'rate', label: t('analytics.noShows.rate'), num: true, render: (r) => f.pct(r.rate) },
                  ]}
                />
              ) : null}
            </>
          )}
        </Pending>
      </ReportCard>
      {editing && staff.data ? <TargetsModal rows={staff.data.data.filter((r) => r.active)} onClose={() => setEditing(false)} /> : null}
    </>
  )
}

/**
 * Stylists' monthly sales targets (before tax): PUT /reports/staff/targets; an empty box clears a target. Only active
 * stylists are listed and only the boxes changed are sent; one removed meanwhile is skipped by the API (and said so).
 */
function TargetsModal({ rows, onClose }) {
  const { t } = useTranslation()
  const { toast } = useApp()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [values, setValues] = useState(() => Object.fromEntries(rows.map((r) => [r.staffId, r.monthlyTarget ?? ''])))
  const bad = Object.entries(values).filter(([, v]) => !targetOk(v))
  const changed = changedTargets(rows, values)
  const save = useMutation({
    mutationFn: () => api('/reports/staff/targets', { method: 'PUT', body: { targets: changed } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['reports'] })
      const skipped = r?.skipped?.length ?? 0
      toast({ title: t('analytics.targets.saved'), body: skipped ? t('analytics.targets.skipped', { count: skipped }) : undefined, icon: 'checkCircle', tone: 'success' })
      onClose()
    },
  })
  return (
    <Modal
      open
      onClose={onClose}
      title={t('analytics.targets.title')}
      sub={t('analytics.targets.sub')}
      icon="target"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('analytics.targets.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={save.isPending || bad.length > 0 || !changed.length} onClick={() => save.mutate()}>
            {t('analytics.targets.save')}
          </button>
        </>
      }
    >
      {save.error ? <Alert tone="error">{errorText(save.error)}</Alert> : null}
      <div className="an-targets">
        {rows.map((r) => (
          <label key={r.staffId} className="field">
            <span className="field-label">{r.name}</span>
            <input
              className={`input${bad.some(([id]) => id === r.staffId) ? ' invalid' : ''}`}
              inputMode="decimal"
              placeholder={t('analytics.targets.none')}
              value={values[r.staffId] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [r.staffId]: e.target.value }))}
            />
          </label>
        ))}
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------------------ clients */

export function Clients({ range, branchId }) {
  const { t, f, params, sub, on } = useCtx(range, branchId)
  const clients = useReport('clients', params, on('clients'))
  const ret = useReport('retention', params, on('retention'))
  return (
    <>
      {on('clients') ? (
        <ReportCard title={t('analytics.clients.title')} sub={sub} kind="clients" params={params} d={120}>
          <Pending q={clients} empty={(d) => !d.range.activeClients && !d.lifetime.clients && !d.range.newClients} emptyTitle={t('analytics.clients.empty')} icon="users">
            {(d) => (
              <>
                <Figures
                  items={[
                    { label: t('analytics.clients.active'), value: f.int(d.range.activeClients), testId: 'clients-active' },
                    { label: t('analytics.clients.new'), value: f.int(d.range.newClients) },
                    { label: t('analytics.clients.returning'), value: f.int(d.range.returningClients) },
                    { label: t('analytics.clients.spendPer'), value: d.range.spendPerClient === null ? '—' : f.money(d.range.spendPerClient) },
                  ]}
                />
                <Figures
                  items={[
                    { label: t('analytics.clients.ltv'), value: d.lifetime.avgValue === null ? '—' : f.money(d.lifetime.avgValue) },
                    { label: t('analytics.clients.avgVisits'), value: d.lifetime.avgVisits === null ? '—' : f.dec(d.lifetime.avgVisits) },
                    { label: t('analytics.clients.gap'), value: d.lifetime.avgDaysBetweenVisits === null ? '—' : t('analytics.clients.days', { count: Math.round(d.lifetime.avgDaysBetweenVisits) }) },
                    { label: t('analytics.clients.repeat'), value: f.pct(d.lifetime.repeatRate) },
                  ]}
                />
                <p className={cx('field-hint an-note', d.lifetime.stale && 'warn')} data-testid="lifetime-as-of" role={d.lifetime.stale ? 'alert' : undefined}>
                  {d.lifetime.asOf ? t(d.lifetime.stale ? 'analytics.clients.updatedStale' : 'analytics.clients.updated', { at: new Date(d.lifetime.asOf).toLocaleString() }) : t('analytics.clients.notYet')}
                </p>
                <div className="an-row r3">
                  <div>
                    <h4 className="an-subhead">{t('analytics.clients.frequency')}</h4>
                    <Bars data={d.lifetime.frequency.map((b) => ({ label: b.visits, v: b.clients }))} height={200} format={(v) => f.int(v)} />
                  </div>
                  {d.lifetime.top.length ? (
                    <ReportTable
                      label={t('analytics.clients.top')}
                      rows={d.lifetime.top}
                      rowKey={(r) => r.clientId}
                      columns={[
                        { key: 'name', label: t('analytics.clients.client'), render: (r) => r.name || '—' },
                        { key: 'visits', label: t('analytics.clients.visits'), num: true, render: (r) => f.int(r.visits) },
                        { key: 'spent', label: t('analytics.clients.spent'), num: true, render: (r) => f.money(r.spent) },
                      ]}
                    />
                  ) : null}
                </div>
              </>
            )}
          </Pending>
        </ReportCard>
      ) : null}
      {on('retention') ? (
        <ReportCard title={t('analytics.retention.title')} sub={sub} kind="retention" params={params} d={200}>
          <Pending q={ret} empty={(d) => !d.rebooking.visits && !d.retention.previousClients && !d.newClients.clients} emptyTitle={t('analytics.retention.empty')} icon="refresh">
            {(d) => (
              <Figures
                items={[
                  { label: t('analytics.retention.rebooking'), value: f.pct(d.rebooking.rate), testId: 'rebooking-rate' },
                  { label: t('analytics.retention.retention'), value: f.pct(d.retention.rate) },
                  { label: t('analytics.retention.newBack'), value: f.pct(d.newClients.rate) },
                  { label: t('analytics.retention.visits'), value: f.int(d.rebooking.visits) },
                ]}
              />
            )}
          </Pending>
        </ReportCard>
      ) : null}
    </>
  )
}

/* ------------------------------------------------------------------ marketing */

export function Marketing({ range, branchId }) {
  const { t, f, params, sub, on } = useCtx(range, branchId)
  const leads = useReport('leads', params, on('leads'))
  const campaigns = useReport('campaigns', params, on('campaigns'))
  const csat = useReport('csat', params)
  return (
    <>
      <ReportCard title={t('analytics.csat.title')} sub={sub} kind="csat" params={params} d={120}>
        <Pending q={csat} empty={(d) => !d.totals.reviews} emptyTitle={t('analytics.csat.empty')} icon="star">
          {(d) => (
            <>
              <Figures
                items={[
                  { label: t('analytics.csat.score'), value: f.pct(d.totals.csat), testId: 'csat-score' },
                  { label: t('analytics.csat.average'), value: d.totals.average === null ? '—' : f.dec(d.totals.average) },
                  { label: t('analytics.csat.reviews'), value: f.int(d.totals.reviews) },
                ]}
              />
              <Bars data={d.distribution.map((x) => ({ label: `${x.rating}★`, v: x.reviews }))} height={180} format={(v) => f.int(v)} highlight={0} />
            </>
          )}
        </Pending>
      </ReportCard>
      {on('campaigns') ? (
        <ReportCard title={t('analytics.campaigns.title')} sub={sub} kind="campaigns" params={params} d={200}>
          <Pending q={campaigns} empty={(d) => !d.data.length} emptyTitle={t('analytics.campaigns.empty')} icon="send">
            {(d) => (
              <>
                <p className="field-hint an-note">
                  {t('analytics.campaigns.window', { count: d.windowDays })} {t('analytics.campaigns.recent', { count: d.windowDays })} {d.salonWide ? t('analytics.campaigns.salonWide') : null}
                </p>
                <ReportTable
                  label={t('analytics.campaigns.title')}
                  rows={d.data}
                  rowKey={(r) => r.campaignId}
                  columns={[
                    { key: 'name', label: t('analytics.campaigns.name'), render: (r) => (r.deleted ? <Chip tone="muted">{r.name}</Chip> : r.name) },
                    { key: 'sent', label: t('analytics.campaigns.sent'), num: true, render: (r) => f.int(r.sent) },
                    { key: 'openRate', label: t('analytics.campaigns.opened'), num: true, render: (r) => f.pct(r.openRate) },
                    { key: 'bookings', label: t('analytics.campaigns.bookings'), num: true, render: (r) => f.int(r.bookings) },
                    { key: 'revenue', label: t('analytics.campaigns.revenue'), num: true, render: (r) => f.money(r.revenue) },
                    { key: 'conversion', label: t('analytics.campaigns.conversion'), num: true, render: (r) => f.pct(r.conversion) },
                  ]}
                />
              </>
            )}
          </Pending>
        </ReportCard>
      ) : null}
      {on('leads') ? (
        <ReportCard title={t('analytics.leads.title')} sub={sub} kind="leads" params={params} d={260}>
          <Pending q={leads} empty={(d) => !d.totals.leads} emptyTitle={t('analytics.leads.empty')} icon="flag">
            {(d) => (
              <>
                <Figures
                  items={[
                    { label: t('analytics.leads.leads'), value: f.int(d.totals.leads) },
                    { label: t('analytics.leads.won'), value: f.int(d.totals.won) },
                    { label: t('analytics.leads.lost'), value: f.int(d.totals.lost) },
                    { label: t('analytics.leads.value'), value: f.money(d.totals.value) },
                  ]}
                />
                <p className="field-hint an-note">{t('analytics.leads.note')}</p>
                <ReportTable
                  label={t('analytics.leads.bySource')}
                  rows={d.bySource}
                  rowKey={(r) => r.source ?? '-'}
                  columns={[
                    { key: 'source', label: t('analytics.leads.source'), render: (r) => r.source ?? t('analytics.leads.noSource') },
                    { key: 'leads', label: t('analytics.leads.leads'), num: true, render: (r) => f.int(r.leads) },
                    { key: 'won', label: t('analytics.leads.won'), num: true, render: (r) => f.int(r.won) },
                    { key: 'winRate', label: t('analytics.leads.rate'), num: true, render: (r) => f.pct(r.winRate) },
                  ]}
                />
              </>
            )}
          </Pending>
        </ReportCard>
      ) : null}
    </>
  )
}

/* ------------------------------------------------------------------ register */

export function Register({ range, branchId }) {
  const { t, f, params, sub } = useCtx(range, branchId)
  const z = useReport('z-report', params)
  const diffTone = (v) => (v === null ? '' : amount(v) === 0 ? 'green' : 'amber')
  return (
    <ReportCard title={t('analytics.register.title')} sub={sub} kind="z-report" params={params} d={120}>
      <Pending q={z} empty={(d) => !d.data.length} emptyTitle={t('analytics.register.empty')} icon="receipt">
        {(d) => (
          <>
            {d.truncated ? (
              <p className="field-hint an-note warn" role="status" data-testid="z-truncated">
                {t('analytics.register.truncated', { count: d.data.length })}
              </p>
            ) : null}
            <ReportTable
              label={t('analytics.register.title')}
              rows={d.data}
              rowKey={(r) => r.id}
              testId="z-row"
              columns={[
                { key: 'openedAt', label: t('analytics.register.opened'), render: (r) => new Date(r.openedAt).toLocaleString() },
                { key: 'status', label: t('analytics.register.status'), render: (r) => <Chip tone={r.closedAt ? 'muted' : 'green'}>{t(r.closedAt ? 'analytics.register.closed' : 'analytics.register.open')}</Chip> },
                { key: 'taken', label: t('analytics.register.taken'), num: true, render: (r) => f.money(r.report.takenTotal) },
                { key: 'expected', label: t('analytics.register.expected'), num: true, render: (r) => f.money(r.expectedCash) },
                { key: 'counted', label: t('analytics.register.counted'), num: true, render: (r) => (r.closingCash === null ? '—' : f.money(r.closingCash)) },
                { key: 'difference', label: t('analytics.register.difference'), num: true, render: (r) => (r.difference === null ? '—' : <Chip tone={diffTone(r.difference)}>{f.money(r.difference)}</Chip>) },
              ]}
            />
          </>
        )}
      </Pending>
    </ReportCard>
  )
}
