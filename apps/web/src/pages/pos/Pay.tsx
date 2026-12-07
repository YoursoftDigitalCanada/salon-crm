import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Chip, Icon, Modal } from '../../components/typed'
import { ApiError } from '../../lib/api'
import { cx } from '../../lib/format'
import { isMoney, type PaymentDraft, type Sale, tally, TILL_METHODS, type TillMethod } from './data'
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


/** Take payment of `due`: one or more ways; `submit` sends them (a new sale, or the rest of an open one). */
export function ChargeModal({
  due,
  submit,
  money,
  onClose,
  onDone,
}: {
  due: string
  submit: (payments: PaymentDraft[], key: string) => Promise<Sale>
  money: (v: string | number) => string
  onClose: () => void
  onDone: (s: Sale) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { session } = useAuth()
  const india = session?.tenant?.country === 'IN'
  const methods = TILL_METHODS.filter((m) => m !== 'upi' || india)
  const [payments, setPayments] = useState<PaymentDraft[]>([{ method: 'cash', amount: due }])
  // One key per checkout: a double tap or a retry after a dropped connection rings up one sale.
  const [key] = useState(() => crypto.randomUUID())
  const sum = tally(due, payments)
  const sell = useMutation({
    mutationFn: () => submit(payments.filter((p) => isMoney(p.amount) && Number(p.amount) > 0), key),
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: ['sales'] })
      void qc.invalidateQueries({ queryKey: ['calendar'] })
      void qc.invalidateQueries({ queryKey: ['register'] })
      onDone(s)
    },
  })
  const set = (i: number, p: Partial<PaymentDraft>) => setPayments((l) => l.map((x, j) => (j === i ? { ...x, ...p } : x)))
  const addMethod = (method: TillMethod) => setPayments((l) => [...l, { method, amount: sum.left }])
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
          <button type="button" className="btn accent" disabled={sell.isPending || sum.tooMuchNonCash || payments.some((p) => p.amount && !isMoney(p.amount))} onClick={() => sell.mutate()}>
            {sum.complete ? t('pos.complete') : t('pos.saveOpen')}
          </button>
        </>
      }
    >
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
      {!sum.complete && !sum.tooMuchNonCash ? <Alert tone="info">{t('pos.partHint')}</Alert> : null}
      {sell.error ? <Alert tone="error">{conflict ? t('pos.alreadyCheckedOut') : errorText(sell.error)}</Alert> : null}
    </Modal>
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
      <ReceiptActions sale={sale} />
    </Modal>
  )
}
