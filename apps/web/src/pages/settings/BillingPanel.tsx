import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, CardHead, Chip, Icon, Modal, Segmented } from '../../components/typed'
import { Progress as ProgressJsx } from '../../components/ui'
import { api, download } from '../../lib/api'
import { changeKind, type Meter, meterPct, meterTone, money, planPrice } from '../../lib/billing'
import { cx } from '../../lib/format'
import { Confirm, PanelPending } from './common'

const Progress = ProgressJsx as unknown as (p: { value: number; color?: string }) => ReactNode

interface Plan {
  code: string
  name: string
  currency: string
  priceMonthly: string
  priceYearly: string
  limits: Partial<Record<'staff' | 'branches' | 'aiMinutes' | 'sms' | 'whatsapp' | 'phoneNumbers', number | null>>
  features: { ai: boolean; perLocation: boolean; extra: { staff?: { price: number }; phoneNumbers?: { price: number } } }
  sort: number
}
interface Summary {
  status: string
  trialEndsAt: string | null
  trialDaysLeft: number | null
  provider: 'stripe' | 'razorpay'
  plan: Plan | null
  onTrialPlan: boolean
  subscription: {
    status: string
    interval: 'month' | 'year'
    quantity: number
    currentPeriodEnd: string | null
    cancelAtPeriodEnd: boolean
    pendingPlan: { code: string; name: string } | null
    pendingInterval: string | null
    price: { amount: string; currency: string; grandfathered: boolean } | null
  } | null
  usage: (Meter & { extraPrice: number | null })[]
  dunning: { pastDueSince: string | null; readOnlyAt: string | null; restrictedReason: string | null; suspendsAt: string | null; adminSuspended: boolean }
}
interface Invoice {
  id: string
  number: string
  status: string
  currency: string
  amount: string
  issuedAt: string
  /** The provider's own page to pay it (Stripe's hosted invoice), when it has one. */
  hostedUrl: string | null
}

const KEY = ['settings', 'billing'] as const
const PROVIDERS = { stripe: 'Stripe', razorpay: 'Razorpay' }
const METRIC_ICON: Record<string, string> = { staff: 'users', branches: 'pin', aiMinutes: 'phone', sms: 'chat', whatsapp: 'comment', phoneNumbers: 'phone' }
const STATUS_TONE: Record<string, string> = { trial: 'blue', active: 'green', past_due: 'amber', read_only: 'amber', suspended: 'red', cancelled: 'red' }

/**
 * Settings → Billing (Phase 16, Dev A; PLAN.md §6 "Billing"): the salon's plan and trial, its usage against the plan,
 * upgrade / change / cancel, and the platform's invoices. Laid out on the theme's billing panel (st-plan, st-meters,
 * the invoices table) and its upgrade modal (up-cycle, plans, plan). Owner only (billing.manage).
 */
export default function BillingPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const allowed = can('billing.manage')
  const summary = useQuery({ queryKey: [...KEY, 'summary'], queryFn: () => api<Summary>('/billing/subscription'), enabled: allowed })
  const invoices = useQuery({ queryKey: [...KEY, 'invoices'], queryFn: () => api<{ data: Invoice[] }>('/billing/invoices'), enabled: allowed })
  const [picking, setPicking] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const back = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search).get('checkout')
  const s = summary.data
  // Back from the provider's checkout: the webhook may land a moment later; look again until the plan shows.
  const waiting = back === 'success' && !!s && !s.subscription
  useEffect(() => {
    if (!waiting) return undefined
    const id = window.setInterval(() => void summary.refetch(), 2000)
    return () => window.clearInterval(id)
  }, [waiting, summary])
  if (!allowed) return <Alert>{t('billing.ownerOnly')}</Alert>
  if (!s) return <PanelPending error={summary.error} retry={() => void summary.refetch()} />
  const sub = s.subscription
  const plan = s.plan
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '')
  // A subscription pays the price it was bought at (kept after a price change); otherwise the plan's.
  const price = sub?.price ? Number(sub.price.amount) : plan ? planPrice(plan, sub?.interval ?? 'month') : 0
  return (
    <>
      {back === 'success' ? <Alert tone="success">{t('billing.checkout.success')}</Alert> : null}
      {back === 'cancelled' ? <Alert>{t('billing.checkout.cancelled')}</Alert> : null}
      <Dunning s={s} />
      {sub && (s.status === 'past_due' || s.status === 'read_only' || s.status === 'suspended') ? <PayButton prominent /> : null}
      <div className="st-two st-billing-top">
        <Card className={cx('st-card st-plan', !!sub && 'pro')} d={120}>
          <span className="st-plan-glow" aria-hidden="true" />
          <div className="st-plan-head rv" style={{ '--i': 0 } as React.CSSProperties}>
            <span className="eyebrow">{t('billing.plan.eyebrow')}</span>
            <Chip tone={STATUS_TONE[s.status] ?? 'blue'} dot>
              <span data-testid="billing-status">{t(`billing.status.${s.status}`)}</span>
            </Chip>
          </div>
          <h3 className="rv" data-testid="billing-plan" style={{ '--i': 1 } as React.CSSProperties}>
            {s.status === 'trial' && plan ? t('billing.plan.trialOf', { plan: plan.name }) : plan?.name}
          </h3>
          {plan ? (
            <p className="st-plan-price rv" style={{ '--i': 2 } as React.CSSProperties}>
              <strong>{money(price, plan.currency)}</strong>
              <span>
                {sub?.interval === 'year' ? t('billing.plan.perYear') : t('billing.plan.perMonth')}
                {plan.features.perLocation ? ` · ${t('billing.plan.perLocation')}` : ''}
              </span>
            </p>
          ) : null}
          <div className="st-plan-foot rv" style={{ '--i': 3 } as React.CSSProperties}>
            <button type="button" className={cx('btn', sub ? 'on-accent' : 'accent')} onClick={() => setPicking(true)} data-testid="billing-choose">
              <Icon name={sub ? 'sliders' : 'crown'} size={16} /> {sub ? t('billing.plan.change') : t('billing.plan.choose')}
            </button>
            <small>
              {s.status === 'trial' && s.trialEndsAt ? t('billing.plan.trialEnds', { date: day(s.trialEndsAt) }) : null}
              {sub?.pendingPlan ? t('billing.plan.pending', { plan: sub.pendingPlan.name, date: day(sub.currentPeriodEnd) }) : null}
              {sub?.price?.grandfathered ? `${t('billing.plan.grandfathered')} ` : null}
              {sub && !sub.pendingPlan ? (sub.cancelAtPeriodEnd ? t('billing.plan.ends', { date: day(sub.currentPeriodEnd) }) : t('billing.plan.renews', { date: day(sub.currentPeriodEnd) })) : null}
            </small>
          </div>
        </Card>
        <Card className="st-card" d={200}>
          <CardHead title={t('billing.plan.billedBy', { provider: PROVIDERS[s.provider] })} sub={sub ? t(`billing.status.${sub.status === 'past_due' ? 'past_due' : 'active'}`) : t('billing.plan.choose')} />
          {sub ? (
            <div className="st-actions rv" style={{ '--i': 1 } as React.CSSProperties}>
              <PayButton />
              {sub.cancelAtPeriodEnd ? <ResumeButton /> : (
                <button type="button" className="btn soft sm" onClick={() => setCancelling(true)} data-testid="billing-cancel">
                  <Icon name="close" size={14} /> {t('billing.plan.cancel')}
                </button>
              )}
            </div>
          ) : null}
        </Card>
      </div>

      <Card className="st-card" d={280}>
        <CardHead title={t('billing.usage.title')} sub={t('billing.usage.sub')} />
        <div className="st-meters" data-testid="billing-meters">
          {s.usage.map((m, i) => (
            <MeterRow key={m.metric} m={m} i={i} currency={plan?.currency ?? 'CAD'} />
          ))}
        </div>
      </Card>

      <Card className="st-card" d={360}>
        <CardHead title={t('billing.invoices.title')} sub={t('billing.invoices.sub')} />
        <Invoices list={invoices.data?.data ?? null} error={invoices.error} />
      </Card>

      {picking ? <PlanPicker current={sub && plan ? { ...plan, interval: sub.interval } : null} pending={sub?.pendingPlan?.code ?? null} onClose={() => setPicking(false)} /> : null}
      {cancelling ? (
        <Confirm title={t('billing.plan.cancelTitle')} body={t('billing.plan.cancelBody')} action={t('billing.plan.cancel')} run={() => api('/billing/cancel', { method: 'POST' })} onClose={() => setCancelling(false)} />
      ) : null}
    </>
  )
}

function Dunning({ s }: { s: Summary }) {
  const { t } = useTranslation()
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '')
  if (s.dunning.adminSuspended) return <Alert tone="error">{t('billing.dunning.adminSuspended')}</Alert>
  if (s.status === 'past_due' && s.dunning.pastDueSince) return <Alert tone="error">{t('billing.dunning.pastDue', { date: day(s.dunning.pastDueSince), until: day(s.dunning.readOnlyAt) })}</Alert>
  if (s.status === 'read_only' && s.dunning.restrictedReason) return <Alert tone="error">{t(`billing.dunning.${s.dunning.restrictedReason}`, { date: day(s.dunning.suspendsAt) })}</Alert>
  if (s.status === 'suspended') return <Alert tone="error">{t('billing.dunning.suspended')}</Alert>
  return null
}

function MeterRow({ m, i, currency }: { m: Summary['usage'][number]; i: number; currency: string }) {
  const { t } = useTranslation()
  const tone = meterTone(m)
  const color = tone === 'red' ? 'var(--red)' : tone === 'amber' ? 'var(--amber)' : 'var(--accent)'
  return (
    <div className={cx('st-meter rv', tone === 'red' && 'over')} style={{ '--i': i + 1 } as React.CSSProperties} data-testid={`meter-${m.metric}`}>
      <div className="st-meter-top">
        <span className="st-row-ic">
          <Icon name={METRIC_ICON[m.metric] ?? 'layers'} size={16} />
        </span>
        <strong>{t(`billing.usage.metric.${m.metric}`)}</strong>
        <span className="st-meter-val">{m.included === null ? `${m.used} / ∞` : t('billing.usage.of', { used: m.used, limit: m.included })}</span>
      </div>
      <Progress value={meterPct(m)} color={color} />
      {m.extraPrice !== null && m.included !== null && m.used > m.included ? <small className="field-hint">{t('billing.usage.extra', { price: money(m.extraPrice, currency) })}</small> : null}
    </div>
  )
}

/**
 * Review item 3: the provider's page (Stripe's Customer Portal) to pay an open invoice and change the card, in every
 * state. Razorpay has none: the owner is told to pay the open invoice through support.
 */
function PayButton({ prominent = false }: { prominent?: boolean }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const m = useMutation({
    mutationFn: () => api<{ url: string | null }>('/billing/portal', { method: 'POST' }),
    onSuccess: (r) => {
      if (r.url) window.location.assign(r.url)
    },
  })
  return (
    <>
      {m.error ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
      {m.data && !m.data.url ? <Alert>{t('billing.portal.none')}</Alert> : null}
      <button type="button" className={cx('btn', prominent ? 'accent' : 'soft sm')} disabled={m.isPending} onClick={() => m.mutate()} data-testid={prominent ? 'billing-pay' : 'billing-card'}>
        <Icon name="dollar" size={14} /> {prominent ? t('billing.portal.pay') : t('billing.portal.card')}
      </button>
    </>
  )
}

function ResumeButton() {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const m = useMutation({ mutationFn: () => api('/billing/resume', { method: 'POST' }), onSuccess: () => void qc.invalidateQueries({ queryKey: ['settings'] }) })
  return (
    <>
      {m.error ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
      <button type="button" className="btn soft sm" disabled={m.isPending} onClick={() => m.mutate()} data-testid="billing-resume">
        <Icon name="refresh" size={14} /> {t('billing.plan.resume')}
      </button>
    </>
  )
}

function Invoices({ list, error }: { list: Invoice[] | null; error: unknown }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [fileError, setFileError] = useState<string | null>(null)
  if (error) return <Alert tone="error">{errorText(error)}</Alert>
  if (!list) return <p className="field-hint">{t('common.loading')}</p>
  if (!list.length) return <p className="field-hint">{t('billing.invoices.none')}</p>
  const save = async (inv: Invoice) => {
    setFileError(null)
    try {
      await download(`/billing/invoices/${inv.id}/pdf`, `${inv.number}.pdf`)
    } catch (err) {
      setFileError(errorText(err))
    }
  }
  return (
    <div className="table-wrap">
      {fileError ? <Alert tone="error">{fileError}</Alert> : null}
      <table className="table" data-testid="billing-invoices">
        <thead>
          <tr>
            <th>{t('billing.invoices.number')}</th>
            <th>{t('billing.invoices.date')}</th>
            <th>{t('billing.invoices.amount')}</th>
            <th>{t('billing.invoices.state')}</th>
            <th aria-label={t('billing.invoices.pdf')} />
          </tr>
        </thead>
        <tbody>
          {list.map((inv, i) => (
            <tr key={inv.id} style={{ '--i': i } as React.CSSProperties}>
              <td>
                <span className="st-inv">
                  <span className="st-row-ic">
                    <Icon name="receipt" size={16} />
                  </span>
                  <b>{inv.number}</b>
                </span>
              </td>
              <td>{new Date(inv.issuedAt).toLocaleDateString()}</td>
              <td>
                <b>{money(inv.amount, inv.currency)}</b>
              </td>
              <td>
                <Chip tone={inv.status === 'paid' ? 'green' : 'amber'} dot className="sm">
                  {t(`billing.invoices.status.${inv.status}`)}
                </Chip>
              </td>
              <td className="st-td-act">
                {inv.status === 'open' && inv.hostedUrl ? (
                  <a className="link-btn" href={inv.hostedUrl} target="_blank" rel="noopener noreferrer" data-testid="billing-invoice-pay">
                    <Icon name="external" size={15} /> {t('billing.invoices.payNow')}
                  </a>
                ) : null}
                <button type="button" className="link-btn" onClick={() => void save(inv)}>
                  <Icon name="download" size={15} /> {t('billing.invoices.pdf')}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The theme's upgrade modal (modals/Misc.jsx UpgradeModal), on the platform's plans. */
function PlanPicker({ current, pending, onClose }: { current: (Plan & { interval: 'month' | 'year' }) | null; pending: string | null; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const plans = useQuery({ queryKey: [...KEY, 'plans'], queryFn: () => api<{ data: Plan[] }>('/billing/plans') })
  const [interval, setInterval] = useState<'month' | 'year'>(current?.interval ?? 'month')
  const [busy, setBusy] = useState<string | null>(null)
  const go = useMutation({
    mutationFn: async (p: Plan) => {
      setBusy(p.code)
      if (!current) {
        const r = await api<{ url: string }>('/billing/checkout', { body: { planCode: p.code, interval } })
        window.location.assign(r.url)
        return 'redirect'
      }
      await api('/billing/change-plan', { body: { planCode: p.code, interval } })
      return 'changed'
    },
    onSuccess: (r) => {
      if (r === 'changed') {
        void qc.invalidateQueries({ queryKey: ['settings'] })
        onClose()
      }
    },
    onSettled: (r) => {
      if (r !== 'redirect') setBusy(null)
    },
  })
  const list = plans.data?.data ?? []
  return (
    <Modal open onClose={onClose} title={t('billing.plans.title')} sub={t('billing.plans.sub')} icon="crown" width={860} className="upgrade">
      <div className="up-cycle">
        <Segmented
          className="round"
          label={t('billing.plans.title')}
          items={[
            { value: 'month', label: t('billing.plans.monthly') },
            { value: 'year', label: t('billing.plans.yearly') },
          ]}
          value={interval}
          onChange={(v) => setInterval(v)}
        />
        <span className="chip green">{t('billing.plans.save')}</span>
      </div>
      {go.error ? <Alert tone="error">{errorText(go.error)}</Alert> : null}
      {busy && !current ? <Alert>{t('billing.plans.redirecting')}</Alert> : null}
      {plans.error ? <Alert tone="error">{errorText(plans.error)}</Alert> : null}
      <div className="plans">
        {list.map((p, i) => {
          const kind = changeKind(current, p, interval)
          const keep = kind === 'same' && pending !== null
          const label =
            kind === 'subscribe'
              ? t('billing.plans.choose', { plan: p.name })
              : keep
                ? t('billing.plans.keep', { plan: p.name })
                : kind === 'same'
                  ? t('billing.plans.current')
                  : kind === 'locked'
                    ? t('billing.plans.locked')
                    : kind === 'upgrade'
                      ? t('billing.plans.upgrade')
                      : t('billing.plans.downgrade')
          const best = p.code === 'pro_ai'
          return (
            <article key={p.code} className={cx('plan', best && 'best')} style={{ '--i': i } as React.CSSProperties} data-testid={`plan-${p.code}`}>
              <h4>{p.name}</h4>
              <div className="plan-price">
                <strong>{money(planPrice(p, interval), p.currency)}</strong>
                <span>
                  {interval === 'year' ? t('billing.plan.perYear') : t('billing.plan.perMonth')}
                  {p.features.perLocation ? ` · ${t('billing.plan.perLocation')}` : ''}
                </span>
              </div>
              <ul>
                <li>
                  <Icon name="check" size={15} stroke={2.6} />
                  {p.limits.staff == null ? t('billing.plans.staffUnlimited') : t('billing.plans.staff', { count: p.limits.staff })}
                </li>
                {p.features.extra.staff ? (
                  <li>
                    <Icon name="check" size={15} stroke={2.6} />
                    {t('billing.plans.extraStaff', { price: money(p.features.extra.staff.price, p.currency) })}
                  </li>
                ) : null}
                <li>
                  <Icon name="check" size={15} stroke={2.6} />
                  {p.features.ai ? t('billing.plans.ai', { count: p.limits.aiMinutes ?? 0 }) : t('billing.plans.noAi')}
                </li>
                {p.limits.sms != null ? (
                  <li>
                    <Icon name="check" size={15} stroke={2.6} />
                    {t('billing.plans.sms', { count: p.limits.sms })}
                  </li>
                ) : null}
                {p.features.perLocation ? (
                  <li>
                    <Icon name="check" size={15} stroke={2.6} />
                    {t('billing.plans.perLocation')}
                  </li>
                ) : null}
              </ul>
              <button
                type="button"
                className={cx('btn block', best ? 'accent' : 'soft')}
                disabled={busy !== null || (kind === 'same' && !keep) || kind === 'locked'}
                onClick={() => go.mutate(p)}
              >
                {busy === p.code ? <Icon name="refresh" size={16} className="spin" /> : null}
                {label}
              </button>
            </article>
          )
        })}
      </div>
    </Modal>
  )
}
