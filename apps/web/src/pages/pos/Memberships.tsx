import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { membershipPlanCreateSchema } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { MEMBERSHIPS_KEY, type MembershipPlan } from './data'
import { useBenefits } from './benefits'
import { useMoney } from './money'

const FILTERS = ['all', 'active', 'inactive'] as const
type Filter = (typeof FILTERS)[number]

/**
 * Memberships (PLAN.md §2G "memberships"): plans a client pays for a month or a year at a time, for a percent off
 * their services and products while it runs. Owners and managers make and change them; the front desk sells them at
 * the till. Renewing is selling the plan again: the new period follows on from the current one.
 */
export function MembershipsPage() {
  const { t } = useTranslation()
  const { go } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const money = useMoney()
  const benefits = useBenefits()
  const canEdit = can('settings.manage')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [editing, setEditing] = useState<MembershipPlan | 'new' | null>(null)
  const list = useQuery({
    queryKey: [...MEMBERSHIPS_KEY, search.trim(), filter],
    queryFn: () => {
      const p = new URLSearchParams()
      if (search.trim()) p.set('q', search.trim())
      if (filter !== 'all') p.set('status', filter)
      return api<{ data: MembershipPlan[] }>(`/membership-plans?${p}`).then((r) => r.data)
    },
    placeholderData: keepPreviousData,
  })
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('pos.memberships.title')} sub={t('pos.memberships.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos')}>
          <Icon name="arrowLeft" size={16} /> {t('pos.history.back')}
        </button>
        {canEdit ? (
          <button type="button" className="btn accent" onClick={() => setEditing('new')}>
            <Icon name="plus" size={16} /> {t('pos.memberships.new')}
          </button>
        ) : null}
      </PageHead>
      <Card className="pos-coupons" aria-label={t('pos.memberships.title')}>
        <div className="pos-coupons-head">
          <SearchInput value={search} onChange={setSearch} placeholder={t('pos.memberships.search')} />
          <Segmented label={t('pos.memberships.show')} size="sm" value={filter} onChange={setFilter} items={FILTERS.map((f) => ({ value: f, label: t(`pos.packages.filter.${f}`) }))} />
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <ul className="pos-coupon-list" aria-label={t('pos.memberships.list')}>
            {rows.map((p) => (
              <li key={p.id}>
                <button type="button" className="pos-coupon-row" data-testid="plan-row" onClick={() => setEditing(p)} disabled={!canEdit}>
                  <span className="pos-coupon-code">
                    <strong>{p.name}</strong>
                    <Chip tone={p.isActive ? 'green' : 'muted'} dot>
                      {t(p.isActive ? 'pos.packages.on' : 'pos.packages.off')}
                    </Chip>
                  </span>
                  <span className="pos-coupon-what">
                    {benefits(p.benefits)}
                    {p.description ? <span className="muted"> · {p.description}</span> : null}
                  </span>
                  <span className="muted pos-coupon-when">{t('pos.memberships.members', { count: p.members })}</span>
                  <span className="pos-coupon-uses">
                    <strong>{t(`pos.memberships.per.${p.interval}`, { price: money(p.price) })}</strong>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty
            icon="crown"
            title={list.isSuccess ? (search.trim() || filter !== 'all' ? t('pos.memberships.noneFound') : t('pos.memberships.none')) : t('common.loading')}
            body={list.isSuccess && !search.trim() && filter === 'all' ? t('pos.memberships.noneBody') : undefined}
          />
        )}
      </Card>
      {editing ? <PlanModal plan={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

interface Draft {
  name: string
  price: string
  interval: 'month' | 'year'
  servicesPct: string
  productsPct: string
  description: string
  isActive: boolean
}
const draftOf = (p: MembershipPlan | null): Draft =>
  p
    ? {
        name: p.name,
        price: p.price,
        interval: p.interval,
        servicesPct: p.benefits.servicesPct ? String(p.benefits.servicesPct) : '',
        productsPct: p.benefits.productsPct ? String(p.benefits.productsPct) : '',
        description: p.description ?? '',
        isActive: p.isActive,
      }
    : {
        name: '',
        price: '',
        interval: 'month',
        servicesPct: '',
        productsPct: '',
        description: '',
        isActive: true,
      }

/** Field errors by field; a benefit's problem keyed by the benefit (`servicesPct`). */
function fieldsOf(issues: { path: (string | number)[]; message: string }[]) {
  const out: Record<string, string> = {}
  for (const i of issues) {
    const k = String(i.path[0] === 'benefits' ? (i.path[1] ?? 'servicesPct') : (i.path[0] ?? ''))
    if (k && !out[k]) out[k] = i.message
  }
  return out
}

function PlanModal({ plan, onClose }: { plan: MembershipPlan | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [d, setD] = useState<Draft>(() => draftOf(plan))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [deleting, setDeleting] = useState(false)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }))
  const save = useMutation({
    mutationFn: (body: unknown) => (plan ? api<MembershipPlan>(`/membership-plans/${plan.id}`, { method: 'PATCH', body }) : api<MembershipPlan>('/membership-plans', { body })),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: MEMBERSHIPS_KEY })
      toast({
        title: t(plan ? 'pos.memberships.saved' : 'pos.memberships.created', { name: p.name }),
        icon: 'crown',
      })
      onClose()
    },
    onError: (err) => setErrors(Object.fromEntries(Object.entries(apiFields(err)).map(([k, v]) => [k.replace(/^benefits\./, ''), v]))),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = membershipPlanCreateSchema.safeParse({
      name: d.name,
      price: d.price,
      interval: d.interval,
      description: d.description,
      isActive: d.isActive,
      benefits: {
        servicesPct: d.servicesPct.trim() || '0',
        productsPct: d.productsPct.trim() || '0',
      },
    })
    if (!p.success) return setErrors(fieldsOf(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = plan ? plan.name : t('pos.memberships.new')

  return (
    <>
      <Modal
        open={!deleting}
        onClose={onClose}
        title={title}
        sub={plan ? t('pos.memberships.members', { count: plan.members }) : t('pos.memberships.newSub')}
        icon="crown"
        width={560}
        footer={
          <>
            {plan ? (
              <button type="button" className="btn ghost pos-danger-text" onClick={() => setDeleting(true)}>
                <Icon name="trash" size={15} /> {t('pos.memberships.delete')}
              </button>
            ) : null}
            <span className="grow" />
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="submit" form="plan-form" className="btn accent" disabled={save.isPending}>
              {plan ? t('settings.saveChanges') : t('pos.memberships.create')}
            </button>
          </>
        }
      >
        <form id="plan-form" className="form" onSubmit={submit} noValidate aria-label={title}>
          <div className="field-row">
            <TextField label={t('pos.memberships.name')} value={d.name} onChange={(e) => set('name', e.target.value)} error={errors.name} maxLength={80} autoFocus={!plan} />
            <TextField label={t('pos.memberships.price')} inputMode="decimal" placeholder="0.00" value={d.price} onChange={(e) => set('price', e.target.value)} error={errors.price} />
          </div>
          <div className="field">
            <span className="field-label">{t('pos.memberships.interval')}</span>
            <Segmented
              label={t('pos.memberships.interval')}
              size="sm"
              value={d.interval}
              onChange={(v) => set('interval', v)}
              items={[
                { value: 'month', label: t('pos.memberships.monthly') },
                { value: 'year', label: t('pos.memberships.yearly') },
              ]}
            />
          </div>
          <div className="field-row">
            <TextField
              label={t('pos.memberships.servicesPct')}
              hint={t('pos.memberships.pctHint')}
              inputMode="decimal"
              placeholder="0"
              value={d.servicesPct}
              onChange={(e) => set('servicesPct', e.target.value)}
              error={errors.servicesPct}
            />
            <TextField
              label={t('pos.memberships.productsPct')}
              hint={t('pos.memberships.pctHint')}
              inputMode="decimal"
              placeholder="0"
              value={d.productsPct}
              onChange={(e) => set('productsPct', e.target.value)}
              error={errors.productsPct}
            />
          </div>
          <TextField label={t('pos.memberships.description')} value={d.description} maxLength={300} onChange={(e) => set('description', e.target.value)} error={errors.description} />
          <label className="pos-check">
            <input type="checkbox" checked={d.isActive} onChange={(e) => set('isActive', e.target.checked)} /> {t('pos.memberships.active')}
          </label>
          {plan && plan.members > 0 ? <small className="muted">{t('pos.memberships.changeNote')}</small> : null}
          {failure ? <Alert tone="error">{failure}</Alert> : null}
        </form>
      </Modal>
      {deleting && plan ? (
        <Confirm
          title={t('pos.memberships.deleteTitle', { name: plan.name })}
          body={t('pos.memberships.deleteBody')}
          action={t('pos.memberships.delete')}
          run={() => api(`/membership-plans/${plan.id}`, { method: 'DELETE' })}
          onClose={onClose}
        />
      ) : null}
    </>
  )
}
