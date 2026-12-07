import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type LoyaltySettings, loyaltySettingsSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { useMoney } from '../pos/money'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'

interface Form {
  enabled: boolean
  earnPerUnit: string
  pointValue: string
  minRedeem: string
  maxRedeemPct: string
}
const LOYALTY_KEY = ['settings', 'loyalty'] as const
const formOf = (s: LoyaltySettings): Form => ({ ...s, minRedeem: String(s.minRedeem), maxRedeemPct: String(s.maxRedeemPct) })
const num = (s: string) => (s.trim() === '' ? NaN : Number(s))
const toBody = (f: Form) => ({ ...f, minRedeem: num(f.minRedeem), maxRedeemPct: num(f.maxRedeemPct) })

/**
 * Settings → Loyalty (PLAN.md §2G "Loyalty points"): whether clients earn points, how many for each 1.00 they spend
 * (before tax), what a point is worth when they pay with points, from how many at a time and for how much of a sale.
 */
export default function LoyaltyPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const qc = useQueryClient()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: LOYALTY_KEY, queryFn: () => api<LoyaltySettings>('/loyalty-settings') })
  const base = useMemo(() => (q.data ? formOf(q.data) : null), [q.data])
  const [edits, setEdits] = useState<Form | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const save = useMutation({ mutationFn: (body: unknown) => api<LoyaltySettings>('/loyalty-settings', { method: 'PUT', body }), onSuccess: (r) => qc.setQueryData(LOYALTY_KEY, r) })
  if (!base) return <PanelPending error={q.error} retry={() => void q.refetch()} />

  const v = edits ?? base
  const dirty = JSON.stringify(v) !== JSON.stringify(base)
  const set = <K extends keyof Form>(k: K, value: Form[K]) => {
    setSaved(false)
    setEdits({ ...v, [k]: value })
  }
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = loyaltySettingsSchema.safeParse(toBody(v))
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setEdits(null)
      setSaved(true)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const field = (k: Exclude<keyof Form, 'enabled'>, extra: { inputMode?: 'decimal' | 'numeric' } = {}) => (
    <TextField label={t(`settings.loyalty.${k}`)} hint={t(`settings.loyalty.${k}Hint`)} name={k} value={v[k]} onChange={(e) => set(k, e.target.value)} error={errors[k]} {...extra} />
  )
  // An example from what's typed (when it adds up).
  const p = loyaltySettingsSchema.safeParse(toBody(v))
  const example = p.success
    ? t('settings.loyalty.example', {
        points: Math.floor(100 * Number(p.data.earnPerUnit) + 1e-9),
        spend: money(100),
        worth: money(Math.floor(100 * Number(p.data.earnPerUnit) + 1e-9) * Number(p.data.pointValue)),
        min: p.data.minRedeem,
      })
    : null

  return (
    <form onSubmit={onSubmit} noValidate aria-label={t('settings.loyalty.title')} className="st-stack">
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
      <fieldset disabled={!canEdit || save.isPending} className="st-fieldset">
        <Card className="st-card" d={120}>
          <CardHead title={t('settings.loyalty.title')} sub={t('settings.loyalty.sub')} />
          <div className="form st-fields">
            <label className="st-row st-switch">
              <span className="st-row-ic">
                <Icon name="star" size={18} />
              </span>
              <div>
                <strong>{t('settings.loyalty.enabled')}</strong>
                <small>{t('settings.loyalty.enabledHint')}</small>
              </div>
              <input type="checkbox" checked={v.enabled} onChange={(e) => set('enabled', e.target.checked)} />
            </label>
            <div className="field-row">
              {field('earnPerUnit', { inputMode: 'decimal' })}
              {field('pointValue', { inputMode: 'decimal' })}
            </div>
            <div className="field-row">
              {field('minRedeem', { inputMode: 'numeric' })}
              {field('maxRedeemPct', { inputMode: 'numeric' })}
            </div>
            {example ? (
              <p className="muted" data-testid="loyalty-example">
                {example}
              </p>
            ) : null}
          </div>
        </Card>
      </fieldset>
      {canEdit ? (
        <div className="st-actions">
          <button type="button" className="btn ghost" disabled={!dirty || save.isPending} onClick={() => (setEdits(null), setErrors({}))}>
            {t('settings.reset')}
          </button>
          <button type="submit" className="btn accent" disabled={!dirty || save.isPending}>
            <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
          </button>
        </div>
      ) : null}
    </form>
  )
}
