import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { packageCreateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { useServices } from '../calendar/data'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { PACKAGES_KEY, type SessionPackage } from './data'
import { useMoney } from './money'

const FILTERS = ['all', 'active', 'inactive'] as const
type Filter = (typeof FILTERS)[number]

/**
 * Packages (PLAN.md §2G "memberships/packages (prepaid N sessions)"): a price for so many sessions of which services,
 * used within so many days of buying. Owners and managers make and change them; the front desk sells them at the till.
 * A package already sold keeps what it was sold with.
 */
export function PackagesPage() {
  const { t } = useTranslation()
  const { go } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const canEdit = can('settings.manage')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [editing, setEditing] = useState<SessionPackage | 'new' | null>(null)
  const list = useQuery({
    queryKey: [...PACKAGES_KEY, search.trim(), filter],
    queryFn: () => {
      const p = new URLSearchParams()
      if (search.trim()) p.set('q', search.trim())
      if (filter !== 'all') p.set('status', filter)
      return api<{ data: SessionPackage[] }>(`/packages?${p}`).then((r) => r.data)
    },
    placeholderData: keepPreviousData,
  })
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('pos.packages.title')} sub={t('pos.packages.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos')}>
          <Icon name="arrowLeft" size={16} /> {t('pos.history.back')}
        </button>
        {canEdit ? (
          <button type="button" className="btn accent" onClick={() => setEditing('new')}>
            <Icon name="plus" size={16} /> {t('pos.packages.new')}
          </button>
        ) : null}
      </PageHead>
      <Card className="pos-coupons" aria-label={t('pos.packages.title')}>
        <div className="pos-coupons-head">
          <SearchInput value={search} onChange={setSearch} placeholder={t('pos.packages.search')} />
          <Segmented label={t('pos.packages.show')} size="sm" value={filter} onChange={setFilter} items={FILTERS.map((f) => ({ value: f, label: t(`pos.packages.filter.${f}`) }))} />
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <ul className="pos-coupon-list" aria-label={t('pos.packages.list')}>
            {rows.map((p) => (
              <li key={p.id}>
                <button type="button" className="pos-coupon-row" data-testid="package-row" onClick={() => setEditing(p)} disabled={!canEdit}>
                  <span className="pos-coupon-code">
                    <strong>{p.name}</strong>
                    <Chip tone={p.isActive ? 'green' : 'muted'} dot>
                      {t(p.isActive ? 'pos.packages.on' : 'pos.packages.off')}
                    </Chip>
                  </span>
                  <span className="pos-coupon-what">
                    {p.items.map((x) => `${x.qty} × ${x.name ?? '—'}`).join(', ')}
                    {p.description ? <span className="muted"> · {p.description}</span> : null}
                  </span>
                  <span className="muted pos-coupon-when">{p.validityDays ? t('pos.packages.validFor', { count: p.validityDays }) : t('pos.packages.noEnd')}</span>
                  <span className="pos-coupon-uses">
                    <strong>{money(p.price)}</strong>
                    {Number(p.worth) > Number(p.price) ? <span className="muted"> · {t('pos.packages.worth', { amount: money(p.worth) })}</span> : null}
                    <span className="muted"> · {t('pos.packages.sold', { count: p.sold })}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty
            icon="layers"
            title={list.isSuccess ? (search.trim() || filter !== 'all' ? t('pos.packages.noneFound') : t('pos.packages.none')) : t('common.loading')}
            body={list.isSuccess && !search.trim() && filter === 'all' ? t('pos.packages.noneBody') : undefined}
          />
        )}
      </Card>
      {editing ? <PackageModal pkg={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

interface Draft {
  name: string
  price: string
  validityDays: string
  description: string
  isActive: boolean
  items: { serviceId: string; qty: string }[]
}
const draftOf = (p: SessionPackage | null): Draft =>
  p
    ? {
        name: p.name,
        price: p.price,
        validityDays: p.validityDays === null ? '' : String(p.validityDays),
        description: p.description ?? '',
        isActive: p.isActive,
        items: p.items.map((x) => ({ serviceId: x.serviceId, qty: String(x.qty) })),
      }
    : { name: '', price: '', validityDays: '', description: '', isActive: true, items: [{ serviceId: '', qty: '1' }] }

/** Like zodFields, but a session row's problem keeps its row: `items.1.serviceId`. */
function fieldsOf(issues: { path: (string | number)[]; message: string }[]) {
  const out = zodFields(issues)
  for (const i of issues) {
    const k = i.path.join('.')
    if (i.path[0] === 'items' && i.path.length > 1 && !out[k]) out[k] = i.message
  }
  if (issues.every((i) => i.path[0] !== 'items' || i.path.length > 1)) delete out.items
  return out
}

const whole = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : Number.NaN)

function PackageModal({ pkg, onClose }: { pkg: SessionPackage | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const services = useServices()
  const [d, setD] = useState<Draft>(() => draftOf(pkg))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [deleting, setDeleting] = useState(false)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }))
  const setItem = (i: number, patch: Partial<Draft['items'][number]>) => setD((x) => ({ ...x, items: x.items.map((it, j) => (j === i ? { ...it, ...patch } : it)) }))
  const save = useMutation({
    mutationFn: (body: unknown) => (pkg ? api<SessionPackage>(`/packages/${pkg.id}`, { method: 'PATCH', body }) : api<SessionPackage>('/packages', { body })),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: PACKAGES_KEY })
      toast({ title: t(pkg ? 'pos.packages.saved' : 'pos.packages.created', { name: p.name }), icon: 'layers' })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const days = d.validityDays.trim()
    if (days && Number.isNaN(whole(days))) return setErrors({ validityDays: t('pos.packages.wholeDays') })
    const p = packageCreateSchema.safeParse({
      name: d.name,
      price: d.price,
      description: d.description,
      isActive: d.isActive,
      validityDays: days ? whole(days) : null,
      items: d.items.map((it) => ({ serviceId: it.serviceId, qty: whole(it.qty) })),
    })
    if (!p.success) return setErrors(fieldsOf(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = pkg ? pkg.name : t('pos.packages.new')
  // Services that can be put in: the active ones, and any already in it (even if since switched off).
  const options = (services.data ?? []).filter((s) => s.isActive || d.items.some((it) => it.serviceId === s.id))

  return (
    <>
      <Modal
        open={!deleting}
        onClose={onClose}
        title={title}
        sub={pkg ? t('pos.packages.soldSoFar', { count: pkg.sold }) : t('pos.packages.newSub')}
        icon="layers"
        width={600}
        footer={
          <>
            {pkg ? (
              <button type="button" className="btn ghost pos-danger-text" onClick={() => setDeleting(true)}>
                <Icon name="trash" size={15} /> {t('pos.packages.delete')}
              </button>
            ) : null}
            <span className="grow" />
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="submit" form="package-form" className="btn accent" disabled={save.isPending}>
              {pkg ? t('settings.saveChanges') : t('pos.packages.create')}
            </button>
          </>
        }
      >
        <form id="package-form" className="form" onSubmit={submit} noValidate aria-label={title}>
          <div className="field-row">
            <TextField label={t('pos.packages.name')} value={d.name} onChange={(e) => set('name', e.target.value)} error={errors.name} maxLength={80} autoFocus={!pkg} />
            <TextField label={t('pos.packages.price')} hint={t('pos.packages.priceHint')} inputMode="decimal" placeholder="0.00" value={d.price} onChange={(e) => set('price', e.target.value)} error={errors.price} />
          </div>
          <fieldset className="field pos-pkg-items">
            <legend className="field-label">{t('pos.packages.sessions')}</legend>
            {d.items.map((it, i) => (
              <div key={i} className="pos-pkg-item" role="group" aria-label={t('pos.packages.row', { n: i + 1 })}>
                <select className={errors[`items.${i}.serviceId`] ? 'input invalid' : 'input'} aria-label={t('pos.packages.service', { n: i + 1 })} value={it.serviceId} onChange={(e) => setItem(i, { serviceId: e.target.value })}>
                  <option value="">{t('pos.packages.pickService')}</option>
                  {options.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <input className={errors[`items.${i}.qty`] ? 'input pos-pkg-qty invalid' : 'input pos-pkg-qty'} inputMode="numeric" aria-label={t('pos.packages.times', { n: i + 1 })} value={it.qty} onChange={(e) => setItem(i, { qty: e.target.value })} />
                <button type="button" className="btn sm ghost" aria-label={t('pos.packages.removeRow', { n: i + 1 })} disabled={d.items.length <= 1} onClick={() => set('items', d.items.filter((_, j) => j !== i))}>
                  <Icon name="close" size={14} />
                </button>
                {errors[`items.${i}.serviceId`] || errors[`items.${i}.qty`] ? <small className="field-error">{errors[`items.${i}.serviceId`] ?? errors[`items.${i}.qty`]}</small> : null}
              </div>
            ))}
            {errors.items ? <small className="field-error">{errors.items}</small> : null}
            {d.items.length < 20 ? (
              <button type="button" className="btn sm ghost" onClick={() => set('items', [...d.items, { serviceId: '', qty: '1' }])}>
                <Icon name="plus" size={14} /> {t('pos.packages.addService')}
              </button>
            ) : null}
          </fieldset>
          <TextField label={t('pos.packages.validity')} hint={t('pos.packages.validityHint')} inputMode="numeric" value={d.validityDays} onChange={(e) => set('validityDays', e.target.value)} error={errors.validityDays} />
          <TextField label={t('pos.packages.description')} value={d.description} maxLength={300} onChange={(e) => set('description', e.target.value)} error={errors.description} />
          <label className="pos-check">
            <input type="checkbox" checked={d.isActive} onChange={(e) => set('isActive', e.target.checked)} /> {t('pos.packages.active')}
          </label>
          {pkg && pkg.sold > 0 ? <small className="muted">{t('pos.packages.soldKeep')}</small> : null}
          {failure ? <Alert tone="error">{failure}</Alert> : null}
        </form>
      </Modal>
      {deleting && pkg ? (
        <Confirm title={t('pos.packages.deleteTitle', { name: pkg.name })} body={t('pos.packages.deleteBody')} action={t('pos.packages.delete')} run={() => api(`/packages/${pkg.id}`, { method: 'DELETE' })} onClose={onClose} />
      ) : null}
    </>
  )
}
