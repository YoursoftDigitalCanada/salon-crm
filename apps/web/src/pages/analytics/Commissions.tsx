import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Menu, Modal, PageHead } from '../../components/typed'
import { api, download } from '../../lib/api'
import { useNav } from '../clients/data'
import { useMoney } from '../pos/money'
import { shiftMonth, thisMonth } from './month'
import '../pos/pos.css'

export interface CommissionRow {
  staffId: string
  name: string
  active: boolean
  servicePct: string
  productPct: string
  sales: number
  services: string
  products: string
  commission: string
  paid: string
  owed: string
}
interface Report {
  period: string
  data: CommissionRow[]
  totals: Omit<CommissionRow, 'staffId' | 'name' | 'active' | 'servicePct' | 'productPct' | 'sales'> | null
}
interface Line {
  id: string
  saleId: string
  invoiceNo: string | null
  item: string
  type: 'service' | 'product'
  qty: number
  base: string
  rate: string | null
  amount: string
  reason: 'sale' | 'refund' | 'void'
  paidAt: string | null
  createdAt: string
}

const KEY = ['commissions'] as const
const REASON_TONE = { sale: 'green', refund: 'amber', void: 'red' } as const

/**
 * The commission report (PLAN.md §2G "Staff commissions … + commission report", §7 "Reports (all / own commission)"):
 * a month at a time, each stylist's sales before tax, what they earned, what was paid out and what is still owed;
 * open a stylist to see the lines behind it. Owners and managers mark a month paid; a stylist sees only their own.
 */
export function CommissionsPage() {
  const { t, i18n } = useTranslation()
  const { go, toast } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const [period, setPeriod] = useState(thisMonth)
  const [open, setOpen] = useState<CommissionRow | null>(null)
  const [paying, setPaying] = useState<CommissionRow | null>(null)
  const canPay = can('reports.all') && can('settings.manage')
  const monthName = useMemo(() => {
    const [y, m] = period.split('-').map(Number) as [number, number]
    return new Intl.DateTimeFormat(i18n.resolvedLanguage ?? 'en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y, m - 1, 15))
  }, [period, i18n.resolvedLanguage])
  const report = useQuery({
    queryKey: [...KEY, 'report', period],
    queryFn: () => api<Report>(`/commissions/report?period=${period}`),
    placeholderData: keepPreviousData,
  })
  const rows = report.data?.data ?? []

  return (
    <>
      <PageHead title={t('commissions.title')} sub={t(can('reports.all') ? 'commissions.sub' : 'commissions.subOwn')}>
        <button type="button" className="btn ghost" onClick={() => go('analytics')}>
          <Icon name="arrowLeft" size={16} /> {t('commissions.back')}
        </button>
        {/* Phase 15: the month's report as a file (GET /reports/commissions?period&format; a stylist gets their own). */}
        <Menu
          icon="download"
          size={17}
          label={t('analytics.exportOf', { report: t('commissions.title') })}
          items={(['csv', 'xlsx'] as const).map((format) => ({
            label: t(format === 'csv' ? 'analytics.exportCsv' : 'analytics.exportXlsx'),
            icon: 'download',
            run: () =>
              void download(`/reports/commissions?period=${period}&format=${format}`, `commissions-${period}.${format}`).catch((err: unknown) =>
                toast({ title: t('analytics.exportFailed'), body: errorText(err), icon: 'info', tone: 'danger' }),
              ),
          }))}
        />
      </PageHead>
      <Card className="cm-card" aria-label={t('commissions.title')}>
        <div className="cm-month" role="group" aria-label={t('commissions.month')}>
          <button type="button" className="btn sm ghost" aria-label={t('commissions.prev')} onClick={() => setPeriod((p) => shiftMonth(p, -1))}>
            <Icon name="chevLeft" size={16} />
          </button>
          <input className="input sm" type="month" aria-label={t('commissions.month')} value={period} max={thisMonth()} onChange={(e) => e.target.value && setPeriod(e.target.value)} />
          <button type="button" className="btn sm ghost" aria-label={t('commissions.next')} disabled={period >= thisMonth()} onClick={() => setPeriod((p) => shiftMonth(p, 1))}>
            <Icon name="chevRight" size={16} />
          </button>
        </div>
        {report.error ? <Alert tone="error">{errorText(report.error)}</Alert> : null}
        {rows.length ? (
          <div className="cm-scroll">
            <table className="cm-table" aria-label={t('commissions.table', { month: monthName })}>
              <thead>
                <tr>
                  <th scope="col">{t('commissions.stylist')}</th>
                  <th scope="col" className="num">
                    {t('commissions.sales')}
                  </th>
                  <th scope="col" className="num">
                    {t('commissions.services')}
                  </th>
                  <th scope="col" className="num">
                    {t('commissions.products')}
                  </th>
                  <th scope="col" className="num">
                    {t('commissions.earned')}
                  </th>
                  <th scope="col" className="num">
                    {t('commissions.paid')}
                  </th>
                  <th scope="col" className="num">
                    {t('commissions.owed')}
                  </th>
                  {canPay ? (
                    <th scope="col">
                      <span className="sr-only">{t('commissions.actions')}</span>
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.staffId} data-testid="commission-row">
                    <th scope="row">
                      <button type="button" className="cm-name" onClick={() => setOpen(r)}>
                        <strong>{r.name}</strong>
                        <span className="muted">{t('commissions.rates', { service: r.servicePct, product: r.productPct })}</span>
                        {!r.active ? <Chip tone="muted">{t('commissions.left')}</Chip> : null}
                      </button>
                    </th>
                    <td className="num">{r.sales}</td>
                    <td className="num">{money(r.services)}</td>
                    <td className="num">{money(r.products)}</td>
                    <td className="num" data-testid="earned">
                      {money(r.commission)}
                    </td>
                    <td className="num">{money(r.paid)}</td>
                    <td className="num" data-testid="owed">
                      <strong>{money(r.owed)}</strong>
                    </td>
                    {canPay ? (
                      <td className="num">
                        {Number(r.owed) !== 0 ? (
                          <button type="button" className="btn sm" onClick={() => setPaying(r)}>
                            {t('commissions.markPaid')}
                          </button>
                        ) : (
                          <Chip tone="green">{t('commissions.allPaid')}</Chip>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
              {report.data?.totals && rows.length > 1 ? (
                <tfoot>
                  <tr data-testid="commission-totals">
                    <th scope="row">{t('commissions.total')}</th>
                    <td />
                    <td className="num">{money(report.data.totals.services)}</td>
                    <td className="num">{money(report.data.totals.products)}</td>
                    <td className="num">{money(report.data.totals.commission)}</td>
                    <td className="num">{money(report.data.totals.paid)}</td>
                    <td className="num">
                      <strong>{money(report.data.totals.owed)}</strong>
                    </td>
                    {canPay ? <td /> : null}
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        ) : (
          <Empty
            icon="pie"
            title={report.isSuccess ? t(can('reports.all') ? 'commissions.none' : 'commissions.notLinked') : t('common.loading')}
            body={report.isSuccess ? t(can('reports.all') ? 'commissions.noneBody' : 'commissions.notLinkedBody') : undefined}
          />
        )}
        <p className="muted cm-note">{t('commissions.how')}</p>
      </Card>
      {open ? <LinesModal row={open} period={period} monthName={monthName} onClose={() => setOpen(null)} /> : null}
      {paying ? <PayModal row={paying} period={period} monthName={monthName} onClose={() => setPaying(null)} /> : null}
    </>
  )
}

function LinesModal({ row, period, monthName, onClose }: { row: CommissionRow; period: string; monthName: string; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const q = useQuery({
    queryKey: [...KEY, 'lines', row.staffId, period],
    queryFn: () => api<{ data: Line[] }>(`/commissions?period=${period}&staffId=${row.staffId}`).then((r) => r.data),
  })
  const date = new Intl.DateTimeFormat(i18n.resolvedLanguage ?? 'en', { day: 'numeric', month: 'short' })
  return (
    <Modal open onClose={onClose} title={row.name} sub={t('commissions.linesSub', { month: monthName, amount: money(row.commission) })} icon="pie" width={720}>
      {q.error ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {q.data?.length ? (
        <div className="cm-scroll">
          <table className="cm-table" aria-label={t('commissions.lines')}>
            <thead>
              <tr>
                <th scope="col">{t('commissions.date')}</th>
                <th scope="col">{t('commissions.invoice')}</th>
                <th scope="col">{t('commissions.item')}</th>
                <th scope="col" className="num">
                  {t('commissions.base')}
                </th>
                <th scope="col" className="num">
                  {t('commissions.rate')}
                </th>
                <th scope="col" className="num">
                  {t('commissions.amount')}
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.map((l) => (
                <tr key={l.id} data-testid="commission-line">
                  <td>{date.format(new Date(l.createdAt))}</td>
                  <td>{l.invoiceNo ?? '—'}</td>
                  <td>
                    {l.item}
                    {l.qty > 1 ? <span className="muted"> × {l.qty}</span> : null}{' '}
                    {l.reason !== 'sale' ? <Chip tone={REASON_TONE[l.reason]}>{t(`commissions.reason.${l.reason}`)}</Chip> : null}
                    {l.paidAt ? <Chip tone="muted">{t('commissions.paidChip')}</Chip> : null}
                  </td>
                  <td className="num">{money(l.base)}</td>
                  <td className="num">{l.reason !== 'sale' ? '' : l.rate !== null ? `${l.rate} %` : t('commissions.fixed')}</td>
                  <td className="num">{money(l.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty icon="receipt" title={q.isSuccess ? t('commissions.noLines') : t('common.loading')} />
      )}
    </Modal>
  )
}

function PayModal({ row, period, monthName, onClose }: { row: CommissionRow; period: string; monthName: string; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const { toast } = useNav()
  const qc = useQueryClient()
  const pay = useMutation({
    mutationFn: () => api<{ amount: string }>('/commissions/payout', { body: { staffId: row.staffId, period } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t('commissions.paidToast', { name: row.name, amount: money(r.amount) }), icon: 'check' })
      onClose()
    },
  })
  const back = Number(row.owed) < 0
  return (
    <Modal
      open
      onClose={onClose}
      title={t(back ? 'commissions.payBackTitle' : 'commissions.payTitle', { name: row.name, amount: money(row.owed.replace('-', '')), month: monthName })}
      sub={t(back ? 'commissions.payBackBody' : 'commissions.payBody')}
      icon="dollar"
      width={460}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={pay.isPending} onClick={() => pay.mutate()}>
            {t('commissions.markPaid')}
          </button>
        </>
      }
    >
      {pay.error ? <Alert tone="error">{errorText(pay.error)}</Alert> : null}
    </Modal>
  )
}
