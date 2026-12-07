import { type FormEvent, type ReactNode, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { bookingSettingsSchema, DEPOSIT_MODES, SLOT_INTERVALS } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, TextField, useErrorText, zodFields } from '../../auth/kit'
import { Card, CardHead, Icon } from '../../components/typed'
import { api } from '../../lib/api'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'

interface Booking {
  slotIntervalMin: number
  minNoticeMin: number
  maxAdvanceDays: number
  allowAnyStaff: boolean
  autoConfirm: boolean
  cancelWindowH: number
  rescheduleWindowH: number
  depositMode: (typeof DEPOSIT_MODES)[number]
  depositValue: string
  requireOtp: boolean
  waitlistEnabled: boolean
  termsText: string | null
  googleReviewUrl: string | null
  reviewRequests: boolean
  reviewRequestDelayH: number
}

const KEY = ['settings', 'booking'] as const
/** Booking notice is stored in minutes; people think of it in minutes, hours or days. */
const UNITS = { min: 1, h: 60, d: 1440 } as const
type Unit = keyof typeof UNITS
const bestUnit = (m: number): Unit => (m > 0 && m % 1440 === 0 ? 'd' : m > 0 && m % 60 === 0 ? 'h' : 'min')

/** The form keeps numbers as typed text, so a half-typed value never jumps around. */
type Form = Omit<Booking, 'slotIntervalMin' | 'maxAdvanceDays' | 'cancelWindowH' | 'rescheduleWindowH' | 'minNoticeMin' | 'termsText' | 'googleReviewUrl' | 'reviewRequestDelayH'> & {
  slotIntervalMin: string
  notice: string
  noticeUnit: Unit
  maxAdvanceDays: string
  cancelWindowH: string
  rescheduleWindowH: string
  termsText: string
  googleReviewUrl: string
  reviewRequestDelayH: string
}
const formOf = (b: Booking): Form => {
  const unit = bestUnit(b.minNoticeMin)
  return {
    ...b,
    slotIntervalMin: String(b.slotIntervalMin),
    notice: String(b.minNoticeMin / UNITS[unit]),
    noticeUnit: unit,
    maxAdvanceDays: String(b.maxAdvanceDays),
    cancelWindowH: String(b.cancelWindowH),
    rescheduleWindowH: String(b.rescheduleWindowH),
    termsText: b.termsText ?? '',
    googleReviewUrl: b.googleReviewUrl ?? '',
    reviewRequestDelayH: String(b.reviewRequestDelayH),
  }
}
const num = (s: string) => (s.trim() === '' ? NaN : Number(s))
const toBody = (f: Form) => ({
  slotIntervalMin: num(f.slotIntervalMin),
  minNoticeMin: Math.round(num(f.notice) * UNITS[f.noticeUnit]),
  maxAdvanceDays: num(f.maxAdvanceDays),
  allowAnyStaff: f.allowAnyStaff,
  autoConfirm: f.autoConfirm,
  cancelWindowH: num(f.cancelWindowH),
  rescheduleWindowH: num(f.rescheduleWindowH),
  depositMode: f.depositMode,
  depositValue: f.depositMode === 'percent' || f.depositMode === 'fixed' ? f.depositValue : '0',
  requireOtp: f.requireOtp,
  waitlistEnabled: f.waitlistEnabled,
  termsText: f.termsText,
  googleReviewUrl: f.googleReviewUrl,
  reviewRequests: f.reviewRequests,
  reviewRequestDelayH: num(f.reviewRequestDelayH),
})
/** API and schema errors name the stored field; show them on the input that edits it. */
const onInputs = (e: Record<string, string>) => {
  const { minNoticeMin, ...rest } = e
  return minNoticeMin ? { ...rest, notice: minNoticeMin } : rest
}

/** Settings → Booking policy: how online booking behaves (PLAN.md §2 Settings "booking policy"). */
export default function BookingPanel() {
  const { t } = useTranslation()
  const { can, session } = useAuth()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const canEdit = can('settings.manage')
  const currency = session?.tenant?.currency ?? ''
  const q = useQuery({ queryKey: KEY, queryFn: () => api<Booking>('/booking-settings') })
  const base = useMemo(() => (q.data ? formOf(q.data) : null), [q.data])
  const [edits, setEdits] = useState<Form | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const save = useMutation({ mutationFn: (body: unknown) => api<Booking>('/booking-settings', { method: 'PUT', body }), onSuccess: (b) => qc.setQueryData(KEY, b) })
  if (!base) return <PanelPending error={q.error} retry={() => void q.refetch()} />

  const v = edits ?? base
  const dirty = JSON.stringify(v) !== JSON.stringify(base)
  const set = <K extends keyof Form>(k: K, value: Form[K]) => {
    setSaved(false)
    setEdits({ ...v, [k]: value })
  }
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = bookingSettingsSchema.safeParse(toBody(v))
    if (!p.success) return setErrors(onInputs(zodFields(p.error.issues)))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setEdits(null)
      setSaved(true)
    } catch (err) {
      setErrors(onInputs(apiFields(err)))
    }
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  const check = (k: 'allowAnyStaff' | 'autoConfirm' | 'requireOtp' | 'waitlistEnabled' | 'reviewRequests', icon: string) => (
    <label className="st-row st-switch" key={k}>
      <span className="st-row-ic">
        <Icon name={icon} size={18} />
      </span>
      <div>
        <strong>{t(`settings.booking.${k}`)}</strong>
        <small>{t(`settings.booking.${k}Hint`)}</small>
      </div>
      <input type="checkbox" checked={v[k]} onChange={(e) => set(k, e.target.checked)} />
    </label>
  )

  return (
    <form onSubmit={onSubmit} noValidate aria-label={t('settings.booking.title')} className="st-stack">
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
      <fieldset disabled={!canEdit || save.isPending} className="st-fieldset">
        <Card className="st-card" d={120}>
          <CardHead title={t('settings.booking.title')} sub={t('settings.booking.sub')} />
          <div className="form st-fields">
            <div className="field-row">
              <Select label={t('settings.booking.slot')} hint={t('settings.booking.slotHint')} value={v.slotIntervalMin} onChange={(x) => set('slotIntervalMin', x)} error={errors.slotIntervalMin}>
                {SLOT_INTERVALS.map((m) => (
                  <option key={m} value={m}>
                    {t('settings.booking.minutes', { count: m })}
                  </option>
                ))}
              </Select>
              <TextField label={t('settings.booking.ahead')} hint={t('settings.booking.aheadHint')} name="maxAdvanceDays" type="number" inputMode="numeric" min={1} max={730} value={v.maxAdvanceDays} onChange={(e) => set('maxAdvanceDays', e.target.value)} error={errors.maxAdvanceDays} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="bk-notice">
                {t('settings.booking.notice')}
              </label>
              <div className="st-inline">
                <input id="bk-notice" className={errors.notice ? 'input invalid' : 'input'} type="number" inputMode="numeric" min={0} value={v.notice} onChange={(e) => set('notice', e.target.value)} aria-describedby="bk-notice-msg" />
                <select className="input" aria-label={t('settings.booking.noticeUnit')} value={v.noticeUnit} onChange={(e) => set('noticeUnit', e.target.value as Unit)}>
                  {(Object.keys(UNITS) as Unit[]).map((u) => (
                    <option key={u} value={u}>
                      {t(`settings.booking.unit.${u}`)}
                    </option>
                  ))}
                </select>
              </div>
              <small id="bk-notice-msg" className={errors.notice ? 'field-error' : 'field-hint'}>
                {errors.notice ?? t('settings.booking.noticeHint')}
              </small>
            </div>
            <div className="field-row">
              <TextField label={t('settings.booking.cancel')} hint={t('settings.booking.windowHint')} name="cancelWindowH" type="number" inputMode="numeric" min={0} max={720} value={v.cancelWindowH} onChange={(e) => set('cancelWindowH', e.target.value)} error={errors.cancelWindowH} />
              <TextField label={t('settings.booking.reschedule')} hint={t('settings.booking.windowHint')} name="rescheduleWindowH" type="number" inputMode="numeric" min={0} max={720} value={v.rescheduleWindowH} onChange={(e) => set('rescheduleWindowH', e.target.value)} error={errors.rescheduleWindowH} />
            </div>
          </div>
          {check('autoConfirm', 'checkCircle')}
          {check('allowAnyStaff', 'users')}
          {check('waitlistEnabled', 'clock')}
          {check('requireOtp', 'shield')}
        </Card>

        <Card className="st-card" d={200}>
          <CardHead title={t('settings.booking.deposit')} sub={t('settings.booking.depositSub')} />
          <div className="form st-fields">
            <div className="field-row">
              <Select label={t('settings.booking.depositMode')} value={v.depositMode} onChange={(x) => set('depositMode', x as Form['depositMode'])}>
                {DEPOSIT_MODES.map((m) => (
                  <option key={m} value={m}>
                    {t(`settings.booking.depositModes.${m}`)}
                  </option>
                ))}
              </Select>
              {v.depositMode === 'percent' || v.depositMode === 'fixed' ? (
                <TextField
                  label={v.depositMode === 'percent' ? t('settings.booking.depositPercent') : t('settings.booking.depositAmount', { currency })}
                  name="depositValue"
                  inputMode="decimal"
                  value={v.depositValue}
                  onChange={(e) => set('depositValue', e.target.value)}
                  error={errors.depositValue}
                />
              ) : (
                <span />
              )}
            </div>
            <div className="field">
              <label className="field-label" htmlFor="bk-terms">
                {t('settings.booking.terms')}
              </label>
              <textarea id="bk-terms" className="input" rows={4} maxLength={5000} value={v.termsText} onChange={(e) => set('termsText', e.target.value)} placeholder={t('settings.booking.termsExample')} />
              {errors.termsText ? <small className="field-error">{errors.termsText}</small> : <small className="field-hint">{t('settings.booking.termsHint')}</small>}
            </div>
          </div>
        </Card>

        <Card className="st-card" d={280}>
          <CardHead title={t('settings.booking.reviews')} sub={t('settings.booking.reviewsSub')} />
          {check('reviewRequests', 'mail')}
          <div className="form st-fields">
            <div className="field-row">
              <TextField
                label={t('settings.booking.reviewDelay')}
                hint={t('settings.booking.reviewDelayHint')}
                name="reviewRequestDelayH"
                type="number"
                inputMode="numeric"
                min={0}
                max={168}
                disabled={!v.reviewRequests}
                value={v.reviewRequestDelayH}
                onChange={(e) => set('reviewRequestDelayH', e.target.value)}
                error={errors.reviewRequestDelayH}
              />
              <span />
            </div>
            <TextField
              label={t('settings.booking.googleReviewUrl')}
              hint={t('settings.booking.googleReviewUrlHint')}
              name="googleReviewUrl"
              type="url"
              inputMode="url"
              placeholder="https://g.page/r/…/review"
              value={v.googleReviewUrl}
              onChange={(e) => set('googleReviewUrl', e.target.value)}
              error={errors.googleReviewUrl}
            />
          </div>
        </Card>
      </fieldset>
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
  )
}

function Select({ label, hint, value, onChange, error, children }: { label: string; hint?: string; value: string; onChange: (v: string) => void; error?: string; children: ReactNode }) {
  const id = `sel-${label.replace(/\W+/g, '-').toLowerCase()}`
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select id={id} className={error ? 'input invalid' : 'input'} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      {error ? <small className="field-error">{error}</small> : hint ? <small className="field-hint">{hint}</small> : null}
    </div>
  )
}
