import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { formatRate, PROVINCES, provinceOf } from '@salon/domain'
import { taxRateCreateSchema, taxRateUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { PanelPending, Pick } from './common'
import '../../styles/pages/settings-salon.css'

interface Part {
  code: string
  name: string
  rate: string
}
interface TaxRate {
  id: string
  name: string
  rate: string
  components: Part[]
  isInclusive: boolean
  isDefault: boolean
  isProductDefault: boolean
}
const KEY = ['settings', 'tax'] as const
/** "18.0000" → "18", "8.8750" → "8.875". */
const pct = (r: string) => String(Number(r))
/** A rate saved without parts reads back as one part coded TAX: not worth listing. */
const realParts = (r: TaxRate) => (r.components.length === 1 && r.components[0]!.code === 'TAX' ? [] : r.components)
/** Field errors keyed by their whole path ("components.0.code"), so each part's inputs get their own message. */
const pathFields = (issues: { path: (string | number)[]; message: string }[]) => {
  const out: Record<string, string> = {}
  for (const i of issues) {
    const k = i.path.join('.')
    if (k && !out[k]) out[k] = i.message
  }
  return out
}

/** Settings → Tax: the salon's tax rates (GST, VAT…); the default applies to new services (PLAN.md §2 Settings "tax"). */
export default function TaxPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: KEY, queryFn: () => api<{ data: TaxRate[] }>('/tax-rates').then((r) => r.data) })
  const [editing, setEditing] = useState<string | null>(null)
  const [removing, setRemoving] = useState<TaxRate | null>(null)
  const { session } = useAuth()
  if (!q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />
  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      {canEdit && session?.tenant?.country === 'CA' ? <PresetCard /> : null}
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
                  <small>
                    {realParts(r).length ? `${realParts(r).map((c) => `${c.name} ${formatRate(c.rate)}%`).join(' + ')} · ` : ''}
                    {r.isInclusive ? t('settings.tax.inclusiveHint') : t('settings.tax.exclusiveHint')}
                  </small>
                </div>
                {r.isDefault ? <Chip tone="accent">{t('settings.tax.default')}</Chip> : null}
                {r.isProductDefault ? <Chip tone="blue">{t('settings.tax.defaultProducts')}</Chip> : null}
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
  const makeDefault = useMutation({
    mutationFn: (body: { isDefault: true } | { isProductDefault: true }) => api(`/tax-rates/${rate.id}`, { method: 'PATCH', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
  return (
    <div className="st-actions">
      {makeDefault.error ? <small className="field-error">{errorText(makeDefault.error)}</small> : null}
      {!rate.isDefault ? (
        <button type="button" className="btn ghost sm" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate({ isDefault: true })}>
          {t('settings.tax.makeDefault')}
        </button>
      ) : null}
      {!rate.isProductDefault ? (
        <button type="button" className="btn ghost sm" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate({ isProductDefault: true })}>
          {t('settings.tax.makeProductDefault')}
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

/** Add a rate (no `rate` given) or edit one in place. A rate can be split into parts printed as their own receipt lines. */
function RateForm({ rate, onDone }: { rate?: TaxRate; onDone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const empty = { name: '', rate: '', isInclusive: true, isDefault: false, isProductDefault: false }
  const [v, setV] = useState(rate ? { name: rate.name, rate: pct(rate.rate), isInclusive: rate.isInclusive, isDefault: rate.isDefault, isProductDefault: rate.isProductDefault } : empty)
  const [parts, setParts] = useState<Part[]>(rate ? realParts(rate).map((c) => ({ ...c, rate: formatRate(c.rate) })) : [])
  const [errors, setErrors] = useState<Record<string, string>>({})
  const save = useMutation({
    mutationFn: (body: unknown) => (rate ? api<TaxRate>(`/tax-rates/${rate.id}`, { method: 'PATCH', body }) : api<TaxRate>('/tax-rates', { body })),
    onSuccess: (saved) => {
      // Show the saved rate at once (the form closes now; the refetch also brings any default that moved).
      qc.setQueryData<TaxRate[]>(KEY, (old) => (old ? (old.some((x) => x.id === saved.id) ? old.map((x) => (x.id === saved.id ? saved : x)) : [...old, saved]) : old))
      void qc.invalidateQueries({ queryKey: KEY })
    },
  })
  const sum = (() => {
    try {
      return parts.length ? formatRate(parts.reduce((a, c) => a + Math.round(Number(c.rate || 0) * 10_000), 0) / 10_000) : null
    } catch {
      return null
    }
  })()
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = rate
      ? { name: v.name, isInclusive: v.isInclusive, components: parts, ...(parts.length ? {} : { rate: v.rate }) }
      : { ...v, components: parts, ...(parts.length ? { rate: undefined } : {}) }
    const p = rate ? taxRateUpdateSchema.safeParse(body) : taxRateCreateSchema.safeParse(body)
    if (!p.success) return setErrors(pathFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      if (!rate) {
        setV(empty)
        setParts([])
      }
      onDone()
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const label = rate ? t('settings.tax.editOne', { name: rate.name }) : t('settings.tax.add')
  const setPart = (i: number, k: keyof Part) => (e: { target: { value: string } }) => setParts(parts.map((c, j) => (j === i ? { ...c, [k]: e.target.value } : c)))
  return (
    <form className="form st-fields st-rate-form" onSubmit={onSubmit} noValidate aria-label={label}>
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      <div className="field-row">
        <TextField label={t('settings.tax.name')} name="name" placeholder="GST" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} error={errors.name} maxLength={60} autoFocus={!!rate} />
        {parts.length ? (
          <div className="field">
            <span className="field-label">{t('settings.tax.rate')}</span>
            <output className="input st-sum" data-testid="parts-sum">
              {sum ?? '—'}
            </output>
            {errors.rate ? <small className="field-error">{errors.rate}</small> : <small className="field-hint">{t('settings.tax.total')}</small>}
          </div>
        ) : (
          <TextField label={t('settings.tax.rate')} name="rate" inputMode="decimal" placeholder="18" value={v.rate} onChange={(e) => setV({ ...v, rate: e.target.value })} error={errors.rate} />
        )}
      </div>
      {parts.length ? (
        <fieldset className="st-parts">
          <legend className="field-label">{t('settings.tax.parts')}</legend>
          {parts.map((c, i) => (
            <div className="field-row three st-part" key={i}>
              <TextField label={t('settings.tax.partCode', { n: i + 1 })} value={c.code} placeholder="GST" maxLength={8} onChange={setPart(i, 'code')} error={errors[`components.${i}.code`]} />
              <TextField label={t('settings.tax.partName', { n: i + 1 })} value={c.name} placeholder="GST" maxLength={30} onChange={setPart(i, 'name')} error={errors[`components.${i}.name`]} />
              <TextField label={t('settings.tax.partRate', { n: i + 1 })} value={c.rate} inputMode="decimal" placeholder="5" onChange={setPart(i, 'rate')} error={errors[`components.${i}.rate`]} />
              <button type="button" className="btn ghost sm" aria-label={t('settings.tax.removePart', { n: i + 1 })} onClick={() => setParts(parts.filter((_, j) => j !== i))}>
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
          {errors.components ? <small className="field-error">{errors.components}</small> : null}
        </fieldset>
      ) : null}
      {parts.length < 3 ? (
        <div className="st-actions">
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => setParts(parts.length ? [...parts, { code: '', name: '', rate: '' }] : [{ code: '', name: v.name, rate: v.rate }, { code: '', name: '', rate: '' }])}
          >
            <Icon name="plus" size={14} /> {parts.length ? t('settings.tax.addPart') : t('settings.tax.split')}
          </button>
        </div>
      ) : null}
      <label className="st-check">
        <input type="checkbox" checked={v.isInclusive} onChange={(e) => setV({ ...v, isInclusive: e.target.checked })} />
        <span>
          {t('settings.tax.inclusive')}
          <small className="field-hint">{t('settings.tax.inclusiveExplain')}</small>
        </span>
      </label>
      {!rate ? (
        <>
          <label className="st-check">
            <input type="checkbox" checked={v.isDefault} onChange={(e) => setV({ ...v, isDefault: e.target.checked })} />
            <span>{t('settings.tax.makeDefaultCheck')}</span>
          </label>
          <label className="st-check">
            <input type="checkbox" checked={v.isProductDefault} onChange={(e) => setV({ ...v, isProductDefault: e.target.checked })} />
            <span>{t('settings.tax.makeProductDefaultCheck')}</span>
          </label>
        </>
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

/**
 * Canada: fill in the rates for a province (GST / HST and the provincial tax), as the defaults for new services and
 * products. Provincial tax on services is off unless asked (Quebec's QST always applies): the rules for personal
 * services differ by province, so the salon (or its accountant) decides.
 */
function PresetCard() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [province, setProvince] = useState('')
  const [onServices, setOnServices] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const p = provinceOf(province || 'XX')
  const apply = useMutation({
    mutationFn: () => api('/tax-rates/presets', { body: { province, provincialOnServices: onServices } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['settings'] }),
  })
  const run = async () => {
    if (!p) return setErrors({ province: t('settings.tax.pickProvince') })
    setErrors({})
    try {
      await apply.mutateAsync()
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = apply.error && !Object.keys(apiFields(apply.error)).length ? errorText(apply.error) : null
  const optional = p?.provincial && p.code !== 'QC' ? p.provincial : null
  return (
    <Card className="st-card" d={80}>
      <CardHead title={t('settings.tax.presetTitle')} sub={t('settings.tax.presetSub')} />
      <div className="form st-fields">
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        {apply.isSuccess && p ? <Alert tone="success">{t('settings.tax.applied', { province: p.name })}</Alert> : null}
        <Pick
          label={t('settings.tax.province')}
          value={province}
          error={errors.province}
          onChange={(v) => {
            setProvince(v)
            apply.reset()
          }}
        >
          <option value="">{t('settings.tax.pickProvince')}</option>
          {PROVINCES.map((x) => (
            <option key={x.code} value={x.code}>
              {x.name} ({[x.federal, x.provincial].filter(Boolean).map((c) => `${c!.name} ${c!.rate}%`).join(' + ')})
            </option>
          ))}
        </Pick>
        {optional ? (
          <label className="st-check">
            <input type="checkbox" checked={onServices} onChange={(e) => setOnServices(e.target.checked)} />
            <span>
              {t('settings.tax.provincialOnServices', { tax: optional.name })}
              <small className="field-hint">{t('settings.tax.provincialHint', { tax: optional.name })}</small>
            </span>
          </label>
        ) : null}
        <div className="st-actions">
          <button type="button" className="btn soft" disabled={apply.isPending} onClick={() => void run()}>
            <Icon name="check" size={14} stroke={2.4} /> {t('settings.tax.apply')}
          </button>
        </div>
      </div>
    </Card>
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
