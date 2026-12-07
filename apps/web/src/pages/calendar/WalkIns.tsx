import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Icon, Modal, SearchInput } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { useNow } from '../../lib/hooks'
import { type Client, type Page, useNav } from '../clients/data'
import { calendarKeys, clockAt, type Service, type Staff, useServices, useWalkIns, type WalkIn } from './data'

/**
 * The walk-in queue (PLAN.md §C): people who came in without a booking, in the order they arrived today. "Serve"
 * starts their appointment now with the stylist chosen (or whoever is free), "Done" finishes it.
 */
export function WalkIns({ branchId, tz, staff, onClose }: { branchId?: string; tz: string; staff: Staff[]; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const now = useNow(30_000) as number
  const [all, setAll] = useState(false)
  const [adding, setAdding] = useState(false)
  const [serving, setServing] = useState<string | null>(null)
  const list = useWalkIns(branchId, all)
  const services = (useServices().data ?? []).filter((s) => s.isActive && s.capacity <= 1)
  const team = staff.filter((s) => s.isActive && s.isBookable)
  const rows = list.data ?? []
  const waiting = rows.filter((w) => w.status === 'waiting')
  const inChair = rows.filter((w) => w.status === 'serving')
  const gone = rows.filter((w) => w.status === 'done' || w.status === 'left')

  const refresh = () => void qc.invalidateQueries({ queryKey: calendarKeys.all })
  const fail = (err: Error) => {
    refresh()
    toast({ title: t('calendar.walkIns.failed'), body: errorText(err), icon: 'alert', tone: 'danger' })
  }
  const serve = useMutation({
    mutationFn: (v: { w: WalkIn; serviceId: string; staffId: string }) =>
      api<{ walkIn: WalkIn }>(`/walk-ins/${v.w.id}/serve`, { method: 'POST', body: { serviceId: v.serviceId, ...(v.staffId ? { staffId: v.staffId } : {}) } }),
    onSuccess: (r) => {
      refresh()
      setServing(null)
      toast({ title: t('calendar.walkIns.started'), body: [r.walkIn.name, r.walkIn.serviceName, r.walkIn.staffName].filter(Boolean).join(' · '), icon: 'check', tone: 'success' })
    },
    onError: fail,
  })
  const act = useMutation({
    mutationFn: (v: { w: WalkIn; what: 'done' | 'leave' | 'up' | 'down' }) =>
      v.what === 'up' || v.what === 'down'
        ? api<WalkIn>(`/walk-ins/${v.w.id}`, { method: 'PATCH', body: { position: (v.w.place ?? 1) + (v.what === 'up' ? -1 : 1) } })
        : api<WalkIn>(`/walk-ins/${v.w.id}/${v.what}`, { method: 'POST' }),
    onSuccess: (w, v) => {
      refresh()
      if (v.what === 'done') toast({ title: t('calendar.walkIns.finished'), body: w.name, icon: 'check', tone: 'success' })
      if (v.what === 'leave') toast({ title: t('calendar.walkIns.leftToast'), body: w.name, icon: 'close' })
    },
    onError: fail,
  })
  const busy = serve.isPending || act.isPending
  const waited = (w: WalkIn) => Math.max(0, Math.round((now - Date.parse(w.joinedAt)) / 60_000))
  const what = (w: WalkIn) => [w.serviceName ?? t('calendar.walkIns.noService'), w.staffName ?? t('calendar.new.anyStylist')].join(' · ')

  return (
    <Modal
      open
      onClose={onClose}
      title={t('calendar.walkIns.title')}
      sub={t('calendar.walkIns.sub')}
      icon="users"
      width={660}
      footer={
        adding ? null : (
          <button type="button" className="btn accent" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} stroke={2.4} /> {t('calendar.walkIns.add')}
          </button>
        )
      }
    >
      <div className="cal-detail">
        {adding ? <AddWalkIn branchId={branchId} services={services} team={team} onDone={() => setAdding(false)} /> : null}

        <section aria-labelledby="walk-waiting">
          <h3 id="walk-waiting" className="field-label">
            {t('calendar.walkIns.waitingHead', { count: waiting.length })}
          </h3>
          {waiting.length ? (
            <ol className="cal-waits" aria-label={t('calendar.walkIns.waitingList')}>
              {waiting.map((w, i) => (
                <li key={w.id} className="cal-wait" aria-label={w.name}>
                  <span className="cal-wait-n">{w.place}</span>
                  <span className="grow">
                    <strong>{w.name}</strong>
                    <small className="muted">
                      {what(w)} · {t('calendar.walkIns.waited', { count: waited(w) })}
                    </small>
                    {w.phone ? <small className="muted">{w.phone}</small> : null}
                    {w.notes ? <small className="muted">“{w.notes}”</small> : null}
                    {serving === w.id ? <ServeForm w={w} services={services} team={team} busy={busy} onStart={(serviceId, staffId) => serve.mutate({ w, serviceId, staffId })} /> : null}
                  </span>
                  <span className="cal-actions">
                    {serving === w.id ? null : (
                      <button type="button" className="btn sm accent" disabled={busy} onClick={() => setServing(w.id)}>
                        {t('calendar.walkIns.serve')}
                      </button>
                    )}
                    <button type="button" className="btn sm ghost" aria-label={t('calendar.walkIns.up', { name: w.name })} disabled={busy || i === 0} onClick={() => act.mutate({ w, what: 'up' })}>
                      <Icon name="chevUp" size={14} />
                    </button>
                    <button type="button" className="btn sm ghost" aria-label={t('calendar.walkIns.down', { name: w.name })} disabled={busy || i === waiting.length - 1} onClick={() => act.mutate({ w, what: 'down' })}>
                      <Icon name="chevDown" size={14} />
                    </button>
                    <button type="button" className="btn sm ghost" aria-label={t('calendar.walkIns.left', { name: w.name })} disabled={busy} onClick={() => act.mutate({ w, what: 'leave' })}>
                      <Icon name="close" size={14} />
                    </button>
                  </span>
                </li>
              ))}
            </ol>
          ) : list.isSuccess ? (
            <p className="muted">{t('calendar.walkIns.empty')}</p>
          ) : null}
        </section>

        {inChair.length ? (
          <section aria-labelledby="walk-serving">
            <h3 id="walk-serving" className="field-label">
              {t('calendar.walkIns.servingHead', { count: inChair.length })}
            </h3>
            <ul className="cal-waits" aria-label={t('calendar.walkIns.servingList')}>
              {inChair.map((w) => (
                <li key={w.id} className="cal-wait offered" aria-label={w.name}>
                  <span className="grow">
                    <strong>{w.name}</strong>
                    <small className="muted">
                      {what(w)}
                      {w.appointment?.endsAt ? ` · ${t('calendar.walkIns.until', { time: clockAt(w.appointment.endsAt, tz) })}` : ''}
                    </small>
                  </span>
                  <button type="button" className="btn sm outline" disabled={busy} onClick={() => act.mutate({ w, what: 'done' })}>
                    <Icon name="check" size={14} /> {t('calendar.walkIns.done')}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <label className="cal-check">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t('calendar.walkIns.showGone')}
        </label>
        {all && gone.length ? (
          <ul className="cal-waits" aria-label={t('calendar.walkIns.goneList')}>
            {gone.map((w) => (
              <li key={w.id} className="cal-wait" aria-label={w.name}>
                <span className="grow">
                  <strong>{w.name}</strong>
                  <small className="muted">{what(w)}</small>
                </span>
                <span className="muted">{t(`calendar.walkIns.status.${w.status}`)}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Modal>
  )
}

function ServeForm({ w, services, team, busy, onStart }: { w: WalkIn; services: Service[]; team: Staff[]; busy: boolean; onStart: (serviceId: string, staffId: string) => void }) {
  const { t } = useTranslation()
  const [serviceId, setServiceId] = useState(w.serviceId ?? '')
  const [staffId, setStaffId] = useState(w.staffId ?? '')
  return (
    <span className="cal-serve" role="group" aria-label={t('calendar.walkIns.serveWho', { name: w.name })}>
      <select className="input" aria-label={t('calendar.walkIns.service')} value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
        <option value="">{t('calendar.waitlist.pickService')}</option>
        {services.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name} · {t('calendar.minutes', { count: s.durationMin })}
          </option>
        ))}
      </select>
      <select className="input" aria-label={t('calendar.new.stylist')} value={staffId} onChange={(e) => setStaffId(e.target.value)}>
        <option value="">{t('calendar.walkIns.anyoneFree')}</option>
        {team.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      <button type="button" className="btn sm accent" disabled={!serviceId || busy} onClick={() => onStart(serviceId, staffId)}>
        {t('calendar.walkIns.start')}
      </button>
    </span>
  )
}

function AddWalkIn({ branchId, services, team, onDone }: { branchId?: string; services: Service[]; team: Staff[]; onDone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const { toast } = useNav()
  const [search, setSearch] = useState('')
  const [client, setClient] = useState<Client | null>(null)
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [serviceId, setServiceId] = useState('')
  const [staffId, setStaffId] = useState('')
  const [notes, setNotes] = useState('')
  const clients = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: !client && search.trim().length > 1,
    placeholderData: keepPreviousData,
  })
  const add = useMutation({
    mutationFn: () =>
      api<WalkIn>('/walk-ins', {
        body: {
          ...(branchId ? { branchId } : {}),
          ...(client ? { clientId: client.id } : { name, phone }),
          ...(serviceId ? { serviceId } : {}),
          ...(staffId ? { staffId } : {}),
          notes,
        },
      }),
    onSuccess: (w) => {
      void qc.invalidateQueries({ queryKey: calendarKeys.all })
      toast({ title: t('calendar.walkIns.added', { place: w.place }), body: w.name, icon: 'userPlus', tone: 'success' })
      onDone()
    },
  })
  const fields = add.error instanceof ApiError ? add.error.fields : {}

  return (
    <form
      className="cal-wait-form"
      aria-label={t('calendar.walkIns.add')}
      onSubmit={(e) => {
        e.preventDefault()
        add.mutate()
      }}
    >
      <div className="field">
        <span className="field-label">{t('calendar.walkIns.who')}</span>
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
            ) : null}
          </>
        )}
      </div>
      {client ? null : (
        <section className="cal-new-row">
          <div className="field">
            <label className="field-label" htmlFor="walk-name">
              {t('calendar.walkIns.name')}
            </label>
            <input id="walk-name" className="input" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={Boolean(fields.name)} />
            {fields.name ? <small className="field-error">{fields.name[0]}</small> : null}
          </div>
          <div className="field">
            <label className="field-label" htmlFor="walk-phone">
              {t('calendar.walkIns.phone')}
            </label>
            <input id="walk-phone" className="input" type="tel" maxLength={30} value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
        </section>
      )}
      <section className="cal-new-row">
        <div className="field">
          <label className="field-label" htmlFor="walk-service">
            {t('calendar.walkIns.service')}
          </label>
          <select id="walk-service" className="input" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
            <option value="">{t('calendar.walkIns.notYet')}</option>
            {services.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {t('calendar.minutes', { count: s.durationMin })}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="walk-staff">
            {t('calendar.new.stylist')}
          </label>
          <select id="walk-staff" className="input" value={staffId} onChange={(e) => setStaffId(e.target.value)}>
            <option value="">{t('calendar.new.anyStylist')}</option>
            {team.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      </section>
      <div className="field">
        <label className="field-label" htmlFor="walk-notes">
          {t('calendar.waitlist.notes')}
        </label>
        <input id="walk-notes" className="input" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      {add.error && !fields.name ? <Alert tone="error">{errorText(add.error)}</Alert> : null}
      <div className="cal-actions">
        <button type="button" className="btn ghost" onClick={onDone}>
          {t('settings.cancel')}
        </button>
        <button type="submit" className="btn accent" disabled={(!client && !name.trim()) || add.isPending}>
          {t('calendar.walkIns.addButton')}
        </button>
      </div>
    </form>
  )
}
