import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { taxRateCreateSchema, taxRateUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'

interface TaxRate {
  id: string
  name: string
  rate: string
  isInclusive: boolean
  isDefault: boolean
}
const KEY = ['settings', 'tax'] as const
/** "18.0000" → "18", "8.8750" → "8.875". */
const pct = (r: string) => String(Number(r))

/** Settings → Tax: the salon's tax rates (GST, VAT…); the default applies to new services (PLAN.md §2 Settings "tax"). */
export default function TaxPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: KEY, queryFn: () => api<{ data: TaxRate[] }>('/tax-rates').then((r) => r.data) })
  const [editing, setEditing] = useState<string | null>(null)
  const [removing, setRemoving] = useState<TaxRate | null>(null)
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      <Card className="st-card" d={120}>
        <CardHead title={t('settings.tax.title')} sub={t('settings.tax.sub')} />
        {q.data.length === 0 ? <p className="field-hint">{t('settings.tax.none')}</p> : null}
        <ul className="st-list" aria-label={t('settings.tax.title')}>
          {q.data.map((r) =>
            editing === r.id ? (
              <li key={r.id}>
                <RateForm rate={r} onDone={() => setEditing(null)} />
              </li>
            ) : (
              <li key={r.id} className="st-row">
                <span className="st-row-ic">
                  <Icon name="percent" size={18} />
                </span>
                <div>
                  <strong>
                    {r.name} · {pct(r.rate)}%
                  </strong>
                  <small>{r.isInclusive ? t('settings.tax.inclusiveHint') : t('settings.tax.exclusiveHint')}</small>
                </div>
                {r.isDefault ? <Chip tone="accent">{t('settings.tax.default')}</Chip> : null}
                {canEdit ? <RowActions rate={r} onEdit={() => setEditing(r.id)} onRemove={() => setRemoving(r)} /> : null}
              </li>
            ),
          )}
        </ul>
      </Card>
      {canEdit ? (
        <Card className="st-card" d={200}>
          <CardHead title={t('settings.tax.add')} sub={t('settings.tax.addSub')} />
          <RateForm onDone={() => undefined} />
        </Card>
      ) : null}
      {removing ? <RemoveRate rate={removing} onClose={() => setRemoving(null)} /> : null}
    </>
  )
}

function RowActions({ rate, onEdit, onRemove }: { rate: TaxRate; onEdit: () => void; onRemove: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const makeDefault = useMutation({ mutationFn: () => api(`/tax-rates/${rate.id}`, { method: 'PATCH', body: { isDefault: true } }), onSuccess: () => qc.invalidateQueries({ queryKey: KEY }) })
  return (
    <div className="st-actions">
      {makeDefault.error ? <small className="field-error">{errorText(makeDefault.error)}</small> : null}
      {!rate.isDefault ? (
        <button type="button" className="btn ghost sm" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate()}>
          {t('settings.tax.makeDefault')}
        </button>
      ) : null}
      <button type="button" className="btn ghost sm" onClick={onEdit} aria-label={t('settings.tax.editOne', { name: rate.name })}>
        <Icon name="pencil" size={14} />
      </button>
      <button type="button" className="btn ghost sm" onClick={onRemove} aria-label={t('settings.tax.removeOne', { name: rate.name })}>
        <Icon name="trash" size={14} />
      </button>
    </div>
  )
}

/** Add a rate (no `rate` given) or edit one in place. */
function RateForm({ rate, onDone }: { rate?: TaxRate; onDone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const empty = { name: '', rate: '', isInclusive: true, isDefault: false }
  const [v, setV] = useState(rate ? { name: rate.name, rate: pct(rate.rate), isInclusive: rate.isInclusive, isDefault: rate.isDefault } : empty)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => (rate ? api<TaxRate>(`/tax-rates/${rate.id}`, { method: 'PATCH', body }) : api<TaxRate>('/tax-rates', { body })),
    onSuccess: (saved) => {
      // Show the saved rate at once (the form closes now; the refetch also brings any default that moved).
      qc.setQueryData<TaxRate[]>(KEY, (old) => (old ? (old.some((x) => x.id === saved.id) ? old.map((x) => (x.id === saved.id ? saved : x)) : [...old, saved]) : old))
      void qc.invalidateQueries({ queryKey: KEY })
    },
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = rate ? taxRateUpdateSchema.safeParse({ name: v.name, rate: v.rate, isInclusive: v.isInclusive }) : taxRateCreateSchema.safeParse(v)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      if (!rate) setV(empty)
      onDone()
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const label = rate ? t('settings.tax.editOne', { name: rate.name }) : t('settings.tax.add')
  return (
    <form className="form st-fields st-rate-form" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      <div className="field-row">
        <TextField label={t('settings.tax.name')} name="name" placeholder="GST" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} error={errors.name} maxLength={60} autoFocus={!!rate} />
        <TextField label={t('settings.tax.rate')} name="rate" inputMode="decimal" placeholder="18" value={v.rate} onChange={(e) => setV({ ...v, rate: e.target.value })} error={errors.rate} />
      </div>
      <label className="st-check">
        <input type="checkbox" checked={v.isInclusive} onChange={(e) => setV({ ...v, isInclusive: e.target.checked })} />
        <span>
          {t('settings.tax.inclusive')}
          <small className="field-hint">{t('settings.tax.inclusiveExplain')}</small>
        </span>
      </label>
      {!rate ? (
        <label className="st-check">
          <input type="checkbox" checked={v.isDefault} onChange={(e) => setV({ ...v, isDefault: e.target.checked })} />
          <span>{t('settings.tax.makeDefaultCheck')}</span>
        </label>
      ) : null}
      <div className="st-actions">
        {rate ? (
          <button type="button" className="btn ghost" onClick={onDone}>
            {t('settings.cancel')}
          </button>
        ) : null}
        <button type="submit" className="btn accent" disabled={save.isPending}>
          {rate ? (
            <>
              <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
            </>
          ) : (
            <>
              <Icon name="plus" size={14} stroke={2.6} /> {t('settings.tax.add')}
            </>
          )}
        </button>
      </div>
    </form>
  )
}

function RemoveRate({ rate, onClose }: { rate: TaxRate; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const remove = useMutation({ mutationFn: () => api(`/tax-rates/${rate.id}`, { method: 'DELETE' }), onSuccess: () => (qc.invalidateQueries({ queryKey: ['settings'] }), onClose()) })
  return (
    <Modal
      open
      onClose={onClose}
      title={t('settings.tax.removeTitle', { name: rate.name })}
      sub={t('settings.tax.removeBody')}
      icon="trash"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {t('settings.tax.remove')}
          </button>
        </>
      }
    >
      {remove.error ? <Alert tone="error">{errorText(remove.error)}</Alert> : null}
    </Modal>
  )
}
