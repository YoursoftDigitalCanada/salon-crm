import { type CSSProperties, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { StatusAction } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, useErrorText } from '../../auth/kit'
import { Chip, Icon, Modal } from '../../components/typed'
import { api, download } from '../../lib/api'
import { useNav } from '../clients/data'
import { type Appointment, calendarKeys, clockAt, dateOf, nextActions, STATUS_COLOR } from './data'

const ACTION_ICON: Record<StatusAction, string> = {
  confirm: 'check',
  'check-in': 'arrowRight',
  start: 'play',
  complete: 'checkCircle',
  cancel: 'close',
  'no-show': 'flag',
}

/** One appointment: who, what, when, and the next steps of its status flow. */
export function AppointmentModal({ appt, tz, onClose }: { appt: Appointment; tz: string; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { go, toast } = useNav()
  const { session, can, hasModule } = useAuth()
  const currency = session?.tenant?.currency ?? 'INR'
  const money = useMemo(() => new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'currency', currency }), [i18n.resolvedLanguage, currency])
  const [cancelling, setCancelling] = useState(false)
  const [reason, setReason] = useState('')
  const [scope, setScope] = useState<'one' | 'following'>('one')
  // Fresh copy (another device may have moved it along since the calendar loaded).
  const live = useQuery({ queryKey: calendarKeys.one(appt.id), queryFn: () => api<Appointment>(`/appointments/${appt.id}`), initialData: appt })
  const a = live.data
  const links = useQuery({ queryKey: [...calendarKeys.one(appt.id), 'links'], queryFn: () => api<{ google: string; icsPath: string }>(`/appointments/${appt.id}/calendar`) })
  const [saving, setSaving] = useState<unknown>(null)
  const act = useMutation({
    mutationFn: (action: StatusAction) => api<Appointment & { alsoCancelled?: string[] }>(`/appointments/${a.id}/${action}`, { body: action === 'cancel' ? { reason, ...(a.recurrenceId ? { scope } : {}) } : {} }),
    onSuccess: ({ alsoCancelled, ...next }, action) => {
      qc.setQueryData(calendarKeys.one(a.id), next)
      void qc.invalidateQueries({ queryKey: calendarKeys.all })
      setCancelling(false)
      toast({
        title: alsoCancelled?.length ? t('calendar.repeat.cancelledMore', { count: alsoCancelled.length }) : t(`calendar.done.${action}`),
        body: `${a.client?.name ?? t('calendar.noClient')} · ${a.refCode}`,
        icon: 'check',
      })
    },
    onError: () => void live.refetch(),
  })
  const day = new Date(`${dateOf(a.startsAt, tz)}T12:00:00Z`).toLocaleDateString(i18n.language, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
  const actions = nextActions(a.status, a.startsAt)

  return (
    <Modal open onClose={onClose} title={a.client?.name ?? t('calendar.noClient')} sub={`${a.refCode} · ${day}, ${clockAt(a.startsAt, tz)}–${clockAt(a.endsAt, tz)}`} icon="calendar" width={560}>
      <div className="cal-detail">
        <p className="cal-status-line">
          <span className="cal-status" style={{ '--tc': STATUS_COLOR[a.status] } as CSSProperties}>
            <i /> {t(`calendar.status.${a.status}`)}
          </span>
          <Chip>{t(`calendar.source.${a.source}`)}</Chip>
          {a.recurrenceId ? (
            <Chip>
              <Icon name="refresh" size={12} /> {t('calendar.repeat.partOf')}
            </Chip>
          ) : null}
          {a.client?.phone ? <span className="muted">{a.client.phone}</span> : null}
        </p>
        <ul className="cal-items" aria-label={t('calendar.services')}>
          {a.items.map((i) => (
            <li key={i.id}>
              <span className="cal-item-time">
                {clockAt(i.startsAt, tz)}–{clockAt(i.endsAt, tz)}
              </span>
              <span className="grow">
                <strong>{i.serviceName}</strong>
                <small className="muted">
                  {i.staffName}
                  {i.resourceName ? ` · ${i.resourceName}` : ''}
                </small>
              </span>
              <span className="cal-price">{money.format(Number(i.price))}</span>
            </li>
          ))}
          <li className="cal-total">
            <span className="grow">{t('calendar.total')}</span>
            <strong className="cal-price">{money.format(Number(a.total))}</strong>
          </li>
          {a.deposit ? (
            <li className="cal-total" data-testid="deposit">
              <span className="grow">{t(`calendar.deposit.${a.deposit.status}`)}</span>
              <span className="cal-price">{money.format(Number(a.deposit.amount))}</span>
            </li>
          ) : null}
        </ul>
        {a.notes ? (
          <p className="cal-note">
            <Icon name="note" size={14} /> {a.notes}
          </p>
        ) : null}
        {a.internalNotes ? (
          <p className="cal-note internal">
            <Icon name="lock" size={14} /> {a.internalNotes}
          </p>
        ) : null}

        {cancelling ? (
          <form
            className="cal-cancel"
            onSubmit={(e) => {
              e.preventDefault()
              act.mutate('cancel')
            }}
          >
            <label className="field-label" htmlFor="cancel-reason">
              {t('calendar.cancelReason')}
            </label>
            <input id="cancel-reason" className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} autoFocus />
            {a.recurrenceId ? (
              <fieldset className="cal-scope">
                <legend className="field-label">{t('calendar.repeat.which')}</legend>
                {(['one', 'following'] as const).map((v) => (
                  <label key={v} className="cal-check">
                    <input type="radio" name="cancel-scope" value={v} checked={scope === v} onChange={() => setScope(v)} /> {t(`calendar.repeat.scope.${v}`)}
                  </label>
                ))}
              </fieldset>
            ) : null}
            <div className="cal-actions">
              <button type="button" className="btn ghost" onClick={() => setCancelling(false)}>
                {t('calendar.keep')}
              </button>
              <button type="submit" className="btn danger" disabled={act.isPending}>
                {t('calendar.action.cancel')}
              </button>
            </div>
          </form>
        ) : actions.length ? (
          <div className="cal-actions" role="group" aria-label={t('calendar.changeStatus')}>
            {actions.map((action) => (
              <button
                key={action}
                type="button"
                className={`btn ${action === 'cancel' || action === 'no-show' ? 'outline' : 'accent'}`}
                disabled={act.isPending}
                onClick={() => (action === 'cancel' ? setCancelling(true) : act.mutate(action))}
              >
                <Icon name={ACTION_ICON[action]} size={16} /> {t(`calendar.action.${action}`)}
              </button>
            ))}
          </div>
        ) : (
          <p className="muted">{t('calendar.final')}</p>
        )}
        {act.error ? <Alert tone="error">{errorText(act.error)}</Alert> : null}
        {hasModule('pos') && can('pos.sell') && a.status !== 'cancelled' && a.status !== 'no_show' ? (
          <div className="cal-actions">
            <button type="button" className="btn accent" onClick={() => go('pos', a.id)}>
              <Icon name="dollar" size={16} /> {t('calendar.checkout')}
            </button>
          </div>
        ) : null}
        <div className="cal-actions" role="group" aria-label={t('calendar.links.title')}>
          {a.client ? (
            <button type="button" className="btn ghost sm" onClick={() => go('contacts', a.client!.id)}>
              <Icon name="user" size={14} /> {t('calendar.openClient')}
            </button>
          ) : null}
          {links.data ? (
            <a className="btn ghost sm" href={links.data.google} target="_blank" rel="noopener noreferrer">
              <Icon name="external" size={14} /> {t('calendar.links.google')}
            </a>
          ) : null}
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setSaving(null)
              download(`/appointments/${a.id}/ics`, `${a.refCode}.ics`).catch(setSaving)
            }}
          >
            <Icon name="download" size={14} /> {t('calendar.links.ics')}
          </button>
        </div>
        {saving ? <Alert tone="error">{errorText(saving)}</Alert> : null}
      </div>
    </Modal>
  )
}
