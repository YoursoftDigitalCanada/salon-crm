import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { LoyaltySettings } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Chip, Icon, Modal } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { cx } from '../../lib/format'
import { type GiftCardDetail, isMoney, type PaymentDraft, type Sale, tally, TILL_METHODS, type TillMethod } from './data'
import { OFFLINE_METHODS } from './tillOffline'
import { ReceiptActions } from './Receipt'

/** The payment step and the money formatting shared by the till and sales history. */

export function Row({ label, value, grand, testId }: { label: string; value: string; grand?: boolean; testId?: string }) {
  return (
    <div className={cx('pos-row', grand && 'pos-grand')}>
      <dt>{label}</dt>
      <dd data-testid={testId}>{value}</dd>
    </div>
  )
}


/**
 * Take payment of `due`: one or more ways; `submit` sends them (a new sale, or the rest of an open one). Offline the
 * till queues the sale instead (`offline`): paid in full, by cash, card, UPI or bank only.
 */
export function ChargeModal<T = Sale>({
  due,
  total,
  clientId,
  topsUp = false,
  sellsGiftCard = false,
  offline = false,
  submit,
  money,
  onClose,
  onDone,
}: {
  due: string
  /** The whole sale (points pay at most a share of it); the client whose points can pay. */
  total?: string
  clientId?: string | null
  /** The sale puts credit on the client's wallet (so the wallet can't pay for it). */
  topsUp?: boolean
  /** The sale sells a gift card (so no gift card can pay for it). */
  sellsGiftCard?: boolean
  offline?: boolean
  submit: (payments: PaymentDraft[], key: string) => Promise<T>
  money: (v: string | number) => string
  onClose: () => void
  onDone: (s: T) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { session } = useAuth()
  const india = session?.tenant?.country === 'IN'
  const { can } = useAuth()
  // The client's points, when the salon has loyalty on.
  const loyalty = useQuery({ queryKey: ['settings', 'loyalty'], queryFn: () => api<LoyaltySettings>('/loyalty-settings'), enabled: Boolean(clientId) })
  const points = useQuery({
    queryKey: ['clients', clientId, 'loyalty'],
    queryFn: () => api<{ balance: number; worth: string }>(`/clients/${clientId}/loyalty`),
    enabled: Boolean(clientId && loyalty.data?.enabled && can('clients.view')),
  })
  const usable = loyalty.data?.enabled && points.data && points.data.balance >= loyalty.data.minRedeem && points.data.balance > 0
  // The client's wallet credit.
  const wallet = useQuery({
    queryKey: ['clients', clientId, 'wallet'],
    queryFn: () => api<{ balance: string }>(`/clients/${clientId}/wallet`),
    enabled: Boolean(clientId && can('clients.view')),
  })
  const credit = !topsUp && wallet.data && Number(wallet.data.balance) > 0 ? wallet.data.balance : null
  const methods: TillMethod[] = offline ? OFFLINE_METHODS.filter((m) => m !== 'upi' || india) : [...TILL_METHODS.filter((m) => m !== 'upi' || india), ...(usable ? (['loyalty'] as const) : []), ...(credit ? (['wallet'] as const) : []), ...(sellsGiftCard ? [] : (['gift_card'] as const))]
  const [payments, setPayments] = useState<PaymentDraft[]>([{ method: 'cash', amount: due }])
  // One key per checkout: a double tap or a retry after a dropped connection rings up one sale.
  const [key] = useState(() => crypto.randomUUID())
  const sum = tally(due, payments)
  const sell = useMutation({
    // Offline the sale goes to the device's queue: never wait for a connection.
    networkMode: 'always',
    mutationFn: () => submit(payments.filter((p) => isMoney(p.amount) && Number(p.amount) > 0), key),
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: ['sales'] })
      void qc.invalidateQueries({ queryKey: ['calendar'] })
      void qc.invalidateQueries({ queryKey: ['register'] })
      onDone(s)
    },
  })
  const set = (i: number, p: Partial<PaymentDraft>) => setPayments((l) => l.map((x, j) => (j === i ? { ...x, ...p } : x)))
  /** Points pay in whole points, up to what the client has and the salon's share of the sale. */
  const pointsAmount = (left: string) => {
    if (!loyalty.data || !points.data) return left
    const step = Math.round(Number(loyalty.data.pointValue) * 100)
    const cap = Math.min(Math.round(Number(left) * 100), Math.round(Number(points.data.worth) * 100), Math.floor((Math.round(Number(total ?? due) * 100) * loyalty.data.maxRedeemPct) / 100))
    return (Math.floor(cap / step) * step / 100).toFixed(2)
  }
  const walletAmount = (left: string) => (credit ? (Math.min(Math.round(Number(left) * 100), Math.round(Number(credit) * 100)) / 100).toFixed(2) : left)
  const addMethod = (method: TillMethod) =>
    setPayments((l) => [...l, { method, amount: method === 'loyalty' ? pointsAmount(sum.left) : method === 'wallet' ? walletAmount(sum.left) : sum.left }])
  const conflict = sell.error instanceof ApiError && (sell.error.code === 'ALREADY_CHECKED_OUT' || sell.error.code === 'INVALID_STATUS')

  return (
    <Modal
      open
      onClose={onClose}
      title={t('pos.payTitle', { amount: money(due) })}
      sub={t('pos.paySub')}
      icon="dollar"
      width={520}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={sell.isPending || sum.tooMuchNonCash || (offline && !sum.complete) || payments.some((p) => p.amount && !isMoney(p.amount))} onClick={() => sell.mutate()}>
            {offline ? t('pos.offline.save') : sum.complete ? t('pos.complete') : t('pos.saveOpen')}
          </button>
        </>
      }
    >
      {usable && points.data ? (
        <p className="pos-points" data-testid="client-points">
          <Icon name="star" size={14} /> {t('pos.points', { count: points.data.balance, worth: money(points.data.worth) })}
        </p>
      ) : null}
      {credit ? (
        <p className="pos-points" data-testid="client-credit">
          <Icon name="dollar" size={14} /> {t('pos.credit', { amount: money(credit) })}
        </p>
      ) : null}
      <ul className="pos-pays" aria-label={t('pos.payments')}>
        {payments.map((p, i) => (
          <li key={i} className="pos-pay">
            <select className="input" aria-label={t('pos.methodN', { n: i + 1 })} value={p.method} onChange={(e) => set(i, { method: e.target.value as TillMethod })}>
              {methods.map((m) => (
                <option key={m} value={m}>
                  {t(`pos.method.${m}`)}
                </option>
              ))}
            </select>
            <input className={cx('input', p.amount && !isMoney(p.amount) && 'invalid')} inputMode="decimal" aria-label={t('pos.amountN', { n: i + 1 })} value={p.amount} onChange={(e) => set(i, { amount: e.target.value })} />
            <button type="button" className="btn sm ghost" aria-label={t('pos.removePayment', { n: i + 1 })} onClick={() => setPayments((l) => l.filter((_, j) => j !== i))}>
              <Icon name="close" size={14} />
            </button>
            {p.method === 'gift_card' ? <GiftCardCode n={i + 1} value={p.reference ?? ''} onChange={(reference) => set(i, { reference })} onBalance={(b) => set(i, { amount: (Math.min(Math.round(Number(p.amount || sum.left) * 100) || Infinity, Math.round(Number(b) * 100)) / 100).toFixed(2) })} money={money} /> : null}
          </li>
        ))}
      </ul>
      {payments.length < 6 ? (
        <div className="pos-add-pay">
          <span className="muted">{t('pos.splitWith')}</span>
          {methods.map((m) => (
            <button key={m} type="button" className="btn sm ghost" onClick={() => addMethod(m)}>
              <Icon name="plus" size={14} /> {t(`pos.method.${m}`)}
            </button>
          ))}
        </div>
      ) : null}
      <dl className="pos-totals" data-testid="pay-tally">
        <Row label={t('pos.paid')} value={money(sum.paid)} />
        {Number(sum.left) > 0 ? <Row grand label={t('pos.left')} value={money(sum.left)} testId="left" /> : null}
        {Number(sum.change) > 0 && !sum.tooMuchNonCash ? <Row grand label={t('pos.change')} value={money(sum.change)} testId="change" /> : null}
      </dl>
      {sum.tooMuchNonCash ? <Alert tone="error">{t('pos.tooMuchNonCash')}</Alert> : null}
      {!sum.complete && !sum.tooMuchNonCash ? <Alert tone="info">{t(offline ? 'pos.offline.payInFull' : 'pos.partHint')}</Alert> : null}
      {sell.error ? <Alert tone="error">{conflict ? t('pos.alreadyCheckedOut') : errorText(sell.error)}</Alert> : null}
    </Modal>
  )
}

/** A gift card's code on a payment, and Check: what the card holds (the amount drops to it if it holds less). */
function GiftCardCode({ n, value, onChange, onBalance, money }: { n: number; value: string; onChange: (v: string) => void; onBalance: (balance: string) => void; money: (v: string) => string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [state, setState] = useState<{ ok: boolean; text: string } | null>(null)
  const check = useMutation({
    mutationFn: () => api<GiftCardDetail>(`/gift-cards/${encodeURIComponent(value.trim())}`),
    onSuccess: (c) => {
      if (c.status === 'refunded') return setState({ ok: false, text: t('pos.giftCard.refunded', { code: c.code }) })
      setState({ ok: Number(c.balance) > 0, text: t('pos.giftCard.holds', { code: c.code, amount: money(c.balance) }) })
      if (Number(c.balance) > 0) onBalance(c.balance)
    },
    onError: (err) => setState({ ok: false, text: errorText(err) }),
  })
  return (
    <div className="pos-gift-code">
      <input className="input" autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX-XXXX" aria-label={t('pos.giftCard.codeN', { n })} value={value} onChange={(e) => (onChange(e.target.value), setState(null))} />
      <button type="button" className="btn sm" disabled={!value.trim() || check.isPending} onClick={() => check.mutate()}>
        {t('pos.giftCard.check')}
      </button>
      {state ? (
        <small className={state.ok ? 'muted' : 'field-error'} data-testid="gift-balance">
          {state.text}
        </small>
      ) : null}
    </div>
  )
}

export function DoneModal({ sale, money, onNext, nextLabel }: { sale: Sale; money: (v: string | number) => string; onNext: () => void; nextLabel?: string }) {
  const { t } = useTranslation()
  const paid = sale.status === 'paid'
  return (
    <Modal
      open
      onClose={onNext}
      title={paid ? t('pos.doneTitle') : t('pos.openTitle')}
      sub={paid ? t('pos.invoice', { no: sale.invoiceNo }) : t('pos.balanceLeft', { amount: money(sale.balance) })}
      icon={paid ? 'checkCircle' : 'receipt'}
      width={420}
      footer={
        <button type="button" className="btn accent" onClick={onNext} autoFocus>
          {nextLabel ?? t('pos.nextSale')}
        </button>
      }
    >
      <dl className="pos-totals" data-testid="done">
        <Row label={t('pos.total')} value={money(sale.total)} />
        <Row label={t('pos.paid')} value={money(sale.paidTotal)} />
        {sale.change && Number(sale.change) > 0 ? <Row grand label={t('pos.giveChange')} value={money(sale.change)} testId="give-change" /> : null}
      </dl>
      {sale.client?.name ? (
        <p className="muted">
          <Icon name="user" size={14} /> {sale.client.name}
        </p>
      ) : null}
      {sale.appointmentStatus === 'completed' ? <Chip tone="green">{t('pos.visitCompleted')}</Chip> : null}
      {sale.items?.some((i) => i.type === 'gift_card') ? (
        <ul className="pos-gift-codes" aria-label={t('pos.giftCard.issued')} data-testid="gift-codes">
          {sale.items
            .filter((i) => i.type === 'gift_card')
            .map((i, k) => (
              <li key={k}>
                <Icon name="gift" size={14} /> <strong>{i.name}</strong> <span className="muted">{money(i.total)}</span>
              </li>
            ))}
        </ul>
      ) : null}
      <ReceiptActions sale={sale} />
    </Modal>
  )
}
