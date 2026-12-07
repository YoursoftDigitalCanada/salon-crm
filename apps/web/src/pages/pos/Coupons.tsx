import { type FormEvent, useState } from 'react'
import { type TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { COUPON_SCOPES, couponCreateSchema, type CouponScope } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import { useMoney } from './money'

export interface Coupon {
  id: string
  code: string
  type: 'percent' | 'fixed'
  value: string
  minSpend: string
  maxUses: number | null
  usedCount: number
  validFrom: string | null
  validTo: string | null
  appliesTo: CouponScope
  description: string | null
  isActive: boolean
  status: 'active' | 'paused' | 'scheduled' | 'expired' | 'used_up'
}

// Under 'settings': a change made anywhere (settings.changed) refreshes this list.
const KEY = ['settings', 'coupons'] as const
const TONE: Record<Coupon['status'], string> = { active: 'green', paused: 'muted', scheduled: 'blue', expired: 'amber', used_up: 'red' }
const FILTERS = ['all', 'active', 'paused', 'scheduled', 'expired', 'used_up'] as const
type Filter = (typeof FILTERS)[number]

/** "10 %" or "$5.00", without trailing zeros on a percent. */
function useOff() {
  const money = useMoney()
  return (c: Pick<Coupon, 'type' | 'value'>) => (c.type === 'percent' ? `${Number(c.value).toString()} %` : money(c.value))
}

/**
 * Coupons (PLAN.md §2G "Discounts (… coupon codes)", "New pages … Coupons"): the codes the salon hands out, how much
 * each takes off and on what, from what spend, between which days and how many times; how often each was used. Owners
 * and managers make, pause and delete them; the front desk sees them, to tell a client what's on.
 */
export function CouponsPage() {
  const { t } = useTranslation()
  const { go } = useNav()
  const { can } = useAuth()
  const errorText = useErrorText()
  const off = useOff()
  const money = useMoney()
  const canEdit = can('settings.manage')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [editing, setEditing] = useState<Coupon | 'new' | null>(null)
  const list = useQuery({
    queryKey: [...KEY, search.trim(), filter],
    queryFn: () => {
      const p = new URLSearchParams()
      if (search.trim()) p.set('q', search.trim())
      if (filter !== 'all') p.set('status', filter)
      return api<{ data: Coupon[] }>(`/coupons?${p}`).then((r) => r.data)
    },
    placeholderData: keepPreviousData,
  })
  const rows = list.data ?? []

  return (
    <>
      <PageHead title={t('pos.coupons.title')} sub={t('pos.coupons.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos')}>
          <Icon name="arrowLeft" size={16} /> {t('pos.history.back')}
        </button>
        {canEdit ? (
          <button type="button" className="btn accent" onClick={() => setEditing('new')}>
            <Icon name="plus" size={16} /> {t('pos.coupons.new')}
          </button>
        ) : null}
      </PageHead>
      <Card className="pos-coupons" aria-label={t('pos.coupons.title')}>
        <div className="pos-coupons-head">
          <SearchInput value={search} onChange={setSearch} placeholder={t('pos.coupons.search')} />
          <Segmented label={t('pos.coupons.show')} size="sm" value={filter} onChange={setFilter} items={FILTERS.map((f) => ({ value: f, label: t(`pos.coupons.filter.${f}`) }))} />
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <ul className="pos-coupon-list" aria-label={t('pos.coupons.list')}>
            {rows.map((c) => (
              <li key={c.id}>
                <button type="button" className="pos-coupon-row" data-testid="coupon-row" onClick={() => setEditing(c)} disabled={!canEdit}>
                  <span className="pos-coupon-code">
                    <strong>{c.code}</strong>
                    <Chip tone={TONE[c.status]} dot>
                      {t(`pos.coupons.status.${c.status}`)}
                    </Chip>
                  </span>
                  <span className="pos-coupon-what">
                    {t(`pos.coupons.offOn.${c.appliesTo}`, { off: off(c) })}
                    {Number(c.minSpend) > 0 ? <span className="muted"> · {t('pos.coupons.minSpendShort', { amount: money(c.minSpend) })}</span> : null}
                    {c.description ? <span className="muted"> · {c.description}</span> : null}
                  </span>
                  <span className="muted pos-coupon-when">{dates(t, c)}</span>
                  <span className="pos-coupon-uses">{c.maxUses !== null ? t('pos.coupons.usesOf', { used: c.usedCount, max: c.maxUses }) : t('pos.coupons.uses', { count: c.usedCount })}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty
            icon="tag"
            title={list.isSuccess ? (search.trim() || filter !== 'all' ? t('pos.coupons.noneFound') : t('pos.coupons.none')) : t('common.loading')}
            body={list.isSuccess && !search.trim() && filter === 'all' ? t('pos.coupons.noneBody') : undefined}
          />
        )}
      </Card>
      {editing ? <CouponModal coupon={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

function dates(t: TFunction, c: Coupon) {
  if (c.validFrom && c.validTo) return t('pos.coupons.between', { from: c.validFrom, to: c.validTo })
  if (c.validFrom) return t('pos.coupons.from', { from: c.validFrom })
  if (c.validTo) return t('pos.coupons.until', { to: c.validTo })
  return t('pos.coupons.always')
}

interface Draft {
  code: string
  type: 'percent' | 'fixed'
  value: string
  minSpend: string
  maxUses: string
  validFrom: string
  validTo: string
  appliesTo: CouponScope
  description: string
  isActive: boolean
}
const draftOf = (c: Coupon | null): Draft =>
  c
    ? {
        code: c.code,
        type: c.type,
        value: c.type === 'percent' ? Number(c.value).toString() : c.value,
        minSpend: Number(c.minSpend) > 0 ? c.minSpend : '',
        maxUses: c.maxUses === null ? '' : String(c.maxUses),
        validFrom: c.validFrom ?? '',
        validTo: c.validTo ?? '',
        appliesTo: c.appliesTo,
        description: c.description ?? '',
        isActive: c.isActive,
      }
    : { code: '', type: 'percent', value: '', minSpend: '', maxUses: '', validFrom: '', validTo: '', appliesTo: 'all', description: '', isActive: true }

function CouponModal({ coupon, onClose }: { coupon: Coupon | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast } = useNav()
  const qc = useQueryClient()
  const [d, setD] = useState<Draft>(() => draftOf(coupon))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [deleting, setDeleting] = useState(false)
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }))
  const save = useMutation({
    mutationFn: (body: unknown) => (coupon ? api<Coupon>(`/coupons/${coupon.id}`, { method: 'PATCH', body }) : api<Coupon>('/coupons', { body })),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: KEY })
      toast({ title: t(coupon ? 'pos.coupons.saved' : 'pos.coupons.created', { code: c.code }), icon: 'tag' })
      onClose()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const maxUses = d.maxUses.trim()
    if (maxUses && !/^\d+$/.test(maxUses)) return setErrors({ maxUses: t('pos.coupons.wholeNumber') })
    const p = couponCreateSchema.safeParse({
      ...d,
      minSpend: d.minSpend.trim() || '0',
      maxUses: maxUses ? Number(maxUses) : null,
      validFrom: d.validFrom || null,
      validTo: d.validTo || null,
    })
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const title = coupon ? coupon.code : t('pos.coupons.new')

  return (
    <>
      <Modal
        open={!deleting}
        onClose={onClose}
        title={title}
        sub={coupon ? t('pos.coupons.usedSoFar', { count: coupon.usedCount }) : t('pos.coupons.newSub')}
        icon="tag"
        width={560}
        footer={
          <>
            {coupon ? (
              <button type="button" className="btn ghost pos-danger-text" onClick={() => setDeleting(true)}>
                <Icon name="trash" size={15} /> {t('pos.coupons.delete')}
              </button>
            ) : null}
            <span className="grow" />
            <button type="button" className="btn ghost" onClick={onClose}>
              {t('settings.cancel')}
            </button>
            <button type="submit" form="coupon-form" className="btn accent" disabled={save.isPending}>
              {coupon ? t('settings.saveChanges') : t('pos.coupons.create')}
            </button>
          </>
        }
      >
        <form id="coupon-form" className="form" onSubmit={submit} noValidate aria-label={title}>
          <div className="field-row">
            <TextField label={t('pos.coupons.code')} hint={t('pos.coupons.codeHint')} value={d.code} onChange={(e) => set('code', e.target.value)} error={errors.code} maxLength={40} autoComplete="off" autoFocus={!coupon} style={{ textTransform: 'uppercase' }} />
            <div className="field">
              <span className="field-label">{t('pos.coupons.takesOff')}</span>
              <div className="pos-discount-row">
                <Segmented
                  label={t('pos.discountType')}
                  size="sm"
                  value={d.type}
                  onChange={(v) => set('type', v)}
                  items={[
                    { value: 'percent', label: '%' },
                    { value: 'fixed', label: t('pos.amount') },
                  ]}
                />
                <input className={errors.value ? 'input invalid' : 'input'} inputMode="decimal" aria-label={t('pos.coupons.value')} value={d.value} placeholder={d.type === 'percent' ? '10' : '5.00'} onChange={(e) => set('value', e.target.value)} />
              </div>
              {errors.value ? <small className="field-error">{errors.value}</small> : null}
            </div>
          </div>
          <div className="field">
            <span className="field-label">{t('pos.coupons.appliesTo')}</span>
            <Segmented label={t('pos.coupons.appliesTo')} size="sm" value={d.appliesTo} onChange={(v) => set('appliesTo', v)} items={COUPON_SCOPES.map((s) => ({ value: s, label: t(`pos.coupons.scope.${s}`) }))} />
          </div>
          <div className="field-row">
            <TextField label={t('pos.coupons.minSpend')} hint={t('pos.coupons.minSpendHint')} inputMode="decimal" value={d.minSpend} placeholder="0.00" onChange={(e) => set('minSpend', e.target.value)} error={errors.minSpend} />
            <TextField label={t('pos.coupons.maxUses')} hint={t('pos.coupons.maxUsesHint')} inputMode="numeric" value={d.maxUses} onChange={(e) => set('maxUses', e.target.value)} error={errors.maxUses} />
          </div>
          <div className="field-row">
            <TextField label={t('pos.coupons.validFrom')} type="date" value={d.validFrom} onChange={(e) => set('validFrom', e.target.value)} error={errors.validFrom} />
            <TextField label={t('pos.coupons.validTo')} type="date" min={d.validFrom || undefined} value={d.validTo} onChange={(e) => set('validTo', e.target.value)} error={errors.validTo} hint={t('pos.coupons.validToHint')} />
          </div>
          <TextField label={t('pos.coupons.description')} hint={t('pos.coupons.descriptionHint')} value={d.description} maxLength={200} onChange={(e) => set('description', e.target.value)} error={errors.description} />
          <label className="pos-check">
            <input type="checkbox" checked={d.isActive} onChange={(e) => set('isActive', e.target.checked)} /> {t('pos.coupons.active')}
          </label>
          {failure ? <Alert tone="error">{failure}</Alert> : null}
        </form>
      </Modal>
      {deleting && coupon ? (
        <Confirm
          title={t('pos.coupons.deleteTitle', { code: coupon.code })}
          body={t('pos.coupons.deleteBody')}
          action={t('pos.coupons.delete')}
          run={() => api(`/coupons/${coupon.id}`, { method: 'DELETE' })}
          onClose={onClose}
        />
      ) : null}
    </>
  )
}
