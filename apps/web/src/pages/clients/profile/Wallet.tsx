import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { walletAdjustSchema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../../auth/kit'
import { Chip, Empty, Icon } from '../../../components/typed'
import { api } from '../../../lib/api'
import { useMoney } from '../../pos/money'

interface Entry {
  id: string
  amount: string
  reason: 'top_up' | 'top_up_back' | 'spend' | 'spend_back' | 'adjust'
  saleId: string | null
  invoiceNo: string | null
  note: string | null
  by: string | null
  createdAt: string
}
const TONE: Record<Entry['reason'], string> = { top_up: 'green', top_up_back: 'amber', spend: 'accent', spend_back: 'muted', adjust: 'muted' }

/** A client's wallet credit: the balance, every change, and (owners) adding or taking off credit by hand. */
export function Wallet({ clientId, canAdjust }: { clientId: string; canAdjust: boolean }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const key = ['clients', clientId, 'wallet']
  const q = useQuery({ queryKey: key, queryFn: () => api<{ balance: string; data: Entry[] }>(`/clients/${clientId}/wallet`) })
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }), [i18n.resolvedLanguage])
  const adjust = useMutation({
    mutationFn: (b: unknown) => api<{ balance: string }>(`/clients/${clientId}/wallet`, { body: b }),
    onSuccess: () => {
      setAmount('')
      setNote('')
      void qc.invalidateQueries({ queryKey: ['clients'] })
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = walletAdjustSchema.safeParse({ amount, note })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    adjust.mutate(p.data)
  }

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return null
  const w = q.data
  return (
    <div className="cl-notes">
      <div className="cl-loyalty-head">
        <strong data-testid="wallet-balance">{money(w.balance)}</strong>
        <span className="muted">{t('clients.wallet.sub')}</span>
      </div>
      {canAdjust ? (
        <form className="cl-note-form" onSubmit={submit} noValidate aria-label={t('clients.wallet.adjust')}>
          <div className="cl-note-actions">
            <TextField label={t('clients.wallet.amount')} hint={t('clients.wallet.amountHint')} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} error={errors.amount} />
            <TextField label={t('clients.wallet.note')} value={note} onChange={(e) => setNote(e.target.value)} error={errors.note} maxLength={200} />
            <button type="submit" className="btn accent" disabled={adjust.isPending}>
              <Icon name="check" size={16} /> {t('clients.wallet.save')}
            </button>
          </div>
          {adjust.error && !Object.keys(apiFields(adjust.error)).length ? <Alert tone="error">{errorText(adjust.error)}</Alert> : null}
        </form>
      ) : null}
      {w.data.length ? (
        <ul className="cl-note-list" aria-label={t('clients.wallet.history')}>
          {w.data.map((e) => (
            <li key={e.id} className="cl-note" data-testid="wallet-entry">
              <div className="cl-note-head">
                <Chip tone={TONE[e.reason]}>{t(`clients.wallet.reason.${e.reason}`)}</Chip>
                <strong className={Number(e.amount) < 0 ? 'cl-points neg' : 'cl-points'}>{Number(e.amount) > 0 ? `+${money(e.amount)}` : `−${money(e.amount.replace('-', ''))}`}</strong>
                <small className="muted">
                  {e.invoiceNo ? `${e.invoiceNo} · ` : ''}
                  {e.by ? `${e.by} · ` : ''}
                  {when.format(new Date(e.createdAt))}
                </small>
              </div>
              {e.note ? <p>{e.note}</p> : null}
            </li>
          ))}
        </ul>
      ) : (
        <Empty icon="dollar" title={t('clients.wallet.empty')} body={t('clients.wallet.emptyBody')} />
      )}
    </div>
  )
}
