import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BUSINESS_TYPES, businessUpdateSchema, LOCALES } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Icon } from '../../components/typed'
import { LOCALE_NAMES } from '../../i18n'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import '../../styles/pages/settings-salon.css'

export interface Business {
  name: string
  slug: string
  businessType: string
  phone: string | null
  address: string | null
  city: string | null
  country: string
  currency: string
  timezone: string
  locale: string
  logoUrl: string | null
  brandColor: string | null
}

const BUSINESS_KEY = ['settings', 'business'] as const
const LOGO_MAX = 2 * 1024 * 1024
const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp']
/** Same swatches as the setup wizard's branding step. */
const SWATCHES = ['#7c5cff', '#4f7cff', '#14b8a6', '#22c55e', '#f59e0b', '#f43f5e', '#ec4899', '#0f172a']

function timeZones(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] }
  const list = intl.supportedValuesOf?.('timeZone') ?? []
  return list.includes(current) ? list : [current, ...list]
}

type Form = { name: string; businessType: string; phone: string; address: string; city: string; country: string; currency: string; timezone: string; locale: string }
const formOf = (b: Business): Form => ({ name: b.name, businessType: b.businessType, phone: b.phone ?? '', address: b.address ?? '', city: b.city ?? '', country: b.country, currency: b.currency, timezone: b.timezone, locale: b.locale })

/** Settings → Business: details, logo and brand colour (PLAN.md §2 Settings, §4 "logo upload", "brand color → accent"). */
export default function BusinessPanel() {
  const { t } = useTranslation()
  const { can } = useAuth()
  const q = useQuery({ queryKey: BUSINESS_KEY, queryFn: () => api<Business>('/business') })
  const errorText = useErrorText()
  if (q.isPending) return <Card className="st-card" d={120}><p className="field-hint">{t('common.loading')}</p></Card>
  if (q.isError)
    return (
      <Card className="st-card" d={120}>
        <Alert tone="error">{errorText(q.error)}</Alert>
        <button type="button" className="btn soft" onClick={() => void q.refetch()}>
          {t('common.tryAgain')}
        </button>
      </Card>
    )
  const canEdit = can('settings.manage')
  return (
    <>
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      <DetailsCard data={q.data} canEdit={canEdit} />
      <LogoCard data={q.data} canEdit={canEdit} />
      <ColourCard data={q.data} canEdit={canEdit} />
    </>
  )
}

function useSave() {
  const qc = useQueryClient()
  const { reload } = useAuth()
  return useMutation({
    mutationFn: (body: unknown) => api<Business>('/business', { method: 'PATCH', body }),
    onSuccess: (b) => {
      qc.setQueryData(BUSINESS_KEY, b)
      // The salon's name and colour are in the session (sidebar, accent): refresh it here rather than wait for the socket.
      void reload().catch(() => undefined)
    },
  })
}

function DetailsCard({ data, canEdit }: { data: Business; canEdit: boolean }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  // The form shows the saved values (live, as others save) until this person edits; then their edits until saved or reset.
  const base = useMemo(() => formOf(data), [data])
  const [edits, setEdits] = useState<Form | null>(null)
  const v = edits ?? base
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const save = useSave()
  const dirty = (Object.keys(v) as (keyof Form)[]).some((k) => v[k] !== base[k])
  const zones = useMemo(() => timeZones(data.timezone), [data.timezone])
  const set = (k: keyof Form) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setSaved(false)
    setEdits({ ...v, [k]: e.target.value })
  }

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const changed = Object.fromEntries((Object.keys(v) as (keyof Form)[]).filter((k) => v[k] !== base[k]).map((k) => [k, v[k]]))
    const p = businessUpdateSchema.safeParse(changed)
    if (!p.success) return setErrors(zodFields(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setSaved(true)
      setEdits(null)
    } catch (err) {
      setErrors(apiFields(err))
    }
  }

  const err = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  return (
    <Card className="st-card" d={120}>
      <CardHead title={t('settings.business.title')} sub={t('settings.business.sub')} />
      <form className="form st-fields" onSubmit={onSubmit} noValidate aria-label={t('settings.business.title')}>
        {err ? <Alert tone="error">{err}</Alert> : null}
        {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
        <fieldset disabled={!canEdit || save.isPending} style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 16 }}>
          <div className="field-row">
            <TextField label={t('auth.businessName')} name="name" value={v.name} onChange={set('name')} error={errors.name} maxLength={120} />
            <div className="field">
              <label className="field-label" htmlFor="st-type">
                {t('auth.businessType')}
              </label>
              <select id="st-type" className="input" value={v.businessType} onChange={set('businessType')}>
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
              <label className="field-label" htmlFor="st-tz">
                {t('onboarding.business.timezone')}
              </label>
              <select id="st-tz" className={cx('input', errors.timezone && 'invalid')} value={v.timezone} onChange={set('timezone')}>
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
              {errors.timezone ? <small className="field-error">{errors.timezone}</small> : null}
            </div>
            <div className="field">
              <label className="field-label" htmlFor="st-locale">
                {t('onboarding.business.locale')}
              </label>
              <select id="st-locale" className="input" value={v.locale} onChange={set('locale')}>
                {LOCALES.map((l) => (
                  <option key={l} value={l}>
                    {LOCALE_NAMES[l]}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </fieldset>
        <p className="field-hint">
          {t('onboarding.business.bookingLink')}: <b>/b/{data.slug}</b>
        </p>
        {canEdit ? (
          <div className="st-actions">
            <button type="button" className="btn ghost" disabled={!dirty || save.isPending} onClick={() => (setEdits(null), setErrors({}))}>
              {t('settings.reset')}
            </button>
            <button type="submit" className="btn accent" disabled={!dirty || save.isPending}>
              <Icon name="check" size={16} stroke={2.4} /> {t('settings.saveChanges')}
            </button>
          </div>
        ) : null}
      </form>
    </Card>
  )
}

function LogoCard({ data, canEdit }: { data: Business; canEdit: boolean }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { reload } = useAuth()
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const done = () => {
    void qc.invalidateQueries({ queryKey: BUSINESS_KEY })
    void reload().catch(() => undefined)
  }
  const upload = useMutation({
    mutationFn: (file: File) => {
      const fd = new FormData()
      fd.append('logo', file)
      return api<{ logoUrl: string }>('/business/logo', { method: 'POST', body: fd })
    },
    onSuccess: done,
    onError: (err) => setError(apiFields(err).logo ?? errorText(err)),
  })
  const remove = useMutation({ mutationFn: () => api('/business/logo', { method: 'DELETE' }), onSuccess: done, onError: (err) => setError(errorText(err)) })

  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // picking the same file again still fires
    if (!file) return
    setError(null)
    // Checked here for a quick answer; the server checks the file's real bytes again.
    if (!LOGO_TYPES.includes(file.type)) return setError(t('settings.logo.type'))
    if (file.size > LOGO_MAX) return setError(t('settings.logo.size'))
    upload.mutate(file)
  }
  const busy = upload.isPending || remove.isPending
  return (
    <Card className="st-card" d={200}>
      <CardHead title={t('settings.logo.title')} sub={t('settings.logo.sub')} />
      <div className="st-row">
        <span className="st-logo" aria-busy={busy}>
          {data.logoUrl ? <img src={data.logoUrl} alt={t('settings.logo.alt', { name: data.name })} /> : <Icon name="image" size={26} />}
        </span>
        <div>
          <strong>{data.logoUrl ? t('settings.logo.current') : t('settings.logo.none')}</strong>
          <small>{t('settings.logo.hint')}</small>
          {error ? (
            <small className="field-error" role="alert">
              {error}
            </small>
          ) : null}
        </div>
        {canEdit ? (
          <div className="st-actions">
            {data.logoUrl ? (
              <button type="button" className="btn ghost" disabled={busy} onClick={() => (setError(null), remove.mutate())}>
                {t('settings.logo.remove')}
              </button>
            ) : null}
            <button type="button" className="btn soft" disabled={busy} onClick={() => input.current?.click()}>
              <Icon name="upload" size={16} /> {data.logoUrl ? t('settings.logo.replace') : t('settings.logo.upload')}
            </button>
            <input ref={input} type="file" accept={LOGO_TYPES.join(',')} hidden onChange={pick} aria-label={t('settings.logo.upload')} data-testid="logo-input" />
          </div>
        ) : null}
      </div>
    </Card>
  )
}

function ColourCard({ data, canEdit }: { data: Business; canEdit: boolean }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const save = useSave()
  const [error, setError] = useState<string | null>(null)
  const choose = (brandColor: string | null) => {
    if (!canEdit || brandColor === data.brandColor) return
    setError(null)
    save.mutate({ brandColor }, { onError: (err) => setError(apiFields(err).brandColor ?? errorText(err)) })
  }
  const current = data.brandColor?.toLowerCase() ?? null
  // The native picker reports every step of a drag: save once it rests.
  const [draft, setDraft] = useState<string | null>(null)
  useEffect(() => {
    if (draft === null) return
    const id = setTimeout(() => (choose(draft), setDraft(null)), 400)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft])
  return (
    <Card className="st-card" d={280}>
      <CardHead title={t('onboarding.branding.color')} sub={t('settings.colour.sub')} />
      <div className="swatches" role="group" aria-label={t('onboarding.branding.color')}>
        <button type="button" className="swatch none" aria-pressed={current === null} disabled={!canEdit || save.isPending} onClick={() => choose(null)}>
          {t('onboarding.branding.none')}
        </button>
        {SWATCHES.map((c) => (
          <button key={c} type="button" className="swatch" style={{ background: c }} aria-label={c} aria-pressed={current === c} disabled={!canEdit || save.isPending} onClick={() => choose(c)} />
        ))}
        <input
          type="color"
          aria-label={t('settings.colour.custom')}
          value={draft ?? current ?? '#7c5cff'}
          disabled={!canEdit || save.isPending}
          onChange={(e) => setDraft(e.target.value.toLowerCase())}
          style={{ width: 46, height: 38, border: 0, background: 'none' }}
        />
      </div>
      {error ? <small className="field-error">{error}</small> : <p className="field-hint">{t('settings.colour.hint')}</p>}
    </Card>
  )
}
