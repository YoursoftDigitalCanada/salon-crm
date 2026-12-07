import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { loyaltyAdjustSchema } from '@salon/shared'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../../auth/kit'
import { Chip, Empty, Icon } from '../../../components/typed'
import { api } from '../../../lib/api'
import { useMoney } from '../../pos/money'

interface Entry {
  id: string
  points: number
  reason: 'earn' | 'refund' | 'void' | 'redeem' | 'redeem_back' | 'adjust'
  saleId: string | null
  invoiceNo: string | null
  note: string | null
  by: string | null
  createdAt: string
}
interface History {
  balance: number
  worth: string
  enabled: boolean
  data: Entry[]
}
const TONE: Record<Entry['reason'], string> = { earn: 'green', redeem: 'accent', redeem_back: 'muted', refund: 'amber', void: 'red', adjust: 'muted' }

/** A client's loyalty points: the balance, what it's worth at the till, every change, and (owners) adjusting it. */
export function Loyalty({ clientId, canAdjust }: { clientId: string; canAdjust: boolean }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const key = ['clients', clientId, 'loyalty']
  const q = useQuery({ queryKey: key, queryFn: () => api<History>(`/clients/${clientId}/loyalty`) })
  const [points, setPoints] = useState('')
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const when = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' }), [i18n.resolvedLanguage])
  const adjust = useMutation({
    mutationFn: (b: unknown) => api<{ balance: number }>(`/clients/${clientId}/loyalty`, { body: b }),
    onSuccess: () => {
      setPoints('')
      setNote('')
      void qc.invalidateQueries({ queryKey: key })
      void qc.invalidateQueries({ queryKey: ['clients'] })
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = loyaltyAdjustSchema.safeParse({ points: points.trim() === '' ? NaN : Number(points), note })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    adjust.mutate(p.data)
  }

  if (q.error) return <Alert tone="error">{errorText(q.error)}</Alert>
  if (!q.data) return null
  const h = q.data
  return (
    <div className="cl-notes">
      <div className="cl-loyalty-head">
        <strong data-testid="loyalty-balance">{t('clients.loyalty.balance', { count: h.balance })}</strong>
        <span className="muted">{t('clients.loyalty.worth', { amount: money(h.worth) })}</span>
        {!h.enabled ? <Chip>{t('clients.loyalty.off')}</Chip> : null}
      </div>
      {canAdjust ? (
        <form className="cl-note-form" onSubmit={submit} noValidate aria-label={t('clients.loyalty.adjust')}>
          <div className="cl-note-actions">
            <TextField label={t('clients.loyalty.points')} hint={t('clients.loyalty.pointsHint')} inputMode="numeric" value={points} onChange={(e) => setPoints(e.target.value)} error={errors.points} />
            <TextField label={t('clients.loyalty.note')} value={note} onChange={(e) => setNote(e.target.value)} error={errors.note} maxLength={200} />
            <button type="submit" className="btn accent" disabled={adjust.isPending}>
              <Icon name="check" size={16} /> {t('clients.loyalty.save')}
            </button>
          </div>
          {adjust.error && !Object.keys(apiFields(adjust.error)).length ? <Alert tone="error">{errorText(adjust.error)}</Alert> : null}
        </form>
      ) : null}
      {h.data.length ? (
        <ul className="cl-note-list" aria-label={t('clients.loyalty.history')}>
          {h.data.map((e) => (
            <li key={e.id} className="cl-note" data-testid="loyalty-entry">
              <div className="cl-note-head">
                <Chip tone={TONE[e.reason]}>{t(`clients.loyalty.reason.${e.reason}`)}</Chip>
                <strong className={e.points < 0 ? 'cl-points neg' : 'cl-points'}>{e.points > 0 ? `+${e.points}` : e.points}</strong>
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
        <Empty icon="star" title={t('clients.loyalty.empty')} />
      )}
    </div>
  )
}
