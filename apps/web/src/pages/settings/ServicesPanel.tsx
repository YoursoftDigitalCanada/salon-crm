import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { DEPOSIT_MODES, PRICE_TYPES, resourceCreateSchema, serviceCategoryCreateSchema, serviceCreateSchema, serviceUpdateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal } from '../../components/typed'
import { api } from '../../lib/api'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'

interface Service {
  id: string
  name: string
  description: string | null
  categoryId: string | null
  durationMin: number
  bufferBeforeMin: number
  bufferAfterMin: number
  price: string
  priceType: (typeof PRICE_TYPES)[number]
  taxRateId: string | null
  color: string | null
  capacity: number
  onlineBookable: boolean
  depositOverride: { mode: (typeof DEPOSIT_MODES)[number]; value: string } | null
  isActive: boolean
  sacCode: string | null
  rebookIntervalDays: number | null
  resourceIds: string[]
}
interface Category {
  id: string
  name: string
}
interface Resource {
  id: string
  name: string
  type: string | null
  branchId: string | null
}
interface TaxRate {
  id: string
  name: string
  rate: string
  isDefault: boolean
}
interface Branch {
  id: string
  name: string
}

const K = {
  services: ['settings', 'services'] as const,
  categories: ['settings', 'categories'] as const,
  resources: ['settings', 'resources'] as const,
  tax: ['settings', 'tax'] as const,
  branches: ['settings', 'branches'] as const,
}
const list = <T,>(path: string) => () => api<{ data: T[] }>(path).then((r) => r.data)
const SWATCHES = ['#7c5cff', '#4f7cff', '#14b8a6', '#22c55e', '#f59e0b', '#f43f5e', '#ec4899', '#64748b']

function useMoney() {
  const { session } = useAuth()
  const { i18n } = useTranslation()
  const currency = session?.tenant?.currency ?? 'INR'
  return useMemo(() => {
    const f = new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'currency', currency })
    return { format: (v: string) => f.format(Number(v)), currency }
  }, [currency, i18n.resolvedLanguage])
}

/** Settings → Services: the service menu, its categories, and the rooms/chairs/machines services need (PLAN.md §2). */
export default function ServicesPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const canEdit = can('settings.manage')
  const services = useQuery({ queryKey: K.services, queryFn: list<Service>('/services') })
  const categories = useQuery({ queryKey: K.categories, queryFn: list<Category>('/service-categories') })
  const resources = useQuery({ queryKey: K.resources, queryFn: list<Resource>('/resources') })
  const tax = useQuery({ queryKey: K.tax, queryFn: list<TaxRate>('/tax-rates') })
  const branches = useQuery({ queryKey: K.branches, queryFn: list<Branch>('/branches') })
  const all = [services, categories, resources, tax, branches]
  const failed = all.find((q) => q.isError)
  if (all.some((q) => !q.data)) return <PanelPending error={failed?.error} retry={() => all.forEach((q) => void q.refetch())} />
  const ctx = { services: services.data!, categories: categories.data!, resources: resources.data!, tax: tax.data!, branches: branches.data!, canEdit }
  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      <ServicesCard {...ctx} />
      <CategoriesCard {...ctx} />
      <ResourcesCard {...ctx} />
    </>
  )
}

type Ctx = { services: Service[]; categories: Category[]; resources: Resource[]; tax: TaxRate[]; branches: Branch[]; canEdit: boolean }

function useInvalidate() {
  const qc = useQueryClient()
  return () => void qc.invalidateQueries({ queryKey: ['settings'] })
}

/* ---------------- services ---------------- */

function ServicesCard({ services, categories, resources, tax, canEdit }: Ctx) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const invalidate = useInvalidate()
  const [editing, setEditing] = useState<Service | 'new' | null>(null)
  const [removing, setRemoving] = useState<Service | null>(null)
  const reorder = useMutation({ mutationFn: (ids: string[]) => api('/services/reorder', { method: 'PATCH', body: { ids } }), onSuccess: invalidate })
  // Grouped by category in the menu's order; uncategorised last.
  const groups = [...categories.map((c) => ({ id: c.id, name: c.name })), { id: null, name: t('settings.services.uncategorised') }]
    .map((g) => ({ ...g, items: services.filter((s) => s.categoryId === g.id) }))
    .filter((g) => g.items.length)
  const move = (s: Service, dir: -1 | 1) => {
    const group = services.filter((x) => x.categoryId === s.categoryId)
    const i = group.findIndex((x) => x.id === s.id)
    const other = group[i + dir]
    if (!other) return
    const ids = services.map((x) => x.id)
    const a = ids.indexOf(s.id)
    const b = ids.indexOf(other.id)
    ;[ids[a], ids[b]] = [ids[b]!, ids[a]!]
    reorder.mutate(ids)
  }
  const price = (s: Service) => (s.priceType === 'free' ? t('settings.services.free') : s.priceType === 'from' ? t('settings.services.fromPrice', { price: money.format(s.price) }) : money.format(s.price))
  return (
    <Card className="st-card" d={120}>
      <CardHead title={t('settings.services.title')} sub={t('settings.services.sub')}>
        {canEdit ? (
          <button type="button" className="btn accent sm" onClick={() => setEditing('new')}>
            <Icon name="plus" size={14} stroke={2.6} /> {t('settings.services.add')}
          </button>
        ) : null}
      </CardHead>
      {reorder.error ? <Alert tone="error">{errorText(reorder.error)}</Alert> : null}
      {services.length === 0 ? <p className="field-hint">{t('settings.services.none')}</p> : null}
      {groups.map((g) => (
        <section key={g.id ?? 'none'} aria-label={g.name}>
          <h4 className="st-group-title">{g.name}</h4>
          <ul className="st-list">
            {g.items.map((s, i) => (
              <li key={s.id} className="st-row" data-testid="service-row">
                <span className="st-dot" style={{ background: s.color ?? 'var(--soft-2)' }} aria-hidden="true" />
                <div>
                  <strong>{s.name}</strong>
                  <small>
                    {t('settings.services.minutes', { count: s.durationMin })} · {price(s)}
                  </small>
                </div>
                {!s.isActive ? <Chip>{t('settings.services.inactive')}</Chip> : !s.onlineBookable ? <Chip>{t('settings.services.notOnline')}</Chip> : null}
                {s.capacity > 1 ? <Chip tone="accent">{t('settings.services.group', { count: s.capacity })}</Chip> : null}
                {canEdit ? (
                  <div className="st-actions">
                    <button type="button" className="btn ghost sm" disabled={i === 0 || reorder.isPending} onClick={() => move(s, -1)} aria-label={t('settings.services.moveUp', { name: s.name })}>
                      <Icon name="arrowUp" size={14} />
                    </button>
                    <button type="button" className="btn ghost sm" disabled={i === g.items.length - 1 || reorder.isPending} onClick={() => move(s, 1)} aria-label={t('settings.services.moveDown', { name: s.name })}>
                      <Icon name="arrowDown" size={14} />
                    </button>
                    <button type="button" className="btn ghost sm" onClick={() => setEditing(s)} aria-label={t('settings.services.editOne', { name: s.name })}>
                      <Icon name="pencil" size={14} />
                    </button>
                    <button type="button" className="btn ghost sm" onClick={() => setRemoving(s)} aria-label={t('settings.services.removeOne', { name: s.name })}>
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {editing ? <ServiceForm service={editing === 'new' ? null : editing} categories={categories} resources={resources} tax={tax} onClose={() => setEditing(null)} /> : null}
      {removing ? (
        <Confirm
          title={t('settings.services.removeTitle', { name: removing.name })}
          body={t('settings.services.removeBody')}
          action={t('settings.services.remove')}
          run={() => api(`/services/${removing.id}`, { method: 'DELETE' })}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

type DepositChoice = 'policy' | (typeof DEPOSIT_MODES)[number]
interface ServiceForm {
  name: string
  description: string
  categoryId: string
  durationMin: string
  price: string
  priceType: Service['priceType']
  taxRateId: string
  bufferBeforeMin: string
  bufferAfterMin: string
  capacity: string
  color: string | null
  onlineBookable: boolean
  isActive: boolean
  deposit: DepositChoice
  depositValue: string
  sacCode: string
  rebookIntervalDays: string
  resourceIds: string[]
}
const n = (s: string) => (s.trim() === '' ? NaN : Number(s))

function ServiceForm({ service, categories, resources, tax, onClose }: { service: Service | null; categories: Category[]; resources: Resource[]; tax: TaxRate[]; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const invalidate = useInvalidate()
  const defaultTax = tax.find((r) => r.isDefault)?.id ?? ''
  const [v, setV] = useState<ServiceForm>(() => ({
    name: service?.name ?? '',
    description: service?.description ?? '',
    categoryId: service?.categoryId ?? '',
    durationMin: String(service?.durationMin ?? 45),
    price: service ? String(Number(service.price)) : '',
    priceType: service?.priceType ?? 'fixed',
    taxRateId: service ? (service.taxRateId ?? '') : defaultTax,
    bufferBeforeMin: String(service?.bufferBeforeMin ?? 0),
    bufferAfterMin: String(service?.bufferAfterMin ?? 0),
    capacity: String(service?.capacity ?? 1),
    color: service?.color ?? null,
    onlineBookable: service?.onlineBookable ?? true,
    isActive: service?.isActive ?? true,
    deposit: service?.depositOverride?.mode ?? 'policy',
    depositValue: service?.depositOverride ? String(Number(service.depositOverride.value)) : '',
    sacCode: service?.sacCode ?? '',
    rebookIntervalDays: service?.rebookIntervalDays ? String(service.rebookIntervalDays) : '',
    resourceIds: service?.resourceIds ?? [],
  }))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const set = <K extends keyof ServiceForm>(k: K, value: ServiceForm[K]) => setV((cur) => ({ ...cur, [k]: value }))
  const qc = useQueryClient()
  const save = useMutation({
    mutationFn: (body: unknown) => (service ? api<Service>(`/services/${service.id}`, { method: 'PATCH', body }) : api<Service>('/services', { body })),
    onSuccess: (saved) => {
      // Put the saved service in the list before closing, so reopening it right away shows what was saved, not the
      // list from before (the refetch below may still be on its way).
      qc.setQueryData<Service[]>(K.services, (old) => (old ? (old.some((x) => x.id === saved.id) ? old.map((x) => (x.id === saved.id ? saved : x)) : [...old, saved]) : old))
      invalidate()
      onClose()
    },
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const body = {
      name: v.name,
      description: v.description,
      categoryId: v.categoryId || null,
      durationMin: n(v.durationMin),
      price: v.priceType === 'free' ? '0' : v.price,
      priceType: v.priceType,
      taxRateId: v.taxRateId || null,
      bufferBeforeMin: n(v.bufferBeforeMin),
      bufferAfterMin: n(v.bufferAfterMin),
      capacity: n(v.capacity),
      color: v.color,
      onlineBookable: v.onlineBookable,
      isActive: v.isActive,
      depositOverride: v.deposit === 'policy' ? null : { mode: v.deposit, value: v.deposit === 'percent' || v.deposit === 'fixed' ? v.depositValue : '0' },
      sacCode: v.sacCode,
      rebookIntervalDays: v.rebookIntervalDays.trim() === '' ? null : n(v.rebookIntervalDays),
      resourceIds: v.resourceIds,
    }
    const p = (service ? serviceUpdateSchema : serviceCreateSchema).safeParse(body)
    if (!p.success) return setErrors(fieldsOf(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = service ? t('settings.services.editOne', { name: service.name }) : t('settings.services.add')
  return (
    <Modal open onClose={onClose} title={title} icon="tag" width={680}>
      <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={title}>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="field-row">
          <TextField label={t('settings.services.name')} name="name" value={v.name} onChange={(e) => set('name', e.target.value)} error={errors.name} maxLength={120} autoFocus />
          <Pick label={t('settings.services.category')} value={v.categoryId} onChange={(x) => set('categoryId', x)} error={errors.categoryId}>
            <option value="">{t('settings.services.noCategory')}</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Pick>
        </div>
        <div className="field-row">
          <TextField label={t('settings.services.duration')} name="durationMin" type="number" inputMode="numeric" min={5} max={720} step={5} value={v.durationMin} onChange={(e) => set('durationMin', e.target.value)} error={errors.durationMin} />
          <Pick label={t('settings.services.priceType')} value={v.priceType} onChange={(x) => set('priceType', x as ServiceForm['priceType'])}>
            {PRICE_TYPES.map((p) => (
              <option key={p} value={p}>
                {t(`settings.services.priceTypes.${p}`)}
              </option>
            ))}
          </Pick>
        </div>
        <div className="field-row">
          {v.priceType !== 'free' ? (
            <TextField label={t('settings.services.price', { currency: money.currency })} name="price" inputMode="decimal" value={v.price} onChange={(e) => set('price', e.target.value)} error={errors.price} />
          ) : (
            <span />
          )}
          <Pick label={t('settings.services.tax')} value={v.taxRateId} onChange={(x) => set('taxRateId', x)} error={errors.taxRateId}>
            <option value="">{t('settings.services.noTax')}</option>
            {tax.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {Number(r.rate)}%
              </option>
            ))}
          </Pick>
        </div>
        <div className="field-row">
          <TextField label={t('settings.services.bufferBefore')} name="bufferBeforeMin" type="number" inputMode="numeric" min={0} max={240} value={v.bufferBeforeMin} onChange={(e) => set('bufferBeforeMin', e.target.value)} error={errors.bufferBeforeMin} />
          <TextField label={t('settings.services.bufferAfter')} name="bufferAfterMin" type="number" inputMode="numeric" min={0} max={240} value={v.bufferAfterMin} onChange={(e) => set('bufferAfterMin', e.target.value)} error={errors.bufferAfterMin} hint={t('settings.services.bufferHint')} />
        </div>
        <div className="field-row">
          <TextField label={t('settings.services.capacity')} name="capacity" type="number" inputMode="numeric" min={1} max={100} value={v.capacity} onChange={(e) => set('capacity', e.target.value)} error={errors.capacity} hint={t('settings.services.capacityHint')} />
          <TextField label={t('settings.services.rebook')} name="rebookIntervalDays" type="number" inputMode="numeric" min={1} max={730} value={v.rebookIntervalDays} onChange={(e) => set('rebookIntervalDays', e.target.value)} error={errors.rebookIntervalDays} hint={t('settings.services.rebookHint')} />
        </div>
        <div className="field-row">
          <Pick label={t('settings.services.deposit')} value={v.deposit} onChange={(x) => set('deposit', x as DepositChoice)}>
            <option value="policy">{t('settings.services.depositPolicy')}</option>
            {DEPOSIT_MODES.map((m) => (
              <option key={m} value={m}>
                {t(`settings.booking.depositModes.${m}`)}
              </option>
            ))}
          </Pick>
          {v.deposit === 'percent' || v.deposit === 'fixed' ? (
            <TextField
              label={v.deposit === 'percent' ? t('settings.booking.depositPercent') : t('settings.booking.depositAmount', { currency: money.currency })}
              name="depositValue"
              inputMode="decimal"
              value={v.depositValue}
              onChange={(e) => set('depositValue', e.target.value)}
              error={errors['depositOverride.value']}
            />
          ) : (
            <span />
          )}
        </div>
        <TextField label={t('settings.services.sac')} name="sacCode" inputMode="numeric" maxLength={6} placeholder="999721" value={v.sacCode} onChange={(e) => set('sacCode', e.target.value)} error={errors.sacCode} hint={t('settings.services.sacHint')} />
        <div className="field">
          <span className="field-label">{t('settings.services.colour')}</span>
          <div className="swatches">
            <button type="button" className="swatch none" aria-pressed={v.color === null} onClick={() => set('color', null)}>
              {t('settings.services.noColour')}
            </button>
            {SWATCHES.map((c) => (
              <button key={c} type="button" className="swatch" style={{ background: c }} aria-label={c} aria-pressed={v.color === c} onClick={() => set('color', c)} />
            ))}
          </div>
        </div>
        {resources.length ? (
          <fieldset className="st-fieldset">
            <legend className="field-label">{t('settings.services.needs')}</legend>
            <div className="st-checks">
              {resources.map((r) => (
                <label key={r.id} className="st-check">
                  <input type="checkbox" checked={v.resourceIds.includes(r.id)} onChange={(e) => set('resourceIds', e.target.checked ? [...v.resourceIds, r.id] : v.resourceIds.filter((x) => x !== r.id))} />
                  <span>{r.name}</span>
                </label>
              ))}
            </div>
            {errors.resourceIds ? <small className="field-error">{errors.resourceIds}</small> : null}
          </fieldset>
        ) : null}
        <div className="field">
          <label className="field-label" htmlFor="sv-desc">
            {t('settings.services.description')}
          </label>
          <textarea id="sv-desc" className="input" rows={3} maxLength={2000} value={v.description} onChange={(e) => set('description', e.target.value)} />
        </div>
        <label className="st-check">
          <input type="checkbox" checked={v.onlineBookable} onChange={(e) => set('onlineBookable', e.target.checked)} />
          <span>{t('settings.services.online')}</span>
        </label>
        <label className="st-check">
          <input type="checkbox" checked={v.isActive} onChange={(e) => set('isActive', e.target.checked)} />
          <span>
            {t('settings.services.active')}
            <small className="field-hint">{t('settings.services.activeHint')}</small>
          </span>
        </label>
        <div className="st-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" className="btn accent" disabled={save.isPending}>
            <Icon name="check" size={16} stroke={2.4} /> {service ? t('settings.saveChanges') : t('settings.services.add')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

/** Field errors keyed by full path for nested ones (depositOverride.value), top-level name otherwise. */
function fieldsOf(issues: { path: (string | number)[]; message: string }[]): Record<string, string> {
  const out = zodFields(issues)
  for (const i of issues) if (i.path[0] === 'depositOverride' && i.path.length > 1) out[i.path.join('.')] ??= i.message
  return out
}

function Pick({ label, value, onChange, error, children }: { label: string; value: string; onChange: (v: string) => void; error?: string; children: React.ReactNode }) {
  const id = `pk-${label.replace(/\W+/g, '-').toLowerCase()}`
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className={error ? 'input invalid' : 'input'} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      {error ? <small className="field-error">{error}</small> : null}
    </div>
  )
}

function Confirm({ title, body, action, run, onClose }: { title: string; body: string; action: string; run: () => Promise<unknown>; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const invalidate = useInvalidate()
  const m = useMutation({ mutationFn: run, onSuccess: () => (invalidate(), onClose()) })
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      sub={body}
      icon="trash"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={m.isPending} onClick={() => m.mutate()}>
            {action}
          </button>
        </>
      }
    >
      {m.error ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
    </Modal>
  )
}

/* ---------------- categories ---------------- */

function CategoriesCard({ categories, services, canEdit }: Ctx) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<string | null>(null)
  const [removing, setRemoving] = useState<Category | null>(null)
  return (
    <Card className="st-card" d={200}>
      <CardHead title={t('settings.categories.title')} sub={t('settings.categories.sub')} />
      <ul className="st-list" aria-label={t('settings.categories.title')}>
        {categories.map((c) =>
          editing === c.id ? (
            <li key={c.id}>
              <NameForm label={t('settings.categories.renameOne', { name: c.name })} initial={c.name} run={(name) => api(`/service-categories/${c.id}`, { method: 'PATCH', body: { name } })} onDone={() => setEditing(null)} />
            </li>
          ) : (
            <li key={c.id} className="st-row">
              <span className="st-row-ic">
                <Icon name="tag" size={18} />
              </span>
              <div>
                <strong>{c.name}</strong>
                <small>{t('settings.categories.count', { count: services.filter((s) => s.categoryId === c.id).length })}</small>
              </div>
              {canEdit ? (
                <div className="st-actions">
                  <button type="button" className="btn ghost sm" onClick={() => setEditing(c.id)} aria-label={t('settings.categories.renameOne', { name: c.name })}>
                    <Icon name="pencil" size={14} />
                  </button>
                  <button type="button" className="btn ghost sm" onClick={() => setRemoving(c)} aria-label={t('settings.categories.removeOne', { name: c.name })}>
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              ) : null}
            </li>
          ),
        )}
      </ul>
      {canEdit ? <NameForm label={t('settings.categories.add')} initial="" run={(name) => api('/service-categories', { body: { name } })} onDone={() => undefined} /> : null}
      {removing ? (
        <Confirm
          title={t('settings.categories.removeTitle', { name: removing.name })}
          body={t('settings.categories.removeBody')}
          action={t('settings.categories.remove')}
          run={() => api(`/service-categories/${removing.id}`, { method: 'DELETE' })}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

/** One-field form: add a category, or rename one in place. */
function NameForm({ label, initial, run, onDone }: { label: string; initial: string; run: (name: string) => Promise<unknown>; onDone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const invalidate = useInvalidate()
  const [name, setName] = useState(initial)
  const [error, setError] = useState<string | undefined>()
  const m = useMutation({ mutationFn: run, onSuccess: invalidate })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = serviceCategoryCreateSchema.safeParse({ name })
    if (!p.success) return setError(zodFields(p.error.issues).name)
    setError(undefined)
    try {
      await m.mutateAsync(p.data.name)
      if (!initial) setName('')
      onDone()
    } catch (err) {
      setError(apiFields(err).name ?? errorText(err))
    }
  }
  return (
    <form className="form st-inline-form" onSubmit={onSubmit} noValidate aria-label={label}>
      <TextField label={label} name="name" value={name} onChange={(e) => setName(e.target.value)} error={error} maxLength={80} autoFocus={!!initial} />
      <div className="st-actions">
        {initial ? (
          <button type="button" className="btn ghost" onClick={onDone}>
            {t('settings.cancel')}
          </button>
        ) : null}
        <button type="submit" className="btn soft" disabled={m.isPending}>
          {initial ? t('settings.saveChanges') : t('settings.categories.addShort')}
        </button>
      </div>
    </form>
  )
}

/* ---------------- resources ---------------- */

function ResourcesCard({ resources, branches, canEdit }: Ctx) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<Resource | 'new' | null>(null)
  const [removing, setRemoving] = useState<Resource | null>(null)
  const branchName = (id: string | null) => (id ? (branches.find((b) => b.id === id)?.name ?? '') : t('settings.resources.everyBranch'))
  return (
    <Card className="st-card" d={280}>
      <CardHead title={t('settings.resources.title')} sub={t('settings.resources.sub')}>
        {canEdit ? (
          <button type="button" className="btn soft sm" onClick={() => setEditing('new')}>
            <Icon name="plus" size={14} stroke={2.6} /> {t('settings.resources.add')}
          </button>
        ) : null}
      </CardHead>
      {resources.length === 0 ? <p className="field-hint">{t('settings.resources.none')}</p> : null}
      <ul className="st-list" aria-label={t('settings.resources.title')}>
        {resources.map((r) => (
          <li key={r.id} className="st-row">
            <span className="st-row-ic">
              <Icon name="layers" size={18} />
            </span>
            <div>
              <strong>{r.name}</strong>
              <small>{[r.type, branchName(r.branchId)].filter(Boolean).join(' · ')}</small>
            </div>
            {canEdit ? (
              <div className="st-actions">
                <button type="button" className="btn ghost sm" onClick={() => setEditing(r)} aria-label={t('settings.resources.editOne', { name: r.name })}>
                  <Icon name="pencil" size={14} />
                </button>
                <button type="button" className="btn ghost sm" onClick={() => setRemoving(r)} aria-label={t('settings.resources.removeOne', { name: r.name })}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {editing ? <ResourceForm resource={editing === 'new' ? null : editing} branches={branches} onClose={() => setEditing(null)} /> : null}
      {removing ? (
        <Confirm
          title={t('settings.resources.removeTitle', { name: removing.name })}
          body={t('settings.resources.removeBody')}
          action={t('settings.resources.remove')}
          run={() => api(`/resources/${removing.id}`, { method: 'DELETE' })}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </Card>
  )
}

function ResourceForm({ resource, branches, onClose }: { resource: Resource | null; branches: Branch[]; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const invalidate = useInvalidate()
  const [v, setV] = useState({ name: resource?.name ?? '', type: resource?.type ?? '', branchId: resource?.branchId ?? '' })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const qc = useQueryClient()
  const save = useMutation({
    mutationFn: (body: unknown) => (resource ? api<Resource>(`/resources/${resource.id}`, { method: 'PATCH', body }) : api<Resource>('/resources', { body })),
    onSuccess: (saved) => {
      qc.setQueryData<Resource[]>(K.resources, (old) => (old ? (old.some((x) => x.id === saved.id) ? old.map((x) => (x.id === saved.id ? saved : x)) : [...old, saved]) : old))
      invalidate()
      onClose()
    },
  })
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = resourceCreateSchema.safeParse({ ...v, branchId: v.branchId || null })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = resource ? t('settings.resources.editOne', { name: resource.name }) : t('settings.resources.add')
  return (
    <Modal open onClose={onClose} title={title} sub={t('settings.resources.formSub')} icon="layers">
      <form className="form" onSubmit={onSubmit} noValidate aria-label={title}>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <TextField label={t('settings.resources.name')} name="name" placeholder={t('settings.resources.nameExample')} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} error={errors.name} maxLength={120} autoFocus />
        <TextField label={t('settings.resources.type')} name="type" placeholder={t('settings.resources.typeExample')} value={v.type} onChange={(e) => setV({ ...v, type: e.target.value })} error={errors.type} maxLength={60} />
        <Pick label={t('settings.resources.branch')} value={v.branchId} onChange={(x) => setV({ ...v, branchId: x })} error={errors.branchId}>
          <option value="">{t('settings.resources.everyBranch')}</option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Pick>
        <div className="st-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="submit" className="btn accent" disabled={save.isPending}>
            {resource ? t('settings.saveChanges') : t('settings.resources.add')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
