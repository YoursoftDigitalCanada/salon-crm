import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { localToInstant, minutesOf } from '@salon/domain'
import { Alert, useErrorText } from '../../auth/kit'
import { Modal } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { useNav } from '../clients/data'
import { calendarKeys, type ClassSession, type Staff, useServices } from './data'

/**
 * Schedule a class: a group service (one whose capacity is above 1), the stylist who runs it, a date and time, and how
 * many places. Outside the stylist's hours it asks before going ahead; over their bookings it is refused.
 */
export function NewClass({ date, tz, staff, onClose, onCreated }: { date: string; tz: string; staff: Staff[]; onClose: () => void; onCreated: (c: ClassSession) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const services = useServices()
  const groups = (services.data ?? []).filter((s) => s.isActive && s.capacity > 1)
  const team = staff.filter((s) => s.isActive && s.isBookable)
  const [serviceId, setServiceId] = useState('')
  const [staffId, setStaffId] = useState('')
  const [day, setDay] = useState(date)
  const [time, setTime] = useState('10:00')
  const [places, setPlaces] = useState('')
  const [ask, setAsk] = useState<string | null>(null)
  const service = groups.find((s) => s.id === serviceId)

  const create = useMutation({
    mutationFn: (force: boolean) => {
      const at = localToInstant(day, minutesOf(time), tz)
      if (at === null) throw new ApiError(400, 'VALIDATION_ERROR', t('calendar.classes.noSuchTime'))
      return api<ClassSession>('/classes', {
        body: { serviceId, staffId, startsAt: new Date(at).toISOString(), ...(places ? { capacity: Number(places) } : {}), force },
      })
    },
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: calendarKeys.all })
      toast({ title: t('calendar.classes.created'), body: `${c.serviceName} · ${c.staffName}`, icon: 'users', tone: 'success' })
      onCreated(c)
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'OUTSIDE_HOURS') {
        const reason = String(err.details.reason ?? 'hours')
        const name = team.find((s) => s.id === err.details.staffId)?.name ?? ''
        setAsk(t(`calendar.move.why.${reason === 'closed' || reason === 'time_off' ? reason : 'hours'}`, { name }))
      }
    },
  })
  const failed = create.error && !(create.error instanceof ApiError && create.error.code === 'OUTSIDE_HOURS') ? errorText(create.error) : null

  return (
    <Modal
      open
      onClose={onClose}
      title={t('calendar.classes.newTitle')}
      sub={t('calendar.classes.newSub')}
      icon="users"
      width={560}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={!serviceId || !staffId || !day || !time || create.isPending} onClick={() => create.mutate(false)}>
            {t('calendar.classes.create')}
          </button>
        </>
      }
    >
      <div className="cal-new">
        {!services.isLoading && !groups.length ? <Alert tone="info">{t('calendar.classes.noGroupServices')}</Alert> : null}
        <section className="cal-new-row">
          <div className="field">
            <label className="field-label" htmlFor="class-service">
              {t('calendar.classes.service')}
            </label>
            <select id="class-service" className="input" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
              <option value="">{t('calendar.classes.pickService')}</option>
              {groups.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {t('calendar.classes.upTo', { count: s.capacity })}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="class-staff">
              {t('calendar.new.stylist')}
            </label>
            <select id="class-staff" className="input" value={staffId} onChange={(e) => setStaffId(e.target.value)}>
              <option value="">{t('calendar.classes.pickStylist')}</option>
              {team.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        </section>
        <section className="cal-new-row">
          <div className="field">
            <label className="field-label" htmlFor="class-date">
              {t('calendar.new.date')}
            </label>
            <input id="class-date" type="date" className="input" value={day} onChange={(e) => setDay(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="class-time">
              {t('calendar.classes.time')}
            </label>
            <input id="class-time" type="time" step={300} className="input" value={time} onChange={(e) => setTime(e.target.value)} />
          </div>
        </section>
        <div className="field">
          <label className="field-label" htmlFor="class-capacity">
            {t('calendar.classes.capacity')}
          </label>
          <input
            id="class-capacity"
            type="number"
            className="input"
            min={2}
            max={service?.capacity ?? 500}
            placeholder={service ? String(service.capacity) : ''}
            value={places}
            onChange={(e) => setPlaces(e.target.value)}
          />
        </div>
        {ask ? (
          <Alert tone="info">
            {ask}{' '}
            <button type="button" className="btn sm outline" onClick={() => (setAsk(null), create.mutate(true))}>
              {t('calendar.classes.anyway')}
            </button>
          </Alert>
        ) : null}
        {failed ? <Alert tone="error">{failed}</Alert> : null}
      </div>
    </Modal>
  )
}
