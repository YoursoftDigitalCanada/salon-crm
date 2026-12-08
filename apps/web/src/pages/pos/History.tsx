import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead, SearchInput, Select } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { refundBody, type Sale, SALE_STATUSES, type SaleDetail, type SaleList, saleQuery } from './data'
import { useMoney } from './money'
import { ChargeModal, DoneModal } from './Pay'
import { PayLinkPanel } from './PayLink'
import { ReceiptActions } from './Receipt'

const KEY = ['sales'] as const
const TONE: Record<string, string> = { open: 'amber', partially_paid: 'amber', paid: 'green', refunded: 'blue', void: 'muted' }

/**
 * Sales history (PLAN.md §2G "sales history with search by client/item/date"): newest first, by words (invoice
 * number, client, item), status and day. A sale opens to its lines, taxes, payments and refunds; from there the rest
 * of an open sale is paid, and owners and managers refund (all or some lines) or void it.
 */
export function SalesHistory() {
  const { t, i18n } = useTranslation()
  const { go } = useNav()
  const money = useMoney()
  const [q, setQ] = useState('')
  const [status, setStatus] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const f = { q, status, from, to }
  const list = useInfiniteQuery({
    queryKey: [...KEY, f],
    queryFn: ({ pageParam }) => api<SaleList>(`/sales${saleQuery(f, pageParam || undefined)}`),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
  })
  const rows = list.data?.pages.flatMap((p) => p.data) ?? []
  const filtered = Boolean(q || status || from || to)
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso))

  return (
    <>
      <PageHead title={t('pos.history.title')} sub={t('pos.history.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos')}>
          <Icon name="arrowLeft" size={16} /> {t('pos.history.back')}
        </button>
      </PageHead>
      <div className="pos-filters">
        <SearchInput value={q} onChange={setQ} placeholder={t('pos.history.search')} className="grow" />
        <Select
          label={t('pos.history.status')}
          icon="filter"
          value={status}
          onChange={setStatus}
          options={[{ value: '', label: t('pos.history.anyStatus') }, ...SALE_STATUSES.map((s) => ({ value: s, label: t(`pos.status.${s}`) }))]}
        />
        <label className="pos-date">
          <span className="field-label">{t('pos.history.from')}</span>
          <input type="date" className="input sm" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="pos-date">
          <span className="field-label">{t('pos.history.to')}</span>
          <input type="date" className="input sm" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        {filtered ? (
          <button type="button" className="btn sm ghost" onClick={() => (setQ(''), setStatus(''), setFrom(''), setTo(''))}>
            {t('pos.history.clear')}
          </button>
        ) : null}
      </div>
      {list.error ? <Alert tone="error">{String((list.error as Error).message)}</Alert> : null}
      <Card>
        {list.isSuccess && !rows.length ? (
          <Empty icon="receipt" title={filtered ? t('pos.history.noneFound') : t('pos.history.none')} />
        ) : (
          <ul className="pos-sales" aria-label={t('pos.history.list')}>
            {rows.map((s) => (
              <li key={s.id}>
                <button type="button" className="pos-sale" onClick={() => setOpen(s.id)} data-testid="sale-row">
                  <span className="pos-sale-no">
                    <strong>{s.invoiceNo ?? t('pos.history.noNumber')}</strong>
                    <small className="muted">{when(s.createdAt)}</small>
                  </span>
                  <span className="grow">
                    <span>{s.client?.name ?? t('pos.history.walkIn')}</span>
                    <small className="muted">{s.items.map((i) => (i.qty > 1 ? `${i.name} ×${i.qty}` : i.name)).join(', ')}</small>
                  </span>
                  <Chip tone={TONE[s.status]} dot>
                    {t(`pos.status.${s.status}`)}
                  </Chip>
                  <strong className="pos-sale-total">{money(s.total)}</strong>
                </button>
              </li>
            ))}
          </ul>
        )}
        {list.hasNextPage ? (
          <button type="button" className="btn ghost block" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            {t('pos.history.more')}
          </button>
        ) : null}
      </Card>
      {open ? <SaleModal id={open} onClose={() => setOpen(null)} /> : null}
    </>
  )
}

type Step = null | 'pay' | 'refund' | 'void'

function SaleModal({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const { can } = useAuth()
  const money = useMoney()
  const qc = useQueryClient()
  const { toast } = useNav()
  const [step, setStep] = useState<Step>(null)
  const [paid, setPaid] = useState<Sale | null>(null)
  const sale = useQuery({ queryKey: [...KEY, 'one', id], queryFn: () => api<SaleDetail>(`/sales/${id}`) })
  const s = sale.data
  const refresh = (next?: SaleDetail) => {
    if (next) qc.setQueryData([...KEY, 'one', id], next)
    void qc.invalidateQueries({ queryKey: KEY })
  }
  if (!s) return null
  const openSale = s.status === 'open' || s.status === 'partially_paid'
  const canPay = openSale && can('pos.sell')
  const canRefund = s.status === 'paid' && can('pos.refund')
  const canVoid = s.status !== 'void' && s.status !== 'refunded' && !s.refunds.length && can('pos.void')
  const when = (iso: string) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))

  if (step === 'pay')
    return (
      <ChargeModal
        due={s.balance}
        total={s.total}
        clientId={s.client?.id}
        topsUp={s.items.some((i) => i.type === 'wallet')}
        sellsGiftCard={s.items.some((i) => i.type === 'gift_card')}
        money={money}
        submit={(payments, key) => api<Sale>(`/sales/${s.id}/payments`, { body: { payments }, headers: { 'Idempotency-Key': key } })}
        onClose={() => setStep(null)}
        onDone={(x) => {
          refresh()
          setStep(null)
          setPaid(x)
        }}
      />
    )
  if (paid) return <DoneModal sale={paid} money={money} onNext={onClose} nextLabel={t('pos.history.done')} />
  if (step === 'refund') return <RefundModal sale={s} onClose={() => setStep(null)} onDone={(x) => (refresh(x), onClose(), toast({ title: t('pos.refund.done', { amount: money(x.refunded ?? '0') }), body: s.invoiceNo ?? '', icon: 'check' }))} />
  if (step === 'void') return <VoidModal sale={s} onClose={() => setStep(null)} onDone={(x) => (refresh(x), onClose(), toast({ title: t('pos.void.done'), body: s.invoiceNo ?? '', icon: 'check' }))} />

  return (
    <Modal
      open
      onClose={onClose}
      title={s.invoiceNo ?? t('pos.history.noNumber')}
      sub={`${when(s.createdAt)} · ${s.client?.name ?? t('pos.history.walkIn')}`}
      icon="receipt"
      width={560}
      footer={
        <>
          {canVoid ? (
            <button type="button" className="btn outline" onClick={() => setStep('void')}>
              {t('pos.void.action')}
            </button>
          ) : null}
          {canRefund ? (
            <button type="button" className="btn outline" onClick={() => setStep('refund')}>
              <Icon name="replay" size={16} /> {t('pos.refund.action')}
            </button>
          ) : null}
          {canPay ? (
            <button type="button" className="btn accent" onClick={() => setStep('pay')}>
              <Icon name="dollar" size={16} /> {t('pos.history.takeRest', { amount: money(s.balance) })}
            </button>
          ) : null}
        </>
      }
    >
      <div className="pos-detail" data-testid="sale-detail">
        <Chip tone={TONE[s.status]} dot>
          {t(`pos.status.${s.status}`)}
        </Chip>
        <ul className="pos-detail-lines" aria-label={t('pos.lines')}>
          {s.items.map((i) => (
            <li key={i.id}>
              <span className="grow">
                {i.qty > 1 ? `${i.name} ×${i.qty}` : i.name}
                {i.refundedQty ? <small className="muted"> · {t('pos.refund.refundedQty', { count: i.refundedQty })}</small> : null}
              </span>
              <span>{money(i.total)}</span>
            </li>
          ))}
        </ul>
        <dl className="pos-totals">
          <div className="pos-row">
            <dt>{t('pos.subtotal')}</dt>
            <dd>{money(s.subtotal)}</dd>
          </div>
          {Number(s.discountTotal) > 0 ? (
            <div className="pos-row">
              <dt>{t('pos.discounts')}</dt>
              <dd>−{money(s.discountTotal)}</dd>
            </div>
          ) : null}
          {s.taxes.map((x) => (
            <div className="pos-row" key={`${x.code}${x.rate}`}>
              <dt>
                {x.name} {x.rate} %
              </dt>
              <dd>{money(x.amount)}</dd>
            </div>
          ))}
          {Number(s.tipTotal) > 0 ? (
            <div className="pos-row">
              <dt>{t('pos.tip')}</dt>
              <dd>{money(s.tipTotal)}</dd>
            </div>
          ) : null}
          <div className="pos-row pos-grand">
            <dt>{t('pos.total')}</dt>
            <dd>{money(s.total)}</dd>
          </div>
        </dl>
        {s.payments.length ? (
          <>
            <h3 className="pos-detail-h">{t('pos.payments')}</h3>
            <ul className="pos-detail-lines" aria-label={t('pos.payments')}>
              {s.payments.map((p) => (
                <li key={p.id}>
                  <span className="grow">
                    {t(`pos.method.${p.method}`, { defaultValue: p.method })}
                    {p.reference ? <small className="muted"> · {p.reference}</small> : null}
                    {Number(p.refunded) > 0 ? <small className="muted"> · {t('pos.refund.givenBack', { amount: money(p.refunded) })}</small> : null}
                  </span>
                  <span>{money(p.amount)}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {s.refunds.length ? (
          <>
            <h3 className="pos-detail-h">{t('pos.refund.list')}</h3>
            <ul className="pos-detail-lines" aria-label={t('pos.refund.list')}>
              {s.refunds.map((r) => (
                <li key={r.id}>
                  <span className="grow">
                    {r.itemId ? (s.items.find((i) => i.id === r.itemId)?.name ?? '') : t('pos.tip')}
                    {r.reason ? <small className="muted"> · {r.reason}</small> : null}
                  </span>
                  <span>−{money(r.amount)}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {Number(s.balance) > 0 && openSale ? <Alert tone="info">{t('pos.balanceLeft', { amount: money(s.balance) })}</Alert> : null}
      </div>
      {canPay && Number(s.balance) > 0 ? <PayLinkPanel sale={s} onPaid={() => refresh()} /> : null}
      <ReceiptActions sale={s} />
    </Modal>
  )
}

function RefundModal({ sale, onClose, onDone }: { sale: SaleDetail; onClose: () => void; onDone: (s: SaleDetail & { refunded?: string }) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const [mode, setMode] = useState<'all' | 'lines'>('all')
  const [picked, setPicked] = useState<Record<string, number>>({})
  const [tip, setTip] = useState(false)
  const [restock, setRestock] = useState(false)
  const [reason, setReason] = useState('')
  const [key] = useState(() => crypto.randomUUID())
  const left = sale.items.filter((i) => i.qty - i.refundedQty > 0)
  const hasProducts = sale.items.some((i) => i.type === 'product')
  const tipLeft = Number(sale.tipTotal) > 0 && !sale.refunds.some((r) => !r.itemId)
  const run = useMutation({
    mutationFn: () => api<SaleDetail & { refunded: string }>(`/sales/${sale.id}/refund`, { body: refundBody(mode, picked, { tip, restock, reason }), headers: { 'Idempotency-Key': key } }),
    onSuccess: onDone,
  })
  const nothing = mode === 'lines' && !Object.values(picked).some((q) => q > 0) && !tip
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (reason.trim() && !nothing) run.mutate()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('pos.refund.title', { no: sale.invoiceNo })}
      sub={t('pos.refund.sub')}
      icon="replay"
      width={520}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" form="refund-form" className="btn danger" disabled={!reason.trim() || nothing || run.isPending}>
            {t('pos.refund.confirm')}
          </button>
        </>
      }
    >
      <form id="refund-form" className="pos-refund" onSubmit={submit} aria-label={t('pos.refund.title', { no: sale.invoiceNo })}>
        <fieldset className="pos-choice">
          <legend className="field-label">{t('pos.refund.what')}</legend>
          <label>
            <input type="radio" name="refund-mode" checked={mode === 'all'} onChange={() => setMode('all')} /> {t('pos.refund.all', { amount: money(Number(sale.total) - Number(sale.refundedTotal)) })}
          </label>
          <label>
            <input type="radio" name="refund-mode" checked={mode === 'lines'} onChange={() => setMode('lines')} /> {t('pos.refund.some')}
          </label>
        </fieldset>
        {mode === 'lines' ? (
          <ul className="pos-detail-lines" aria-label={t('pos.refund.lines')}>
            {left.map((i) => {
              const max = i.qty - i.refundedQty
              return (
                <li key={i.id}>
                  <span className="grow">
                    {i.name} <small className="muted">{t('pos.refund.ofLeft', { count: max })}</small>
                  </span>
                  <input
                    type="number"
                    className="input sm pos-num"
                    min={0}
                    max={max}
                    aria-label={t('pos.refund.howMany', { name: i.name })}
                    value={picked[i.id] ?? 0}
                    onChange={(e) => setPicked((p) => ({ ...p, [i.id]: Math.max(0, Math.min(max, Math.floor(Number(e.target.value) || 0))) }))}
                  />
                </li>
              )
            })}
            {tipLeft ? (
              <li>
                <label className="pos-check">
                  <input type="checkbox" checked={tip} onChange={(e) => setTip(e.target.checked)} />
                  <span>{t('pos.refund.tipToo', { amount: money(sale.tipTotal) })}</span>
                </label>
              </li>
            ) : null}
          </ul>
        ) : null}
        {hasProducts ? (
          <label className="pos-check">
            <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
            <span>{t('pos.refund.restock')}</span>
          </label>
        ) : null}
        <div className="field">
          <label className="field-label" htmlFor="refund-reason">
            {t('pos.refund.reason')}
          </label>
          <input id="refund-reason" className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
        <small className="muted">{t('pos.refund.howBack')}</small>
        {run.error ? <Alert tone="error">{errorText(run.error)}</Alert> : null}
      </form>
    </Modal>
  )
}

function VoidModal({ sale, onClose, onDone }: { sale: SaleDetail; onClose: () => void; onDone: (s: SaleDetail) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [reason, setReason] = useState('')
  const run = useMutation({ mutationFn: () => api<SaleDetail>(`/sales/${sale.id}/void`, { body: { reason: reason.trim() } }), onSuccess: onDone })
  return (
    <Modal
      open
      onClose={onClose}
      title={t('pos.void.title', { no: sale.invoiceNo ?? t('pos.history.noNumber') })}
      sub={t('pos.void.sub')}
      icon="close"
      width={480}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={!reason.trim() || run.isPending} onClick={() => run.mutate()}>
            {t('pos.void.confirm')}
          </button>
        </>
      }
    >
      <div className="field">
        <label className="field-label" htmlFor="void-reason">
          {t('pos.void.reason')}
        </label>
        <input id="void-reason" className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      {run.error ? <Alert tone="error">{errorText(run.error)}</Alert> : null}
    </Modal>
  )
}
