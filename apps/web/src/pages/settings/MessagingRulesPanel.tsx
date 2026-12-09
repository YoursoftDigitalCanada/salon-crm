import { type FormEvent, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type MessagingRules, messagingRulesSchema, type MessagingRulesView, type RuleChatChannel, type SmsHoursRange } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, TextField, useErrorText } from '../../auth/kit'
import { Card, CardHead, Icon } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { PanelPending } from './common'
import '../../styles/pages/settings-salon.css'
import './messaging-rules.css'

const MESSAGING_RULES_KEY = ['settings', 'messagingRules'] as const

interface Form {
  automatedOn: boolean
  hoursOn: boolean
  days: SmsHoursRange[][]
  perDay: string
  perClientDay: string
  perClientWeek: string
  scheduleOn: boolean
  schedule: { email: boolean; chat: RuleChatChannel[] }[]
}

/** The chat order a day can have, as one choice each. */
const ORDERS: { key: string; chat: RuleChatChannel[] }[] = [
  { key: 'waSms', chat: ['whatsapp', 'sms'] },
  { key: 'smsWa', chat: ['sms', 'whatsapp'] },
  { key: 'wa', chat: ['whatsapp'] },
  { key: 'sms', chat: ['sms'] },
  { key: 'none', chat: [] },
]
const orderKey = (chat: RuleChatChannel[]) => ORDERS.find((o) => o.chat.join() === chat.join())?.key ?? 'waSms'
/** Monday first, as a salon's week reads; the values stay 0 Sunday … 6 Saturday. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]

const capText = (n: number | null) => (n === null ? '' : String(n))
const formOf = (r: MessagingRules): Form => ({
  automatedOn: r.automatedOn,
  hoursOn: r.smsHours.enabled,
  days: r.smsHours.days.map((d) => d.map((x) => ({ ...x }))),
  perDay: capText(r.smsCaps.perDay),
  perClientDay: capText(r.smsCaps.perClientDay),
  perClientWeek: capText(r.smsCaps.perClientWeek),
  scheduleOn: r.daySchedule.enabled,
  schedule: r.daySchedule.days.map((d) => ({ email: d.email, chat: [...d.chat] })),
})
const cap = (s: string) => (s.trim() === '' ? null : Number(s))
const toBody = (f: Form) => ({
  automatedOn: f.automatedOn,
  smsHours: { enabled: f.hoursOn, days: f.days },
  smsCaps: { perDay: cap(f.perDay), perClientDay: cap(f.perClientDay), perClientWeek: cap(f.perClientWeek) },
  daySchedule: { enabled: f.scheduleOn, days: f.schedule },
})
/** Every issue by its whole path ("smsHours.days.1.0.from"), first message only. */
const issuesOf = (issues: { path: (string | number)[]; message: string }[]) => {
  const out: Record<string, string> = {}
  for (const i of issues) {
    const k = i.path.join('.')
    if (!out[k]) out[k] = i.message
  }
  return out
}
const apiIssues = (err: unknown) => {
  if (!(err instanceof ApiError)) return {}
  return Object.fromEntries(Object.entries(err.fields).map(([k, v]) => [k, v[0] ?? '']))
}

/**
 * Settings → Messaging rules (Phase 18F): the main switch for the messages that go to clients by themselves, the hours
 * texts may go and how many, and which channels each day of the week uses. The rules themselves: packages/shared
 * messaging-rules.ts and apps/api rules.service.ts.
 */
export default function MessagingRulesPanel() {
  const { t, i18n } = useTranslation()
  const { can } = useAuth()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const canEdit = can('settings.manage')
  const q = useQuery({ queryKey: MESSAGING_RULES_KEY, queryFn: () => api<MessagingRulesView>('/messaging/rules') })
  const base = useMemo(() => (q.data ? formOf(q.data) : null), [q.data])
  const [edits, setEdits] = useState<Form | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saved, setSaved] = useState(false)
  const save = useMutation({ mutationFn: (body: unknown) => api<MessagingRulesView>('/messaging/rules', { method: 'PUT', body }), onSuccess: (r) => qc.setQueryData(MESSAGING_RULES_KEY, r) })
  const dayName = useMemo(() => {
    // 2026-12-06 is a Sunday: day d is 6 + d December.
    const f = new Intl.DateTimeFormat(i18n.language, { weekday: 'long', timeZone: 'UTC' })
    return (d: number) => f.format(new Date(Date.UTC(2026, 11, 6 + d)))
  }, [i18n.language])
  if (!base || !q.data) return <PanelPending error={q.error} retry={() => void q.refetch()} />

  const v = edits ?? base
  const dirty = JSON.stringify(v) !== JSON.stringify(base)
  const change = (next: Form) => {
    setSaved(false)
    setEdits(next)
  }
  const set = <K extends keyof Form>(k: K, value: Form[K]) => change({ ...v, [k]: value })
  const setDay = (d: number, ranges: SmsHoursRange[]) => set('days', v.days.map((x, i) => (i === d ? ranges : x)))
  const setScheme = (d: number, s: Form['schedule'][number]) => set('schedule', v.schedule.map((x, i) => (i === d ? s : x)))
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const p = messagingRulesSchema.safeParse(toBody(v))
    if (!p.success) return setErrors(issuesOf(p.error.issues))
    setErrors({})
    try {
      await save.mutateAsync(p.data)
      setEdits(null)
      setSaved(true)
    } catch (err) {
      setErrors(apiIssues(err))
    }
  }
  const failure = save.error && !Object.keys(apiIssues(save.error)).length ? errorText(save.error) : null
  const capField = (k: 'perDay' | 'perClientDay' | 'perClientWeek') => (
    <TextField
      label={t(`settings.messagingRules.${k}`)}
      hint={t('settings.messagingRules.noLimitHint')}
      name={k}
      inputMode="numeric"
      value={v[k]}
      onChange={(e) => set(k, e.target.value)}
      error={errors[`smsCaps.${k}`]}
    />
  )
  const sender = q.data.smsSender

  return (
    <form onSubmit={onSubmit} noValidate aria-label={t('settings.messagingRules.title')} className="st-stack" data-testid="messaging-rules">
      {!canEdit ? <Alert>{t('settings.readOnly')}</Alert> : null}
      {failure ? <Alert tone="error">{failure}</Alert> : null}
      {Object.keys(errors).length ? <Alert tone="error">{t('settings.messagingRules.fix')}</Alert> : null}
      {saved && !dirty ? <Alert tone="success">{t('settings.saved')}</Alert> : null}
      <fieldset disabled={!canEdit || save.isPending} className="st-fieldset">
        <Card className="st-card" d={120}>
          <CardHead title={t('settings.messagingRules.title')} sub={t('settings.messagingRules.sub', { timezone: q.data.timezone })} />
          <div className="form st-fields">
            <label className="st-row st-switch">
              <span className="st-row-ic">
                <Icon name="bolt" size={18} />
              </span>
              <div>
                <strong>{t('settings.messagingRules.automatedOn')}</strong>
                <small>{t('settings.messagingRules.automatedOnHint')}</small>
              </div>
              <input type="checkbox" data-testid="rules-automated" checked={v.automatedOn} onChange={(e) => set('automatedOn', e.target.checked)} />
            </label>
          </div>
        </Card>

        <Card className="st-card" d={180}>
          <CardHead title={t('settings.messagingRules.smsTitle')} sub={t('settings.messagingRules.smsSub')} />
          <div className="form st-fields">
            <p className="muted" data-testid="rules-sender">
              {sender ? t('settings.messagingRules.sender', { sender: sender.hint ?? sender.provider }) : t('settings.messagingRules.platformSender')}
            </p>
            <label className="st-row st-switch">
              <span className="st-row-ic">
                <Icon name="clock" size={18} />
              </span>
              <div>
                <strong>{t('settings.messagingRules.hoursOn')}</strong>
                <small>{t('settings.messagingRules.hoursOnHint')}</small>
              </div>
              <input type="checkbox" data-testid="rules-hours-on" checked={v.hoursOn} onChange={(e) => set('hoursOn', e.target.checked)} />
            </label>
            {errors['smsHours.days'] ? <small className="field-error">{errors['smsHours.days']}</small> : null}
            {v.hoursOn
              ? WEEK_ORDER.map((d) => (
                  <div key={d} className="mr-day" data-testid={`rules-hours-${d}`}>
                    <div>
                      <strong>{dayName(d)}</strong>
                      {v.days[d]!.length ? null : <small>{t('settings.messagingRules.noTexts')}</small>}
                    </div>
                    <div className="mr-times">
                      {v.days[d]!.map((r, i) => {
                        const err = errors[`smsHours.days.${d}.${i}.from`] ?? errors[`smsHours.days.${d}.${i}.to`]
                        return (
                          <div key={i} className="mr-range">
                            <input
                              type="time"
                              className={err ? 'input invalid' : 'input'}
                              aria-label={t('settings.messagingRules.from', { day: dayName(d) })}
                              value={r.from}
                              onChange={(e) => setDay(d, v.days[d]!.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)))}
                            />
                            <input
                              type="time"
                              className={err ? 'input invalid' : 'input'}
                              aria-label={t('settings.messagingRules.to', { day: dayName(d) })}
                              value={r.to === '24:00' ? '00:00' : r.to}
                              onChange={(e) => setDay(d, v.days[d]!.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))}
                            />
                            <button type="button" className="btn ghost sm" aria-label={t('settings.messagingRules.remove')} onClick={() => setDay(d, v.days[d]!.filter((_, j) => j !== i))}>
                              <Icon name="close" size={14} />
                            </button>
                            {err ? <small className="field-error">{err}</small> : null}
                          </div>
                        )
                      })}
                      {v.days[d]!.length < 4 ? (
                        <button type="button" className="btn soft sm" onClick={() => setDay(d, [...v.days[d]!, { from: '09:00', to: '20:00' }])}>
                          <Icon name="plus" size={14} /> {t('settings.messagingRules.addTime')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))
              : null}
            <p className="field-hint">{t('settings.messagingRules.hoursRule')}</p>
            <div className="field-row">
              {capField('perDay')}
              {capField('perClientDay')}
              {capField('perClientWeek')}
            </div>
          </div>
        </Card>

        <Card className="st-card" d={240}>
          <CardHead title={t('settings.messagingRules.scheduleTitle')} sub={t('settings.messagingRules.scheduleSub')} />
          <div className="form st-fields">
            <label className="st-row st-switch">
              <span className="st-row-ic">
                <Icon name="calendar" size={18} />
              </span>
              <div>
                <strong>{t('settings.messagingRules.scheduleOn')}</strong>
                <small>{t('settings.messagingRules.scheduleOnHint')}</small>
              </div>
              <input type="checkbox" data-testid="rules-schedule-on" checked={v.scheduleOn} onChange={(e) => set('scheduleOn', e.target.checked)} />
            </label>
            {v.scheduleOn
              ? WEEK_ORDER.map((d) => (
                  <div key={d} className="mr-sched" data-testid={`rules-day-${d}`}>
                    <div className="field">
                      <label className="field-label" htmlFor={`rules-order-${d}`}>
                        {dayName(d)}
                      </label>
                      <select id={`rules-order-${d}`} className="input" value={orderKey(v.schedule[d]!.chat)} onChange={(e) => setScheme(d, { ...v.schedule[d]!, chat: ORDERS.find((o) => o.key === e.target.value)!.chat })}>
                        {ORDERS.map((o) => (
                          <option key={o.key} value={o.key}>
                            {t(`settings.messagingRules.order.${o.key}`)}
                          </option>
                        ))}
                      </select>
                      {errors[`daySchedule.days.${d}.chat`] ? <small className="field-error">{errors[`daySchedule.days.${d}.chat`]}</small> : null}
                    </div>
                    <label className="st-switch">
                      <input type="checkbox" checked={v.schedule[d]!.email} onChange={(e) => setScheme(d, { ...v.schedule[d]!, email: e.target.checked })} /> {t('settings.messagingRules.email')}
                    </label>
                  </div>
                ))
              : null}
            <p className="field-hint">{t('settings.messagingRules.precedence')}</p>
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
