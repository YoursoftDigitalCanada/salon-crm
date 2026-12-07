import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon, Modal, SearchInput } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { type Client, type Page, useNav } from '../clients/data'
import { type Appointment, calendarKeys, clockAt, dateOf, type Staff, useServices, useWaitlist, type WaitlistEntry, WAITLIST_TIMES } from './data'

/** "Tue 15 Dec" in the UI language. */
const shortDay = (date: string, lang: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString(lang, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })


/**
 * The waitlist (PLAN.md §C): clients who want a time that isn't free. When one frees up the oldest client it suits is
 * offered it automatically and it's held for them for 2 hours; the front desk tells the client (messages come with
 * WhatsApp) and books it or passes it on here.
 */
export function Waitlist({ tz, today, staff, onClose, onBooked }: { tz: string; today: string; staff: Staff[]; onClose: () => void; onBooked: (a: Appointment) => void }) {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const list = useWaitlist(true)
  const [adding, setAdding] = useState(false)
  const entries = list.data ?? []
  const offered = entries.filter((e) => e.status === 'offered')
  const waiting = entries.filter((e) => e.status === 'waiting')

  const refresh = () => void qc.invalidateQueries({ queryKey: calendarKeys.all })
  const book = useMutation({
    mutationFn: (e: WaitlistEntry) => api<{ entry: WaitlistEntry; appointment: Appointment | null }>(`/waitlist/${e.id}/book`, { method: 'POST' }),
    onSuccess: (r) => {
      refresh()
      toast({ title: t('calendar.waitlist.booked'), body: `${r.entry.clientName} · ${r.entry.serviceName}`, icon: 'check', tone: 'success' })
      if (r.appointment) onBooked(r.appointment)
    },
    onError: (err) => {
      refresh()
      const taken = err instanceof ApiError && (err.code === 'SLOT_TAKEN' || err.code === 'OFFER_EXPIRED')
      toast({ title: taken ? t('calendar.waitlist.gone') : t('calendar.waitlist.failed'), body: taken ? undefined : errorText(err), icon: 'alert', tone: 'danger' })
    },
  })
  const decline = useMutation({
    mutationFn: (e: WaitlistEntry) => api<WaitlistEntry>(`/waitlist/${e.id}/decline`, { method: 'POST' }),
    onSuccess: (e) => {
      refresh()
      toast({ title: t('calendar.waitlist.declined'), body: e.clientName, icon: 'clock' })
    },
    onError: refresh,
  })
  const remove = useMutation({
    mutationFn: (e: WaitlistEntry) => api(`/waitlist/${e.id}`, { method: 'DELETE' }).then(() => e),
    onSuccess: (e) => {
      refresh()
      toast({ title: t('calendar.waitlist.removed'), body: e.clientName, icon: 'trash' })
    },
  })
  const busy = book.isPending || decline.isPending || remove.isPending
  const error = decline.error ?? remove.error

  const wish = (e: WaitlistEntry) =>
    [
      e.serviceName,
      e.staffName ?? t('calendar.new.anyStylist'),
      e.dateFrom === e.dateTo ? shortDay(e.dateFrom, lang) : `${shortDay(e.dateFrom, lang)} – ${shortDay(e.dateTo, lang)}`,
      t(`calendar.waitlist.times.${e.timePref}`),
    ].join(' · ')

  const row = (e: WaitlistEntry, n: number) => (
    <li key={e.id} className={`cal-wait${e.offer ? ' offered' : ''}`} aria-label={e.clientName}>
      <span className="cal-wait-n">{n}</span>
      <span className="grow">
        <strong>{e.clientName}</strong>
        <small className="muted">{wish(e)}</small>
        {e.notes ? <small className="muted">“{e.notes}”</small> : null}
        {e.offer ? (
          <span className="cal-offer">
            <Icon name="clock" size={14} />{' '}
            {t('calendar.waitlist.offer', {
              day: shortDay(dateOf(e.offer.startsAt, tz), lang),
              time: clockAt(e.offer.startsAt, tz),
              name: e.offer.staffName ?? '',
              time2: clockAt(e.offer.expiresAt, tz),
            })}
          </span>
        ) : null}
      </span>
      {e.offer ? (
        <span className="cal-actions">
          <button type="button" className="btn sm accent" disabled={busy} onClick={() => book.mutate(e)}>
            {t('calendar.waitlist.book')}
          </button>
          <button type="button" className="btn sm outline" disabled={busy} onClick={() => decline.mutate(e)}>
            {t('calendar.waitlist.decline')}
          </button>
        </span>
      ) : null}
      <button type="button" className="btn sm ghost" aria-label={t('calendar.waitlist.remove', { name: e.clientName })} disabled={busy} onClick={() => remove.mutate(e)}>
        <Icon name="close" size={14} />
      </button>
    </li>
  )

  return (
    <Modal
      open
      onClose={onClose}
      title={t('calendar.waitlist.title')}
      sub={t('calendar.waitlist.sub')}
      icon="clock"
      width={640}
      footer={
        adding ? null : (
          <button type="button" className="btn accent" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} stroke={2.4} /> {t('calendar.waitlist.add')}
          </button>
        )
      }
    >
      <div className="cal-detail">
        {error ? <Alert tone="error">{errorText(error)}</Alert> : null}
        {adding ? <AddToWaitlist today={today} staff={staff} onDone={() => setAdding(false)} /> : null}
        {offered.length ? (
          <section aria-labelledby="wait-offered">
            <h3 id="wait-offered" className="field-label">
              {t('calendar.waitlist.offeredHead', { count: offered.length })}
            </h3>
            <ul className="cal-waits" aria-label={t('calendar.waitlist.offeredList')}>
              {offered.map((e) => row(e, entries.indexOf(e) + 1))}
            </ul>
          </section>
        ) : null}
        <section aria-labelledby="wait-waiting">
          <h3 id="wait-waiting" className="field-label">
            {t('calendar.waitlist.waitingHead', { count: waiting.length })}
          </h3>
          {waiting.length ? (
            <ul className="cal-waits" aria-label={t('calendar.waitlist.waitingList')}>
              {waiting.map((e) => row(e, entries.indexOf(e) + 1))}
            </ul>
          ) : list.isSuccess ? (
            <p className="muted">{t('calendar.waitlist.empty')}</p>
          ) : null}
        </section>
      </div>
    </Modal>
  )
}

function AddToWaitlist({ today, staff, onDone }: { today: string; staff: Staff[]; onDone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const services = useServices()
  const offered = (services.data ?? []).filter((s) => s.isActive && s.capacity <= 1)
  const [search, setSearch] = useState('')
  const [client, setClient] = useState<Client | null>(null)
  const [serviceId, setServiceId] = useState('')
  const [staffId, setStaffId] = useState('')
  const [dateFrom, setFrom] = useState(today)
  const [dateTo, setTo] = useState(today)
  const [timePref, setTimePref] = useState<(typeof WAITLIST_TIMES)[number]>('any')
  const [notes, setNotes] = useState('')

  const clients = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: !client && search.trim().length > 1,
    placeholderData: keepPreviousData,
  })
  const add = useMutation({
    mutationFn: () => api<WaitlistEntry>('/waitlist', { body: { clientId: client!.id, serviceId, staffId: staffId || null, dateFrom, dateTo, timePref, notes } }),
    onSuccess: (e) => {
      void qc.invalidateQueries({ queryKey: calendarKeys.waitlist })
      toast({ title: t('calendar.waitlist.added'), body: `${e.clientName} · ${e.serviceName}`, icon: 'userPlus', tone: 'success' })
      onDone()
    },
  })
  const fields = add.error instanceof ApiError ? add.error.fields : {}

  return (
    <form
      className="cal-wait-form"
      aria-label={t('calendar.waitlist.add')}
      onSubmit={(e) => {
        e.preventDefault()
        add.mutate()
      }}
    >
      <div className="field">
        <span className="field-label">{t('calendar.new.client')}</span>
        {client ? (
          <p className="cal-picked">
            <strong>{client.name}</strong> <span className="muted">{client.phone ?? client.email ?? ''}</span>{' '}
            <button type="button" className="btn sm ghost" onClick={() => setClient(null)}>
              {t('calendar.new.changeClient')}
            </button>
          </p>
        ) : (
          <>
            <SearchInput value={search} onChange={setSearch} placeholder={t('calendar.new.findClient')} />
            {clients.data?.length ? (
              <ul className="cal-pick-list">
                {clients.data.map((x) => (
                  <li key={x.id}>
                    <button type="button" onClick={() => (setClient(x), setSearch(''))}>
                      <strong>{x.name}</strong> <span className="muted">{x.phone ?? x.email ?? ''}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : search.trim().length > 1 && clients.isSuccess ? (
              <p className="muted">{t('calendar.waitlist.noClients')}</p>
            ) : null}
          </>
        )}
      </div>
      <section className="cal-new-row">
        <div className="field">
          <label className="field-label" htmlFor="wait-service">
            {t('calendar.waitlist.service')}
          </label>
          <select id="wait-service" className="input" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
            <option value="">{t('calendar.waitlist.pickService')}</option>
            {offered.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {t('calendar.minutes', { count: s.durationMin })}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="wait-staff">
            {t('calendar.new.stylist')}
          </label>
          <select id="wait-staff" className="input" value={staffId} onChange={(e) => setStaffId(e.target.value)}>
            <option value="">{t('calendar.new.anyStylist')}</option>
            {staff
              .filter((s) => s.isActive && s.isBookable)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
          </select>
        </div>
      </section>
      <section className="cal-new-row">
        <div className="field">
          <label className="field-label" htmlFor="wait-from">
            {t('calendar.waitlist.from')}
          </label>
          <input id="wait-from" type="date" className="input" value={dateFrom} onChange={(e) => (setFrom(e.target.value), dateTo < e.target.value && setTo(e.target.value))} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="wait-to">
            {t('calendar.waitlist.to')}
          </label>
          <input id="wait-to" type="date" className="input" min={dateFrom} value={dateTo} onChange={(e) => setTo(e.target.value)} aria-invalid={Boolean(fields.dateTo)} />
          {fields.dateTo ? <small className="field-error">{fields.dateTo[0]}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="wait-time">
            {t('calendar.waitlist.timeOfDay')}
          </label>
          <select id="wait-time" className="input" value={timePref} onChange={(e) => setTimePref(e.target.value as typeof timePref)}>
            {WAITLIST_TIMES.map((x) => (
              <option key={x} value={x}>
                {t(`calendar.waitlist.times.${x}`)}
              </option>
            ))}
          </select>
        </div>
      </section>
      <div className="field">
        <label className="field-label" htmlFor="wait-notes">
          {t('calendar.waitlist.notes')}
        </label>
        <input id="wait-notes" className="input" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      {add.error && !fields.dateTo ? <Alert tone="error">{errorText(add.error)}</Alert> : null}
      <div className="cal-actions">
        <button type="button" className="btn ghost" onClick={onDone}>
          {t('settings.cancel')}
        </button>
        <button type="submit" className="btn accent" disabled={!client || !serviceId || !dateFrom || !dateTo || add.isPending}>
          {t('calendar.waitlist.addButton')}
        </button>
      </div>
    </form>
  )
}
