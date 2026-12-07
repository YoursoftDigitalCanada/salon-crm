import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useNavigate, useSearchParams } from 'react-router'
import {
  BUSINESS_TYPES,
  LOCALES,
  ONBOARDING_STEPS,
  type OnboardingStep,
  onboardingBrandingSchema,
  onboardingBusinessSchema,
  onboardingHoursSchema,
  onboardingServicesSchema,
} from '@salon/shared'
import { useAuth } from '../app/auth'
import { Alert, apiFields, AuthLayout, TextField, useErrorText } from '../auth/kit'
import { Icon } from '../components/typed'
import { LOCALE_NAMES } from '../i18n'
import { api, ApiError } from '../lib/api'
import { cx } from '../lib/format'

export interface OnboardingState {
  step: number
  done: boolean
  steps: OnboardingStep[]
  business: { name: string; slug: string; businessType: string; phone: string | null; address: string | null; city: string | null; country: string; currency: string; timezone: string; locale: string }
  hours: { weekday: number; isClosed: boolean; openTime: string | null; closeTime: string | null; breakStart: string | null; breakEnd: string | null }[]
  services: { id: string; name: string; category: string | null; durationMin: number; price: string }[]
  branding: { brandColor: string | null }
}

type Errors = Record<string, string>

/** zod issues → "field" / "days.3.closeTime" keys (the step's own data paths). */
function issuesToErrors(issues: { path: (string | number)[]; message: string }[]): Errors {
  const out: Errors = {}
  for (const i of issues) {
    const k = i.path.join('.') || '_'
    if (!out[k]) out[k] = i.message
  }
  return out
}

const KEY = ['onboarding'] as const

export default function Onboarding() {
  const { t } = useTranslation()
  const { session, reload } = useAuth()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [params, setParams] = useSearchParams()
  const q = useQuery({ queryKey: KEY, queryFn: () => api<OnboardingState>('/onboarding') })
  const errorText = useErrorText()

  if (!session?.tenant) return <Navigate to="/onboarding/new" replace />
  if (q.isPending) return <AuthLayout title={t('common.loading')}>{null}</AuthLayout>
  if (q.isError) {
    if (q.error instanceof ApiError && q.error.status === 403) return <Navigate to="/" replace />
    return (
      <AuthLayout title={t('common.genericError')}>
        <Alert tone="error">{errorText(q.error)}</Alert>
        <button type="button" className="btn accent lg block" onClick={() => void q.refetch()}>
          {t('common.tryAgain')}
        </button>
      </AuthLayout>
    )
  }

  const data = q.data
  const fromUrl = ONBOARDING_STEPS.indexOf(params.get('step') as OnboardingStep)
  // You may revisit any finished step, or open the next one; never skip ahead.
  const maxOpen = Math.min(data.step, ONBOARDING_STEPS.length - 1)
  const index = fromUrl >= 0 && fromUrl <= maxOpen ? fromUrl : maxOpen
  const step = ONBOARDING_STEPS[index]!
  const goTo = (i: number) => setParams({ step: ONBOARDING_STEPS[i]! }, { replace: false })

  const saved = async (next: OnboardingState) => {
    qc.setQueryData(KEY, next)
    if (index === ONBOARDING_STEPS.length - 1) {
      await reload()
      void navigate('/', { replace: true, state: { welcome: true } })
    } else goTo(index + 1)
  }

  return (
    <AuthLayout wide title={t('onboarding.title', { salon: data.business.name })} sub={t('onboarding.sub')}>
      <nav className="ob-steps" aria-label={t('onboarding.stepOf', { n: index + 1, total: ONBOARDING_STEPS.length })}>
        {ONBOARDING_STEPS.map((s, i) => (
          <button key={s} type="button" className={cx('ob-step', i < data.step && 'done', i === index && 'current')} disabled={i > maxOpen} aria-current={i === index ? 'step' : undefined} onClick={() => goTo(i)}>
            <i>{i < data.step ? '✓' : i + 1}</i>
            {t(`onboarding.steps.${s}`)}
          </button>
        ))}
      </nav>
      <p className="field-hint" style={{ textAlign: 'center' }}>
        {t('onboarding.stepOf', { n: index + 1, total: ONBOARDING_STEPS.length })}
      </p>
      {step === 'business' ? <BusinessStep key={step} data={data} onSaved={saved} /> : null}
      {step === 'hours' ? <HoursStep key={step} data={data} onSaved={saved} onBack={() => goTo(index - 1)} /> : null}
      {step === 'services' ? <ServicesStep key={step} data={data} onSaved={saved} onBack={() => goTo(index - 1)} /> : null}
      {step === 'team' ? <TeamStep key={step} onSaved={saved} onBack={() => goTo(index - 1)} /> : null}
      {step === 'branding' ? <BrandingStep key={step} data={data} onSaved={saved} onBack={() => goTo(index - 1)} /> : null}
    </AuthLayout>
  )
}

/** Save one step: client validation first (same schema as the API), then PATCH; API field errors land on the fields. */
function useStep(step: OnboardingStep, onSaved: (s: OnboardingState) => Promise<void> | void) {
  const errorText = useErrorText()
  const [errors, setErrors] = useState<Errors>({})
  const [error, setError] = useState<string | null>(null)
  const m = useMutation({
    mutationFn: (data: unknown) => api<OnboardingState>('/onboarding', { method: 'PATCH', body: { step, data } }),
    onSuccess: async (s) => {
      setErrors({})
      setError(null)
      await onSaved(s)
    },
    onError: (err) => {
      setErrors(apiFields(err))
      setError(errorText(err))
    },
  })
  const submit = (parsed: { success: true; data: unknown } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } }) => {
    if (!parsed.success) {
      setErrors(issuesToErrors(parsed.error.issues))
      setError(null)
      return
    }
    m.mutate(parsed.data)
  }
  return { errors, error, busy: m.isPending, submit }
}

function Actions({ onBack, busy, label, extra }: { onBack?: () => void; busy: boolean; label?: string; extra?: ReactNode }) {
  const { t } = useTranslation()
  return (
    <div className="ob-actions">
      {onBack ? (
        <button type="button" className="btn ghost" onClick={onBack}>
          {t('common.back')}
        </button>
      ) : (
        <span />
      )}
      <div className="right">
        {extra}
        <button type="submit" className="btn accent lg" disabled={busy}>
          {label ?? t('common.continue')}
        </button>
      </div>
    </div>
  )
}

function timeZones(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] }
  const list = intl.supportedValuesOf?.('timeZone') ?? []
  return list.includes(current) ? list : [current, ...list]
}

function BusinessStep({ data, onSaved }: { data: OnboardingState; onSaved: (s: OnboardingState) => Promise<void> }) {
  const { t } = useTranslation()
  const b = data.business
  const [v, setV] = useState({ name: b.name, businessType: b.businessType, phone: b.phone ?? '', address: b.address ?? '', city: b.city ?? '', country: b.country, currency: b.currency, timezone: b.timezone, locale: b.locale })
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV((cur) => ({ ...cur, [k]: e.target.value }))
  const { errors, error, busy, submit } = useStep('business', onSaved)
  const zones = useMemo(() => timeZones(b.timezone), [b.timezone])
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit(onboardingBusinessSchema.safeParse(v))
  }
  return (
    <form className="form" onSubmit={onSubmit} noValidate aria-label={t('onboarding.business.heading')}>
      <h2>{t('onboarding.business.heading')}</h2>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="field-row">
        <TextField label={t('auth.businessName')} name="name" value={v.name} onChange={set('name')} error={errors.name} maxLength={120} />
        <div className="field">
          <label className="field-label" htmlFor="ob-type">
            {t('auth.businessType')}
          </label>
          <select id="ob-type" className="input" value={v.businessType} onChange={set('businessType')}>
            {BUSINESS_TYPES.map((x) => (
              <option key={x} value={x}>
                {t(`businessTypes.${x}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="field-row">
        <TextField label={t('onboarding.business.phone')} name="phone" type="tel" autoComplete="tel" placeholder="+919876543210" value={v.phone} onChange={set('phone')} error={errors.phone} />
        <TextField label={t('onboarding.business.city')} name="city" value={v.city} onChange={set('city')} error={errors.city} maxLength={100} />
      </div>
      <TextField label={t('onboarding.business.address')} name="address" autoComplete="street-address" value={v.address} onChange={set('address')} error={errors.address} maxLength={300} />
      <div className="field-row">
        <TextField label={t('onboarding.business.country')} name="country" value={v.country} onChange={set('country')} error={errors.country} maxLength={2} />
        <TextField label={t('onboarding.business.currency')} name="currency" value={v.currency} onChange={set('currency')} error={errors.currency} maxLength={3} />
      </div>
      <div className="field-row">
        <div className="field">
          <label className="field-label" htmlFor="ob-tz">
            {t('onboarding.business.timezone')}
          </label>
          <select id="ob-tz" className={cx('input', errors.timezone && 'invalid')} value={v.timezone} onChange={set('timezone')}>
            {zones.map((z) => (
              <option key={z} value={z}>
                {z.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
          {errors.timezone ? <small className="field-error">{errors.timezone}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="ob-locale">
            {t('onboarding.business.locale')}
          </label>
          <select id="ob-locale" className="input" value={v.locale} onChange={set('locale')}>
            {LOCALES.map((l) => (
              <option key={l} value={l}>
                {LOCALE_NAMES[l]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="field-hint">
        {t('onboarding.business.bookingLink')}: <b>/b/{b.slug}</b>
      </p>
      <Actions busy={busy} />
    </form>
  )
}

/** Monday first, as salons read their week. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]

function HoursStep({ data, onSaved, onBack }: { data: OnboardingState; onSaved: (s: OnboardingState) => Promise<void>; onBack: () => void }) {
  const { t, i18n } = useTranslation()
  const [days, setDays] = useState(data.hours)
  const { errors, error, busy, submit } = useStep('hours', onSaved)
  const dayName = (wd: number) => new Intl.DateTimeFormat(i18n.resolvedLanguage, { weekday: 'long' }).format(new Date(Date.UTC(2024, 0, 7 + wd)))
  const patch = (wd: number, p: Partial<OnboardingState['hours'][number]>) => setDays((list) => list.map((d) => (d.weekday === wd ? { ...d, ...p } : d)))
  const copyMonday = () => {
    const mon = days.find((d) => d.weekday === 1)!
    setDays((list) => list.map((d) => (d.isClosed || d.weekday === 1 ? d : { ...d, openTime: mon.openTime, closeTime: mon.closeTime, breakStart: mon.breakStart, breakEnd: mon.breakEnd })))
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit(onboardingHoursSchema.safeParse({ days }))
  }
  const err = (wd: number, f: string) => errors[`days.${days.findIndex((d) => d.weekday === wd)}.${f}`]
  return (
    <form className="form" onSubmit={onSubmit} noValidate aria-label={t('onboarding.hours.heading')}>
      <h2>{t('onboarding.hours.heading')}</h2>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div>
        {WEEK_ORDER.map((wd) => {
          const d = days.find((x) => x.weekday === wd)!
          const name = dayName(wd)
          const dayErr = err(wd, 'openTime') ?? err(wd, 'closeTime') ?? err(wd, 'breakStart') ?? err(wd, 'breakEnd')
          return (
            <div className="ob-day" key={wd} data-weekday={wd}>
              <strong>{name}</strong>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={!d.isClosed}
                  aria-label={`${name}: ${t('onboarding.hours.open')}`}
                  onChange={(e) => patch(wd, e.target.checked ? { isClosed: false, openTime: d.openTime ?? '10:00', closeTime: d.closeTime ?? '20:00' } : { isClosed: true })}
                />
                {d.isClosed ? t('onboarding.hours.closed') : t('onboarding.hours.open')}
              </label>
              {d.isClosed ? (
                <span />
              ) : (
                <div className="times">
                  <input className={cx('input', err(wd, 'openTime') && 'invalid')} type="time" aria-label={`${name}: ${t('onboarding.hours.from')}`} value={d.openTime ?? ''} onChange={(e) => patch(wd, { openTime: e.target.value || null })} />
                  <span>–</span>
                  <input className={cx('input', err(wd, 'closeTime') && 'invalid')} type="time" aria-label={`${name}: ${t('onboarding.hours.to')}`} value={d.closeTime ?? ''} onChange={(e) => patch(wd, { closeTime: e.target.value || null })} />
                  {d.breakStart !== null || d.breakEnd !== null ? (
                    <>
                      <span className="field-hint">{t('onboarding.hours.break')}</span>
                      <input className={cx('input', err(wd, 'breakStart') && 'invalid')} type="time" aria-label={`${name}: ${t('onboarding.hours.break')} ${t('onboarding.hours.from')}`} value={d.breakStart ?? ''} onChange={(e) => patch(wd, { breakStart: e.target.value || null })} />
                      <span>–</span>
                      <input className={cx('input', err(wd, 'breakEnd') && 'invalid')} type="time" aria-label={`${name}: ${t('onboarding.hours.break')} ${t('onboarding.hours.to')}`} value={d.breakEnd ?? ''} onChange={(e) => patch(wd, { breakEnd: e.target.value || null })} />
                      <button type="button" className="link" onClick={() => patch(wd, { breakStart: null, breakEnd: null })}>
                        {t('onboarding.hours.removeBreak')}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="link" onClick={() => patch(wd, { breakStart: '13:00', breakEnd: '14:00' })}>
                      {t('onboarding.hours.addBreak')}
                    </button>
                  )}
                  {dayErr ? <small className="field-error" style={{ width: '100%' }}>{dayErr}</small> : null}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <Actions
        busy={busy}
        onBack={onBack}
        extra={
          <button type="button" className="btn soft" onClick={copyMonday}>
            {t('onboarding.hours.copyAll')}
          </button>
        }
      />
    </form>
  )
}

interface ServiceRow {
  key: string
  id?: string
  name: string
  category?: string
  durationMin: string
  price: string
}

function ServicesStep({ data, onSaved, onBack }: { data: OnboardingState; onSaved: (s: OnboardingState) => Promise<void>; onBack: () => void }) {
  const { t, i18n } = useTranslation()
  const { session } = useAuth()
  const currency = session?.tenant?.currency ?? data.business.currency
  const [rows, setRows] = useState<ServiceRow[]>(() =>
    data.services.map((s) => ({ key: s.id, id: s.id, name: s.name, category: s.category ?? undefined, durationMin: String(s.durationMin), price: Number(s.price) === 0 ? '' : s.price })),
  )
  const { errors, error, busy, submit } = useStep('services', onSaved)
  const set = (key: string, p: Partial<ServiceRow>) => setRows((list) => list.map((r) => (r.key === key ? { ...r, ...p } : r)))
  const zero = rows.filter((r) => !r.price || Number(r.price) === 0).length
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit(
      onboardingServicesSchema.safeParse({
        services: rows.map((r) => ({ id: r.id, name: r.name, category: r.category, durationMin: Number(r.durationMin), price: r.price.trim() === '' ? '0' : r.price.replace(',', '.') })),
      }),
    )
  }
  const err = (i: number, f: string) => errors[`services.${i}.${f}`]
  const symbol = useMemo(() => {
    try {
      return new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'currency', currency }).formatToParts(0).find((p) => p.type === 'currency')?.value ?? currency
    } catch {
      return currency
    }
  }, [currency, i18n.resolvedLanguage])
  return (
    <form className="form" onSubmit={onSubmit} noValidate aria-label={t('onboarding.services.heading')}>
      <h2>{t('onboarding.services.heading')}</h2>
      <p className="field-hint">{t('onboarding.services.sub')}</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {errors.services ? <Alert tone="error">{errors.services}</Alert> : null}
      {rows.length ? (
        <div className="ob-svc ob-svc-head" aria-hidden="true">
          <span>{t('onboarding.services.name')}</span>
          <span>{t('onboarding.services.duration')}</span>
          <span>{t('onboarding.services.price', { currency: symbol })}</span>
          <span />
        </div>
      ) : (
        <p className="field-hint">{t('onboarding.services.empty')}</p>
      )}
      {rows.map((r, i) => (
        <div className="ob-svc" key={r.key} data-testid="service-row">
          <div className="field">
            <input className={cx('input', err(i, 'name') && 'invalid')} aria-label={t('onboarding.services.name')} value={r.name} maxLength={120} onChange={(e) => set(r.key, { name: e.target.value })} />
            {err(i, 'name') ? <small className="field-error">{err(i, 'name')}</small> : null}
          </div>
          <div className="field">
            <input className={cx('input', err(i, 'durationMin') && 'invalid')} aria-label={`${r.name || t('onboarding.services.name')}: ${t('onboarding.services.duration')}`} type="number" min={5} max={720} step={5} value={r.durationMin} onChange={(e) => set(r.key, { durationMin: e.target.value })} />
            {err(i, 'durationMin') ? <small className="field-error">{err(i, 'durationMin')}</small> : null}
          </div>
          <div className="field">
            <input className={cx('input', err(i, 'price') && 'invalid')} aria-label={`${r.name || t('onboarding.services.name')}: ${t('onboarding.services.price', { currency: symbol })}`} inputMode="decimal" placeholder="0" value={r.price} onChange={(e) => set(r.key, { price: e.target.value })} />
            {err(i, 'price') ? <small className="field-error">{err(i, 'price')}</small> : null}
          </div>
          <button type="button" className="row-del" aria-label={t('onboarding.services.remove', { name: r.name })} onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))}>
            <Icon name="trash" size={17} />
          </button>
        </div>
      ))}
      <button type="button" className="btn soft" style={{ justifySelf: 'start' }} onClick={() => setRows((list) => [...list, { key: `new-${Date.now()}-${list.length}`, name: '', durationMin: '30', price: '' }])}>
        <Icon name="plus" size={16} /> {t('onboarding.services.add')}
      </button>
      {zero > 0 && rows.length ? <Alert>{t('onboarding.services.zeroWarning', { count: zero })}</Alert> : null}
      <Actions busy={busy} onBack={onBack} />
    </form>
  )
}

const INVITE_ROLES = ['manager', 'receptionist', 'staff'] as const

function TeamStep({ onSaved, onBack }: { onSaved: (s: OnboardingState) => Promise<void>; onBack: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<(typeof INVITE_ROLES)[number]>('staff')
  const [sent, setSent] = useState<{ email: string; role: string }[]>([])
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [inviting, setInviting] = useState(false)
  const { error, busy, submit } = useStep('team', onSaved)

  const invite = async () => {
    if (!email.trim() || inviting) return
    setInviting(true)
    setInviteError(null)
    try {
      await api('/invitations', { body: { email: email.trim(), role } })
      setSent((list) => [{ email: email.trim().toLowerCase(), role }, ...list])
      setEmail('')
    } catch (err) {
      setInviteError(apiFields(err).email ?? errorText(err))
    } finally {
      setInviting(false)
    }
  }
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit({ success: true, data: {} })
  }
  return (
    <form className="form" onSubmit={onSubmit} noValidate aria-label={t('onboarding.team.heading')}>
      <h2>{t('onboarding.team.heading')}</h2>
      <p className="field-hint">{t('onboarding.team.sub')}</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="field-row" style={{ alignItems: 'end' }}>
        <TextField
          label={t('onboarding.team.email')}
          name="inviteEmail"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={inviteError ?? undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void invite()
            }
          }}
        />
        <div className="field">
          <label className="field-label" htmlFor="ob-role">
            {t('onboarding.team.role')}
          </label>
          <select id="ob-role" className="input" value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
            {INVITE_ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`roles.${r}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <button type="button" className="btn soft" style={{ justifySelf: 'start' }} disabled={inviting || !email.trim()} onClick={() => void invite()}>
        <Icon name="send" size={16} /> {t('onboarding.team.invite')}
      </button>
      {sent.length ? (
        <div className="ob-invites" role="list">
          {sent.map((s) => (
            <div className="ob-invite" role="listitem" key={s.email}>
              <span>{s.email}</span>
              <span className="field-hint">
                {t(`roles.${s.role}`)} · {t('onboarding.team.pending')}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <Actions busy={busy} onBack={onBack} label={sent.length ? t('common.continue') : t('common.skip')} />
    </form>
  )
}

/** The theme's accents, plus "none" (keep the theme colour). */
const SWATCHES = ['#7c5cff', '#4f7cff', '#14b8a6', '#22c55e', '#f59e0b', '#f43f5e', '#ec4899', '#0f172a']

function BrandingStep({ data, onSaved, onBack }: { data: OnboardingState; onSaved: (s: OnboardingState) => Promise<void>; onBack: () => void }) {
  const { t } = useTranslation()
  const [color, setColor] = useState<string | null>(data.branding.brandColor)
  const { errors, error, busy, submit } = useStep('branding', onSaved)
  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit(onboardingBrandingSchema.safeParse({ brandColor: color }))
  }
  return (
    <form className="form" onSubmit={onSubmit} noValidate aria-label={t('onboarding.branding.heading')}>
      <h2>{t('onboarding.branding.heading')}</h2>
      <p className="field-hint">{t('onboarding.branding.sub')}</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div className="field">
        <span className="field-label">{t('onboarding.branding.color')}</span>
        <div className="swatches">
          <button type="button" className="swatch none" aria-pressed={color === null} onClick={() => setColor(null)}>
            {t('onboarding.branding.none')}
          </button>
          {SWATCHES.map((c) => (
            <button key={c} type="button" className="swatch" style={{ background: c }} aria-label={c} aria-pressed={color?.toLowerCase() === c} onClick={() => setColor(c)} />
          ))}
          <input type="color" aria-label={t('onboarding.branding.color')} value={color ?? '#7c5cff'} onChange={(e) => setColor(e.target.value)} style={{ width: 46, height: 38, border: 0, background: 'none' }} />
        </div>
        {errors.brandColor ? <small className="field-error">{errors.brandColor}</small> : null}
      </div>
      <Actions busy={busy} onBack={onBack} label={t('onboarding.branding.finish')} />
    </form>
  )
}
