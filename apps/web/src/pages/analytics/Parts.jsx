import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../../components/Icon'
import { Avatar, CountUp, Empty, Menu, Progress, Ring } from '../../components/ui'
import { useApp } from '../../app/store'
import { Alert, useErrorText } from '../../auth/kit'
import { download } from '../../lib/api'
import { cx } from '../../lib/format'
import { useFmt } from './hooks'
import { amount, fallbackName, reportPath } from './report'

/**
 * A report's loading, error (with Try again) and empty states; the content once there is something to show (dimmed,
 * with an "Updating" cue, while another range's numbers are still the ones shown).
 */
export function Pending({ q, empty, emptyTitle, emptyBody, icon = 'pie', children }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  if (q.error && !q.data)
    return (
      <div className="an-pending" data-testid="report-error">
        <Alert tone="error">{t('analytics.loadFailed', { error: errorText(q.error) })}</Alert>
        <button type="button" className="btn soft sm" onClick={() => q.refetch()}>
          {t('common.tryAgain')}
        </button>
      </div>
    )
  if (!q.data)
    return (
      <p className="field-hint an-pending" role="status">
        {t('common.loading')}
      </p>
    )
  // The previous range's numbers stay on screen while the new range loads (keepPreviousData): dimmed, with a cue.
  const refreshing = !!q.isPlaceholderData
  const body = empty?.(q.data) ? <Empty icon={icon} title={emptyTitle ?? t('analytics.empty')} body={emptyBody} /> : children(q.data)
  if (!refreshing) return body
  return (
    <div className="an-refreshing" aria-busy="true">
      <span className="an-refreshing-cue" role="status">
        {t('analytics.refreshing')}
      </span>
      <div className="an-refreshing-body">{body}</div>
    </div>
  )
}

/** The report's file: CSV or Excel, for the same range and branch (the API names it `<report>-<from>-<to>`). */
export function ExportMenu({ kind, params, label }) {
  const { t } = useTranslation()
  const { toast } = useApp()
  const errorText = useErrorText()
  const [busy, setBusy] = useState(false)
  const run = (format) => {
    if (busy) return
    setBusy(true)
    download(reportPath(kind, params, format), fallbackName(kind, params, format))
      .then(() => toast({ title: t('analytics.exported'), icon: 'download' }))
      .catch((err) => toast({ title: t('analytics.exportFailed'), body: errorText(err), icon: 'info', tone: 'danger' }))
      .finally(() => setBusy(false))
  }
  return (
    <Menu
      icon="download"
      size={17}
      label={label ?? t('analytics.export')}
      items={[
        { label: t('analytics.exportCsv'), icon: 'download', run: () => run('csv') },
        { label: t('analytics.exportXlsx'), icon: 'download', run: () => run('xlsx') },
      ]}
    />
  )
}

const ringColor = (p) => (p >= 0.9 ? 'var(--green)' : p >= 0.7 ? 'var(--accent)' : p >= 0.5 ? 'var(--amber)' : 'var(--red)')

/** The theme's team leaderboard on GET /reports/staff: ranked by target attainment (then sales), with utilisation. */
export function StaffBoard({ rows }) {
  const { t } = useTranslation()
  const f = useFmt()
  const ranked = [...rows].sort((a, b) => (b.attainment ?? -1) - (a.attainment ?? -1) || amount(b.netBeforeTax) - amount(a.netBeforeTax) || a.name.localeCompare(b.name))
  return (
    <div className="table-wrap">
      <table className="table lb-table">
        <thead>
          <tr>
            <th>#</th>
            <th>{t('analytics.staff.stylist')}</th>
            <th className="num">{t('analytics.staff.sales')}</th>
            <th>{t('analytics.staff.attainment')}</th>
            <th className="num lb-hide">{t('analytics.staff.utilisation')}</th>
            <th className="num lb-hide">{t('analytics.staff.appointments')}</th>
            <th aria-label={t('analytics.staff.ring')} />
          </tr>
        </thead>
        <tbody>
          {ranked.map((r, i) => {
            const att = r.attainment ?? 0
            return (
              <tr key={r.staffId} style={{ '--i': i }} data-testid="staff-row">
                <td>
                  <span className={cx('lb-rank', i < 3 && `top${i + 1}`)}>{i < 3 ? <Icon name="trophy" size={14} /> : i + 1}</span>
                </td>
                <td>
                  <div className="person">
                    <Avatar name={r.name} size={36} />
                    <div>
                      <strong>{r.name}</strong>
                      <small>{r.target !== null ? t('analytics.staff.targetOf', { amount: f.money(r.target) }) : t('analytics.staff.noTarget')}</small>
                    </div>
                  </div>
                </td>
                <td className="num">
                  <CountUp value={amount(r.netBeforeTax)} format={(n) => f.money(n)} delay={300 + i * 60} />
                </td>
                <td>
                  {r.attainment !== null ? (
                    <span className="lb-att">
                      <Progress value={Math.min(100, att * 100)} color={ringColor(att)} />
                      <b>{f.pct(att, 0)}</b>
                    </span>
                  ) : (
                    '—'
                  )}
                </td>
                <td className="num lb-hide">{f.pct(r.utilisation, 0)}</td>
                <td className="num lb-hide">{f.int(r.appointments)}</td>
                <td className="lb-ring">
                  <Ring value={Math.min(1, r.utilisation ?? 0)} size={36} stroke={4} color={ringColor(r.utilisation ?? 0)} delay={i * 60}>
                    <Icon name={att >= 1 ? 'check' : 'target'} size={13} stroke={2.2} style={{ color: ringColor(r.utilisation ?? 0) }} />
                  </Ring>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** A plain report table: columns [{ key, label, num, render }] over rows. */
export function ReportTable({ columns, rows, rowKey, label, testId }) {
  return (
    <div className="table-wrap">
      <table className="table" aria-label={label}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={c.num ? 'num' : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={rowKey(r, i)} data-testid={testId}>
              {columns.map((c) => (
                <td key={c.key} className={c.num ? 'num' : undefined}>
                  {c.render ? c.render(r) : r[c.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
