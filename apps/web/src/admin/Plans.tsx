import { type FormEvent, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { PLAN_CURRENCIES } from '@salon/shared'
import { Alert, useErrorText } from '../auth/kit'
import { Card, Chip, Modal, PageHead } from '../components/typed'
import { api, ApiError } from '../lib/api'
import { type AdminPlan, money, PLAN_LIMIT_KEYS, planDraft, type PlanDraft, planPatch, planCreateBody } from './data'

/**
 * The plans (PLAN.md §2 "Super-admin: … plans"): prices, limits and who is on each. Edited and created through
 * billing (PATCH / POST /admin/plans → BillingService.updatePlan / createPlan, audited there). A new price is for new
 * checkouts: salons already paying keep their price until they change plan. A plan's code, currency and add-on prices
 * are set once, when it is made.
 */
export default function PlansPage() {
  const { t, i18n } = useTranslation()
  const lang = i18n.resolvedLanguage ?? 'en'
  const errorText = useErrorText()
  const q = useQuery({ queryKey: ['admin', 'plans'], queryFn: () => api<{ data: AdminPlan[] }>('/admin/plans') })
  const [editing, setEditing] = useState<AdminPlan | 'new' | null>(null)
  const facts = (o: Record<string, unknown>) =>
    Object.entries(o ?? {})
      .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
      .map(([k, v]) => `${k}: ${String(v)}`)

  return (
    <>
      <PageHead title={t('admin.plans.title')} sub={t('admin.plans.sub')}>
        <button type="button" className="btn accent" onClick={() => setEditing('new')}>
          {t('admin.plans.new')}
        </button>
      </PageHead>
      {q.isError ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      <div className="admin-plans" data-testid="admin-plans">
        {(q.data?.data ?? []).map((p) => (
          <Card key={p.id} className="admin-card admin-plan">
            <header>
              <h3>{p.name}</h3>
              <code>{p.code}</code>
              {!p.isPublic ? <Chip tone="muted">{t('admin.plans.hidden')}</Chip> : null}
            </header>
            <p className="admin-price">
              <strong>{money(p.priceMonthly, p.currency, lang)}</strong> {t('admin.plans.perMonth')}
              <small className="muted admin-sub">
                {money(p.priceYearly, p.currency, lang)} {t('admin.plans.perYear')}
              </small>
            </p>
            <p className="muted">{t('admin.plans.onIt', { salons: p.salons, paying: p.paying })}</p>
            {p.subscriptions?.grandfathered ? <p className="muted">{t('admin.plans.grandfathered', { count: p.subscriptions.grandfathered })}</p> : null}
            <ul className="admin-facts">
              {[...facts(p.limits), ...facts(p.features)].map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
            <button type="button" className="btn soft sm" onClick={() => setEditing(p)}>
              {t('admin.plans.edit')}
            </button>
          </Card>
        ))}
      </div>
      {editing ? <PlanForm plan={editing === 'new' ? null : editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

function PlanForm({ plan, onClose }: { plan: AdminPlan | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [d, setD] = useState<PlanDraft>(() => planDraft(plan))
  const [notice, setNotice] = useState<string | null>(null)
  const set = (k: keyof PlanDraft, v: string | boolean) => setD((x) => ({ ...x, [k]: v }))
  const setLimit = (k: string, v: string) => setD((x) => ({ ...x, limits: { ...x.limits, [k]: v } }))
  const m = useMutation({
    mutationFn: () =>
      plan ? api(`/admin/plans/${plan.id}`, { method: 'PATCH', body: planPatch(plan, d) }) : api('/admin/plans', { method: 'POST', body: planCreateBody(d) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['admin', 'plans'] })
      onClose()
    },
    onError: async (err) => {
      // Someone else saved this plan meanwhile: reload it into the form and say so (billing's optimistic lock).
      if (err instanceof ApiError && err.code === 'PLAN_CHANGED' && plan) {
        const fresh = (await qc.fetchQuery({ queryKey: ['admin', 'plans'], queryFn: () => api<{ data: AdminPlan[] }>('/admin/plans'), staleTime: 0 })).data.find((p) => p.id === plan.id)
        if (fresh) setD(planDraft(fresh))
        setNotice(t('admin.plans.changed'))
      }
    },
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setNotice(null)
    m.mutate()
  }
  const fields = m.error instanceof ApiError ? m.error.fields : {}

  return (
    <Modal
      open
      onClose={onClose}
      title={plan ? t('admin.plans.editTitle', { name: plan.name }) : t('admin.plans.new')}
      sub={t('admin.plans.priceNote')}
      width={560}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button type="submit" form="admin-plan" className="btn accent" disabled={m.isPending}>
            {t('admin.save')}
          </button>
        </>
      }
    >
      <form id="admin-plan" className="form" onSubmit={submit} noValidate data-testid="admin-plan-form">
        {notice ? <Alert>{notice}</Alert> : m.isError ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
        {plan ? <p className="muted">{t('admin.plans.locked')}</p> : null}
        <div className="field">
          <label className="field-label" htmlFor="plan-code">
            {t('admin.plans.code')}
          </label>
          <input id="plan-code" className="input" value={d.code} disabled={!!plan} onChange={(e) => set('code', e.target.value)} />
          {fields.code ? <small className="field-error">{fields.code[0]}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="plan-name">
            {t('admin.plans.name')}
          </label>
          <input id="plan-name" className="input" value={d.name} maxLength={60} onChange={(e) => set('name', e.target.value)} />
          {fields.name ? <small className="field-error">{fields.name[0]}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="plan-currency">
            {t('admin.plans.currency')}
          </label>
          <select id="plan-currency" className="input" value={d.currency} disabled={!!plan} onChange={(e) => set('currency', e.target.value)}>
            {/* Billing prices plans only in these (shared PLAN_CURRENCIES); an older plan keeps its own code on show. */}
            {(PLAN_CURRENCIES as readonly string[]).includes(d.currency) ? null : <option value={d.currency}>{d.currency}</option>}
            {PLAN_CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          {fields.currency ? <small className="field-error">{fields.currency[0]}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="plan-monthly">
            {t('admin.plans.monthly')}
          </label>
          <input id="plan-monthly" className="input" type="number" min={0.01} step="0.01" value={d.monthly} onChange={(e) => set('monthly', e.target.value)} />
          {fields.monthlyPrice ? <small className="field-error">{fields.monthlyPrice[0]}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="plan-yearly">
            {t('admin.plans.yearly')}
          </label>
          <input id="plan-yearly" className="input" type="number" min={0.01} step="0.01" value={d.yearly} placeholder={t('admin.plans.yearlyAuto')} onChange={(e) => set('yearly', e.target.value)} />
        </div>
        <fieldset className="field">
          <legend className="field-label">{t('admin.plans.limits')}</legend>
          {PLAN_LIMIT_KEYS.map((k) => (
            <label key={k} className="admin-limit">
              <span>{t(`admin.plans.limit.${k}`)}</span>
              <input className="input" type="number" min={0} step={1} value={d.limits[k] ?? ''} placeholder={t('admin.plans.unlimited')} onChange={(e) => setLimit(k, e.target.value)} />
            </label>
          ))}
        </fieldset>
        <label className="admin-check">
          <input type="checkbox" checked={d.active} onChange={(e) => set('active', e.target.checked)} /> {t('admin.plans.active')}
        </label>
      </form>
    </Modal>
  )
}
