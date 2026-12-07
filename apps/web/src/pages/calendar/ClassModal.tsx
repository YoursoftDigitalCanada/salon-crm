import { type CSSProperties, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon, Modal, SearchInput } from '../../components/typed'
import { api } from '../../lib/api'
import { type Client, type Page, useNav } from '../clients/data'
import { calendarKeys, type ClassSession, clockAt, dateOf, STATUS_COLOR } from './data'

/**
 * One class: who's in it and how many places are left. Add a client (they get an appointment of their own), take one
 * out, change the number of places, or cancel the class (every client's appointment is cancelled with it).
 */
export function ClassModal({ cls, tz, canManage, onClose }: { cls: ClassSession; tz: string; canManage: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const live = useQuery({ queryKey: calendarKeys.classOne(cls.id), queryFn: () => api<ClassSession>(`/classes/${cls.id}`), initialData: cls })
  const c = live.data
  const [search, setSearch] = useState('')
  const [places, setPlaces] = useState(String(cls.capacity))
  const [cancelling, setCancelling] = useState(false)

  const clients = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: canManage && search.trim().length > 1,
    placeholderData: keepPreviousData,
  })

  const done = (next: ClassSession) => {
    qc.setQueryData(calendarKeys.classOne(c.id), next)
    void qc.invalidateQueries({ queryKey: calendarKeys.all })
  }
  const join = useMutation({
    mutationFn: (clientId: string) => api<ClassSession>(`/classes/${c.id}/attendees`, { body: { clientId } }),
    onSuccess: (next, _id) => {
      done(next)
      setSearch('')
      toast({ title: t('calendar.classes.joined'), body: `${next.serviceName} · ${next.booked}/${next.capacity}`, icon: 'userPlus', tone: 'success' })
    },
    onError: () => void live.refetch(),
  })
  const leave = useMutation({
    mutationFn: (attendeeId: string) => api<ClassSession>(`/classes/${c.id}/attendees/${attendeeId}`, { method: 'DELETE' }),
    onSuccess: done,
  })
  const resize = useMutation({
    mutationFn: () => api<ClassSession>(`/classes/${c.id}`, { method: 'PATCH', body: { capacity: Number(places) } }),
    onSuccess: (next) => {
      done(next)
      toast({ title: t('calendar.classes.saved'), icon: 'check', tone: 'success' })
    },
  })
  const cancel = useMutation({
    mutationFn: () => api(`/classes/${c.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: calendarKeys.all })
      toast({ title: t('calendar.classes.cancelled'), body: c.serviceName, icon: 'trash' })
      onClose()
    },
  })

  const day = new Date(`${dateOf(c.startsAt, tz)}T12:00:00Z`).toLocaleDateString(i18n.language, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
  const people = c.attendees ?? []
  const inClass = new Set(people.filter((p) => p.status !== 'cancelled' && p.status !== 'no_show').map((p) => p.clientId))
  const error = join.error ?? leave.error ?? resize.error ?? cancel.error

  return (
    <Modal open onClose={onClose} title={c.serviceName} sub={`${day}, ${clockAt(c.startsAt, tz)}–${clockAt(c.endsAt, tz)} · ${c.staffName}`} icon="users" width={560}>
      <div className="cal-detail">
        <p className="cal-status-line">
          <span className={`cal-places${c.spotsLeft ? '' : ' full'}`}>{t('calendar.classes.places', { booked: c.booked, capacity: c.capacity })}</span>
          <span className="muted">{c.spotsLeft ? t('calendar.classes.left', { count: c.spotsLeft }) : t('calendar.classes.full')}</span>
        </p>
        {error ? <Alert tone="error">{errorText(error)}</Alert> : null}

        {people.length ? (
          <ul className="cal-items" aria-label={t('calendar.classes.people')}>
            {people.map((p) => (
              <li key={p.id}>
                <span className="grow">
                  <strong>{p.name}</strong>
                  <small className="muted">{p.phone ?? ''}</small>
                </span>
                <span className="cal-status" style={{ '--tc': STATUS_COLOR[p.status] } as CSSProperties}>
                  <i /> {t(`calendar.status.${p.status}`)}
                </span>
                {canManage && (p.status === 'pending' || p.status === 'confirmed' || p.status === 'checked_in') ? (
                  <button type="button" className="btn sm ghost" aria-label={t('calendar.classes.remove', { name: p.name })} disabled={leave.isPending} onClick={() => leave.mutate(p.id)}>
                    <Icon name="close" size={14} />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{t('calendar.classes.nobody')}</p>
        )}

        {canManage ? (
          <>
            {c.spotsLeft ? (
              <section aria-labelledby="class-add">
                <h3 id="class-add" className="field-label">
                  {t('calendar.classes.add')}
                </h3>
                <SearchInput value={search} onChange={setSearch} placeholder={t('calendar.new.findClient')} />
                {clients.data?.length ? (
                  <ul className="cal-pick-list">
                    {clients.data.map((x) => (
                      <li key={x.id}>
                        <button type="button" disabled={inClass.has(x.id) || join.isPending} onClick={() => join.mutate(x.id)}>
                          <strong>{x.name}</strong> <span className="muted">{inClass.has(x.id) ? t('calendar.classes.already') : (x.phone ?? x.email ?? '')}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : search.trim().length > 1 && clients.isSuccess ? (
                  <p className="muted">{t('calendar.new.noClients')}</p>
                ) : null}
              </section>
            ) : null}

            <form
              className="cal-places-form"
              onSubmit={(e) => {
                e.preventDefault()
                resize.mutate()
              }}
            >
              <label className="field-label" htmlFor="class-places">
                {t('calendar.classes.capacity')}
              </label>
              <input id="class-places" type="number" className="input" min={2} max={500} value={places} onChange={(e) => setPlaces(e.target.value)} />
              <button type="submit" className="btn outline" disabled={resize.isPending || Number(places) === c.capacity}>
                {t('settings.saveChanges')}
              </button>
            </form>

            {cancelling ? (
              <div className="cal-cancel" role="group" aria-label={t('calendar.classes.cancelTitle')}>
                <p>{t('calendar.classes.cancelBody', { count: c.booked })}</p>
                <div className="cal-actions">
                  <button type="button" className="btn ghost" onClick={() => setCancelling(false)}>
                    {t('calendar.keep')}
                  </button>
                  <button type="button" className="btn danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
                    {t('calendar.classes.cancel')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="cal-actions">
                <button type="button" className="btn outline" onClick={() => setCancelling(true)}>
                  <Icon name="close" size={15} /> {t('calendar.classes.cancel')}
                </button>
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  )
}
