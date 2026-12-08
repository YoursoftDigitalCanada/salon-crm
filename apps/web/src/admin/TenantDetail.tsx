import { type FormEvent, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams } from 'react-router'
import { IMPERSONATION_MINUTES } from '@salon/shared'
import { Alert, apiFields, useErrorText } from '../auth/kit'
import { Card, CardHead, Chip, Empty, Icon, Modal, PageHead, Toggle } from '../components/typed'
import { adoptSession, api, type Session } from '../lib/api'
import { type AdminPlan, type AdminTenantDetail, diffText, impersonable, type ImpersonationRow, money, TENANT_STATUS_TONE } from './data'

/** One salon: owner, plan, status, trial, this month's usage, members (act as one), feature flags, impersonations, audit. */
export default function TenantDetailPage() {
  const { id = '' } = useParams()
  const { t, i18n } = useTranslation()
  const lang = i18n.resolvedLanguage ?? 'en'
  const errorText = useErrorText()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const key = ['admin', 'tenant', id]
  const q = useQuery({ queryKey: key, queryFn: () => api<AdminTenantDetail>(`/admin/tenants/${id}`), retry: false })
  const [actAs, setActAs] = useState<string | null>(null)

  const flags = useMutation({
    mutationFn: (v: { key: string; on: boolean }) => api(`/admin/tenants/${id}/flags`, { method: 'PATCH', body: { flags: { [v.key]: v.on } } }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin'] }),
  })
  const stop = useMutation({
    mutationFn: (sessionId: string) => api(`/admin/impersonations/${sessionId}/stop`, { method: 'POST' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: key }),
  })

  const when = (iso: string | null) => (iso ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : '—')
  const day = (iso: string | null) => (iso ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(iso)) : '—')

  if (q.isError)
    return (
      <>
        <PageHead title={t('admin.tenant.title')} />
        <Alert tone="error">{errorText(q.error)}</Alert>
      </>
    )
  if (!q.data) return <p className="muted">{t('admin.loading')}</p>
  const d = q.data
  const people = impersonable(d.members)

  return (
    <>
      <PageHead title={d.name} sub={`${d.slug} · ${d.country} · ${d.currency} · ${d.timezone}`} eyebrow={t('admin.tenant.title')}>
        <button type="button" className="btn ghost" onClick={() => void navigate('/admin/tenants')}>
          <Icon name="arrowLeft" size={16} /> {t('admin.tenant.back')}
        </button>
        <button type="button" className="btn accent" disabled={!people.length} onClick={() => setActAs(people.find((m) => m.role === 'owner')?.user.id ?? people[0]?.user.id ?? null)}>
          <Icon name="eye" size={16} /> {t('admin.impersonate.action')}
        </button>
      </PageHead>

      <div className="admin-grid">
        <Card className="admin-card">
          <CardHead title={t('admin.tenant.account')} />
          <dl className="admin-dl">
            <dt>{t('admin.tenants.status')}</dt>
            <dd>
              <Chip tone={TENANT_STATUS_TONE[d.status] ?? 'muted'} dot>
                {t(`admin.status.${d.status}`, { defaultValue: d.status })}
              </Chip>
            </dd>
            <dt>{t('admin.tenants.plan')}</dt>
            <dd>{d.plan?.name ?? '—'}</dd>
            <dt>{t('admin.tenants.trialEnds')}</dt>
            <dd>{day(d.trialEndsAt)}</dd>
            <dt>{t('admin.tenants.owner')}</dt>
            <dd>{d.owner ? `${d.owner.name} · ${d.owner.email}${d.owner.phone ? ` · ${d.owner.phone}` : ''}` : '—'}</dd>
            <dt>{t('admin.tenants.created')}</dt>
            <dd>{day(d.createdAt)}</dd>
            <dt>{t('admin.tenant.subscription')}</dt>
            <dd>
              {d.subscription
                ? `${d.subscription.provider} · ${d.subscription.status} · ${d.subscription.interval} × ${d.subscription.quantity}${d.subscription.currentPeriodEnd ? ` · ${t('admin.tenant.periodEnds', { date: day(d.subscription.currentPeriodEnd) })}` : ''}`
                : t('admin.tenant.noSubscription')}
            </dd>
          </dl>
        </Card>

        <BillingActions tenantId={id} status={d.status} planCode={d.plan?.code ?? ''} />

        <Card className="admin-card">
          <CardHead title={t('admin.tenant.usage')} sub={d.usage.month} />
          <dl className="admin-dl">
            <dt>{t('admin.usage.aiMinutes')}</dt>
            <dd data-testid="ai-minutes">
              {d.usage.voice.minutes.toLocaleString(lang)} <small className="muted">({t('admin.usage.calls', { count: d.usage.voice.calls })})</small>
            </dd>
            <dt title={t('admin.usage.billedHint')}>{t('admin.usage.billedAi')}</dt>
            <dd>{d.usage.billed ? d.usage.billed.aiMinutes.toLocaleString(lang) : '—'}</dd>
            <dt>{t('admin.usage.waCharged')}</dt>
            <dd>{d.usage.whatsapp.chargedMessages.toLocaleString(lang)}</dd>
            <dt>{t('admin.usage.waFree')}</dt>
            <dd>{d.usage.whatsapp.freeMessages.toLocaleString(lang)}</dd>
            <dt>{t('admin.usage.waCost')}</dt>
            <dd>{d.usage.whatsapp.charges.length ? d.usage.whatsapp.charges.map((c) => money(c.amount, c.currency, lang)).join(' · ') : '—'}</dd>
          </dl>
        </Card>

        <Card className="admin-card">
          <CardHead title={t('admin.flags.title')} sub={t('admin.flags.sub')} />
          {flags.isError ? <Alert tone="error">{errorText(flags.error)}</Alert> : null}
          <ul className="admin-list">
            {d.flags.map((f) => (
              <li key={f.key}>
                <div>
                  <strong>{f.label}</strong>
                  <small className="muted admin-sub">{f.description}</small>
                </div>
                <Toggle on={f.enabled} label={f.label} onChange={(on) => flags.mutate({ key: f.key, on })} />
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <Card className="admin-card">
        <CardHead title={t('admin.tenant.members')} sub={t('admin.tenant.membersSub')} />
        <div className="table-wrap">
          <table className="table admin-table" data-testid="admin-members">
            <thead>
              <tr>
                <th>{t('admin.tenant.member')}</th>
                <th>{t('admin.tenant.role')}</th>
                <th>{t('admin.tenants.status')}</th>
                <th>{t('admin.tenant.lastLogin')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.members.map((m) => (
                <tr key={m.membershipId}>
                  <td>
                    {m.user.name}
                    <small className="muted admin-sub">{m.user.email}</small>
                  </td>
                  <td>{m.role}</td>
                  <td>{m.status}</td>
                  <td>{when(m.user.lastLoginAt)}</td>
                  <td className="admin-right">
                    {people.some((p) => p.user.id === m.user.id) ? (
                      <button type="button" className="btn soft sm" onClick={() => setActAs(m.user.id)}>
                        {t('admin.impersonate.as')}
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="admin-card">
        <CardHead title={t('admin.impersonations.title')} sub={t('admin.impersonations.sub', { minutes: IMPERSONATION_MINUTES })} />
        {stop.isError ? <Alert tone="error">{errorText(stop.error)}</Alert> : null}
        {d.impersonations.length ? <ImpersonationTable rows={d.impersonations} when={when} onStop={(sid) => stop.mutate(sid)} /> : <Empty icon="eye" title={t('admin.impersonations.none')} />}
      </Card>

      <Card className="admin-card">
        <CardHead title={t('admin.tenant.recentAudit')} />
        {d.recentAudit.length ? (
          <ul className="admin-audit">
            {d.recentAudit.map((a) => (
              <li key={a.id}>
                <code>{a.action}</code>
                <span>
                  {a.impersonator ? t('admin.audit.support', { name: a.user?.name ?? '' }) : (a.user?.name ?? '—')}
                  {a.impersonator ? ` (${t('admin.audit.via', { name: a.impersonator.name })})` : ''}
                </span>
                <small className="muted">{when(a.at)}</small>
                <small className="muted admin-diff">{diffText(a.diff)}</small>
              </li>
            ))}
          </ul>
        ) : (
          <Empty icon="shield" title={t('admin.audit.none')} />
        )}
      </Card>

      {actAs !== null ? (
        <ImpersonateModal
          tenantId={id}
          members={people}
          initial={actAs}
          onClose={() => setActAs(null)}
          onStarted={(s) => {
            qc.clear()
            adoptSession(s)
            void navigate('/', { replace: true })
          }}
        />
      ) : null}
    </>
  )
}

export function ImpersonationTable({ rows, when, onStop }: { rows: ImpersonationRow[]; when: (iso: string | null) => string; onStop?: (sessionId: string) => void }) {
  const { t } = useTranslation()
  return (
    <div className="table-wrap">
      <table className="table admin-table" data-testid="admin-impersonations">
        <thead>
          <tr>
            <th>{t('admin.impersonations.admin')}</th>
            <th>{t('admin.impersonations.target')}</th>
            <th>{t('admin.impersonations.reason')}</th>
            <th>{t('admin.impersonations.started')}</th>
            <th>{t('admin.tenants.status')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{r.admin.name || r.admin.email}</td>
              <td>{r.target.name || r.target.email}</td>
              <td className="admin-reason">{r.reason}</td>
              <td>{when(r.startedAt)}</td>
              <td>
                <Chip tone={r.state === 'live' ? 'red' : 'muted'} dot={r.state === 'live'}>
                  {t(`admin.impersonations.state.${r.state}`)}
                </Chip>
              </td>
              <td className="admin-right">
                {r.state === 'live' && onStop ? (
                  <button type="button" className="btn soft sm" onClick={() => onStop(r.id)}>
                    {t('admin.impersonations.stop')}
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ImpersonateModal({
  tenantId,
  members,
  initial,
  onClose,
  onStarted,
}: {
  tenantId: string
  members: AdminTenantDetail['members']
  initial: string
  onClose: () => void
  onStarted: (s: Session) => void
}) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [userId, setUserId] = useState(initial)
  const [reason, setReason] = useState('')
  const [fieldError, setFieldError] = useState<string>()
  const m = useMutation({
    mutationFn: () => api<Session>(`/admin/tenants/${tenantId}/impersonate`, { body: { userId, reason: reason.trim() } }),
    onSuccess: onStarted,
    onError: (err) => setFieldError(apiFields(err).reason),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (reason.trim().length < 3) return setFieldError(t('admin.impersonate.reasonNeeded'))
    setFieldError(undefined)
    m.mutate()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('admin.impersonate.title')}
      sub={t('admin.impersonate.sub', { minutes: IMPERSONATION_MINUTES })}
      icon="eye"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button type="submit" form="admin-impersonate" className="btn accent" disabled={m.isPending}>
            {t('admin.impersonate.start')}
          </button>
        </>
      }
    >
      <form id="admin-impersonate" className="form" onSubmit={submit} noValidate>
        {m.isError && !fieldError ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
        <div className="field">
          <label className="field-label" htmlFor="imp-user">
            {t('admin.impersonate.member')}
          </label>
          <select id="imp-user" className="input" value={userId} onChange={(e) => setUserId(e.target.value)}>
            {members.map((x) => (
              <option key={x.user.id} value={x.user.id}>
                {x.user.name} · {x.user.email} · {x.role}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="imp-reason">
            {t('admin.impersonate.reason')}
          </label>
          <textarea id="imp-reason" className={`input${fieldError ? ' invalid' : ''}`} rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('admin.impersonate.reasonHint')} />
          {fieldError ? <small className="field-error">{fieldError}</small> : null}
        </div>
      </form>
    </Modal>
  )
}

/**
 * Suspend / lift, change plan, extend the trial: billing does each (BillingService, through /admin/tenants/:id/…) and
 * audits it on the salon.
 */
function BillingActions({ tenantId, status, planCode }: { tenantId: string; status: string; planCode: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const plans = useQuery({ queryKey: ['admin', 'plans'], queryFn: () => api<{ data: AdminPlan[] }>('/admin/plans') })
  const [days, setDays] = useState('7')
  const [plan, setPlan] = useState(planCode)
  const [reason, setReason] = useState('')
  const [done, setDone] = useState<string | null>(null)
  const m = useMutation({
    mutationFn: (v: { path: 'trial' | 'plan' | 'status'; body: unknown; done: string }) => api(`/admin/tenants/${tenantId}/${v.path}`, { method: 'PATCH', body: v.body }),
    onMutate: () => setDone(null),
    onSuccess: (_r, v) => {
      setDone(v.done)
      void qc.invalidateQueries({ queryKey: ['admin'] })
    },
  })
  const suspended = status === 'suspended'
  return (
    <Card className="admin-card" data-testid="admin-billing-actions">
      <CardHead title={t('admin.billing.title')} sub={t('admin.billing.sub')} />
      {m.isError ? <Alert tone="error">{errorText(m.error)}</Alert> : null}
      {done ? <Alert tone="success">{done}</Alert> : null}
      <form
        className="admin-row"
        onSubmit={(e) => {
          e.preventDefault()
          m.mutate({ path: 'trial', body: { days: Number(days) }, done: t('admin.billing.trialDone') })
        }}
      >
        <label className="field-label" htmlFor="adm-days">
          {t('admin.billing.days')}
        </label>
        <input id="adm-days" className="input" type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} />
        <button type="submit" className="btn soft sm" disabled={m.isPending}>
          {t('admin.billing.extend')}
        </button>
      </form>
      <form
        className="admin-row"
        onSubmit={(e) => {
          e.preventDefault()
          if (plan) m.mutate({ path: 'plan', body: { planCode: plan }, done: t('admin.billing.planDone') })
        }}
      >
        <label className="field-label" htmlFor="adm-plan">
          {t('admin.tenants.plan')}
        </label>
        <select id="adm-plan" className="input" value={plan} onChange={(e) => setPlan(e.target.value)}>
          <option value="">—</option>
          {(plans.data?.data ?? []).map((p) => (
            <option key={p.code} value={p.code}>
              {p.name}
            </option>
          ))}
        </select>
        <button type="submit" className="btn soft sm" disabled={m.isPending || !plan || plan === planCode}>
          {t('admin.billing.changePlan')}
        </button>
      </form>
      <form
        className="admin-row"
        onSubmit={(e) => {
          e.preventDefault()
          if (suspended) m.mutate({ path: 'status', body: { status: 'active' }, done: t('admin.billing.activated') })
          else m.mutate({ path: 'status', body: { status: 'suspended', reason: reason.trim() }, done: t('admin.billing.suspended') })
        }}
      >
        {suspended ? null : (
          <>
            <label className="field-label" htmlFor="adm-reason">
              {t('admin.billing.reason')}
            </label>
            <input id="adm-reason" className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </>
        )}
        <button type="submit" className={`btn sm ${suspended ? 'soft' : 'danger'}`} disabled={m.isPending || (!suspended && reason.trim().length < 3)}>
          {suspended ? t('admin.billing.activate') : t('admin.billing.suspend')}
        </button>
      </form>
    </Card>
  )
}
