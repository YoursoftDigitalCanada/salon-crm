import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon, Modal, SearchInput } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { type Client, type Page, useNav } from '../clients/data'
import { type Appointment, calendarKeys, type SlotsData, type Staff, useServices } from './data'

export interface Draft {
  date: string
  time?: string
  staffId?: string
}

const REASON_KEY = { closed: 'closed', past: 'past', too_far: 'tooFar', no_staff: 'noStaff' } as const

/**
 * New appointment: a client (or none, for a walk-in), the services in the order they're done, a stylist or anyone,
 * a date, then one of the free times the API offers. If someone else takes that time first, the slots reload and
 * the receptionist picks again (acceptance #4).
 */
export function NewAppointment({ draft, branchId, staff, onClose, onBooked }: { draft: Draft; branchId?: string; staff: Staff[]; onClose: () => void; onBooked: (a: Appointment) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const services = useServices()
  const [search, setSearch] = useState('')
  const [client, setClient] = useState<Client | null>(null)
  const [serviceIds, setServiceIds] = useState<string[]>([])
  const [staffId, setStaffId] = useState(draft.staffId ?? 'any')
  const [date, setDate] = useState(draft.date)
  const [pick, setPick] = useState<string | null>(null)
  const [notes, setNotes] = useState('')
  const [taken, setTaken] = useState(false)
  // One key per booking attempt: a double click or a retry after a dropped connection books once.
  const [key, setKey] = useState(() => crypto.randomUUID())

  const clients = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: search.trim().length > 1 && !client,
    placeholderData: keepPreviousData,
  })

  const slotQuery = new URLSearchParams({ serviceIds: serviceIds.join(','), staffId, date, ...(branchId ? { branchId } : {}) }).toString()
  const slots = useQuery({
    queryKey: calendarKeys.slots(slotQuery),
    queryFn: () => api<SlotsData>(`/availability?${slotQuery}`),
    enabled: serviceIds.length > 0 && Boolean(date),
  })
  const preferred = draft.time && slots.data?.slots.find((s) => s.time === draft.time)?.startsAt
  const chosen = pick ?? (preferred || null)

  const book = useMutation({
    mutationFn: () =>
      api<Appointment>('/appointments', {
        body: { serviceIds, staffId, startsAt: chosen, clientId: client?.id ?? null, notes: notes || null, ...(branchId ? { branchId } : {}) },
        headers: { 'Idempotency-Key': key },
      }),
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: calendarKeys.all })
      toast({ title: t('calendar.booked'), body: `${a.client?.name ?? t('calendar.noClient')} · ${a.refCode}`, icon: 'calendar' })
      onBooked(a)
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'SLOT_TAKEN') {
        setTaken(true)
        setPick(null)
        setKey(crypto.randomUUID())
        void slots.refetch()
      }
    },
  })

  const active = (services.data ?? []).filter((s) => s.isActive)
  const name = (id: string) => active.find((s) => s.id === id)?.name ?? ''
  const bookable = staff.filter((s) => s.isBookable && s.isActive)
  const change = (fn: () => void) => {
    fn()
    setPick(null)
    setTaken(false)
  }
  const noSlots = slots.data && !slots.data.slots.length

  return (
    <Modal
      open
      onClose={onClose}
      title={t('calendar.new.title')}
      sub={t('calendar.new.sub')}
      icon="calendar"
      width={640}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={!chosen || book.isPending} onClick={() => book.mutate()}>
            {book.isPending ? t('calendar.new.booking') : t('calendar.new.book')}
          </button>
        </>
      }
    >
      <div className="cal-new">
        <section aria-labelledby="new-client">
          <h3 id="new-client">{t('calendar.new.client')}</h3>
          {client ? (
            <p className="cal-picked">
              <Icon name="user" size={16} /> <strong>{client.name}</strong> <span className="muted">{client.phone}</span>
              <button type="button" className="btn sm ghost" onClick={() => setClient(null)}>
                {t('calendar.new.changeClient')}
              </button>
            </p>
          ) : (
            <>
              <SearchInput value={search} onChange={setSearch} placeholder={t('calendar.new.findClient')} />
              {clients.data?.length ? (
                <ul className="cal-pick-list">
                  {clients.data.map((c) => (
                    <li key={c.id}>
                      <button type="button" onClick={() => setClient(c)}>
                        <strong>{c.name}</strong> <span className="muted">{c.phone ?? c.email ?? ''}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : search.trim().length > 1 && clients.isSuccess ? (
                <p className="muted">{t('calendar.new.noClients')}</p>
              ) : (
                <p className="muted">{t('calendar.new.walkIn')}</p>
              )}
            </>
          )}
        </section>

        <section aria-labelledby="new-services">
          <h3 id="new-services">{t('calendar.services')}</h3>
          {serviceIds.length ? (
            <ol className="cal-svc-list">
              {serviceIds.map((id, i) => (
                <li key={id}>
                  <span>{i + 1}.</span> <strong>{name(id)}</strong>
                  <button type="button" className="btn sm ghost" aria-label={t('calendar.new.removeService', { name: name(id) })} onClick={() => change(() => setServiceIds((l) => l.filter((x) => x !== id)))}>
                    <Icon name="close" size={14} />
                  </button>
                </li>
              ))}
            </ol>
          ) : null}
          <select
            className="input"
            aria-label={t('calendar.new.addService')}
            value=""
            onChange={(e) => {
              const id = e.target.value
              if (id) change(() => setServiceIds((l) => [...l, id]))
            }}
          >
            <option value="">{t('calendar.new.addService')}</option>
            {active
              .filter((s) => !serviceIds.includes(s.id))
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {t('calendar.minutes', { count: s.durationMin })}
                </option>
              ))}
          </select>
        </section>

        <section className="cal-new-row">
          <div className="field">
            <label className="field-label" htmlFor="new-staff">
              {t('calendar.new.stylist')}
            </label>
            <select id="new-staff" className="input" value={staffId} onChange={(e) => change(() => setStaffId(e.target.value))}>
              <option value="any">{t('calendar.new.anyStylist')}</option>
              {bookable.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="new-date">
              {t('calendar.new.date')}
            </label>
            <input
              id="new-date"
              type="date"
              className="input"
              value={date}
              onChange={(e) => {
                const d = e.target.value
                if (d) change(() => setDate(d))
              }}
            />
          </div>
        </section>

        <section aria-labelledby="new-times">
          <h3 id="new-times">{t('calendar.new.times')}</h3>
          {taken ? <Alert tone="error">{t('calendar.new.taken')}</Alert> : null}
          {!serviceIds.length ? (
            <p className="muted">{t('calendar.new.pickService')}</p>
          ) : slots.isLoading ? (
            <p className="muted">{t('calendar.new.loadingTimes')}</p>
          ) : slots.error ? (
            <Alert tone="error">{errorText(slots.error)}</Alert>
          ) : noSlots ? (
            <p className="muted">{t(`calendar.new.none.${slots.data?.reason ? REASON_KEY[slots.data.reason] : 'full'}`)}</p>
          ) : (
            <div className="cal-slots" role="radiogroup" aria-label={t('calendar.new.times')}>
              {slots.data?.slots.map((s) => (
                <button key={s.startsAt} type="button" role="radio" aria-checked={chosen === s.startsAt} className={`cal-slot${chosen === s.startsAt ? ' on' : ''}`} onClick={() => setPick(s.startsAt)}>
                  {s.time}
                </button>
              ))}
            </div>
          )}
        </section>

        <div className="field">
          <label className="field-label" htmlFor="new-notes">
            {t('calendar.new.notes')}
          </label>
          <textarea id="new-notes" className="input" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {book.error && !(book.error instanceof ApiError && book.error.code === 'SLOT_TAKEN') ? <Alert tone="error">{errorText(book.error)}</Alert> : null}
      </div>
    </Modal>
  )
}
