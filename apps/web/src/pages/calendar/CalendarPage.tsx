import { type CSSProperties, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { useErrorText } from '../../auth/kit'
import { Card, Empty, Icon, Modal, PageHead, Segmented, Select } from '../../components/typed'
import { api, ApiError } from '../../lib/api'
import { useNow } from '../../lib/hooks'
import { useNav } from '../clients/data'
import { AppointmentModal } from './AppointmentModal'
import { ClassModal } from './ClassModal'
import {
  addDays,
  type Appointment,
  calendarKeys,
  clockAt,
  COLOR_BY,
  type ClassSession,
  type ColorBy,
  dateOf,
  dayStart,
  stepDate,
  STATUS_COLOR,
  today as todayIn,
  useBranches,
  useCalendar,
  useStaff,
  useWaitlist,
  useWalkIns,
  type View,
  viewDates,
  VIEWS,
  weekStart,
} from './data'
import { type Draft, NewAppointment } from './NewAppointment'
import { NewClass } from './NewClass'
import { WalkIns } from './WalkIns'
import { Waitlist } from './Waitlist'
import { type Column, type MoveRequest, TimeGrid } from './TimeGrid'
import '../../styles/pages/calendar.css'
import './calendar.css'

const VIEW_ICON: Record<View, string> = { day: 'rows', staff: 'users', week: 'board', month: 'grid', list: 'list' }

/** A local date as words in the UI language ("Tuesday 8 December"). Noon UTC keeps the date whatever the browser's zone. */
const words = (date: string, lang: string, opts: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00Z`).toLocaleDateString(lang, { ...opts, timeZone: 'UTC' })

/**
 * Calendar (PLAN.md §6 "Appointments & calendar"): day, staff (a column per stylist), week, month and list views of the
 * salon's appointments, in the branch's time zone. Click an appointment for its details and status buttons; click an
 * empty time to book there. Live: other devices' changes arrive over the socket.
 */
export default function CalendarPage({ initial }: { initial?: string }) {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const { session, can } = useAuth()
  const now = useNow(60_000) as number
  const branches = useBranches()
  const staff = useStaff()
  const [branchId, setBranchId] = useState<string | undefined>(undefined)
  const branch = branches.data?.find((b) => b.id === branchId) ?? branches.data?.find((b) => b.isDefault) ?? branches.data?.[0]
  const tz = branch?.timezone ?? session?.tenant?.timezone ?? 'Asia/Kolkata'
  const todayIso = todayIn(tz, now)

  const [view, setView] = useState<View>('day')
  const [sel, setSel] = useState(initial ?? todayIso)
  const [cancelled, setCancelled] = useState(false)
  const [open, setOpen] = useState<Appointment | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [colorBy, setColorBy] = useState<ColorBy>('status')
  const [openClass, setOpenClass] = useState<ClassSession | null>(null)
  const [newClass, setNewClass] = useState(false)
  const manage = can('appointments.all')
  const [waitOpen, setWaitOpen] = useState(false)
  const [walkOpen, setWalkOpen] = useState(false)
  const waitlist = useWaitlist(manage)
  const offers = (waitlist.data ?? []).filter((e) => e.status === 'offered').length
  const walkIns = useWalkIns(branch?.id, false, manage)
  const queued = (walkIns.data ?? []).filter((w) => w.status === 'waiting').length
  const [ask, setAsk] = useState<{ m: MoveRequest; why: string } | null>(null)
  const qc = useQueryClient()
  const { toast } = useNav()
  const errorText = useErrorText()

  const { first, last } = viewDates(view, sel)
  const from = dayStart(first, tz)
  const to = dayStart(addDays(last, 1), tz)
  const cal = useCalendar(branch?.id, from, to, cancelled)
  const appts = useMemo(() => cal.data?.appointments ?? [], [cal.data])
  const timeOff = cal.data?.timeOff ?? []

  const team = (staff.data ?? []).filter((s) => s.isActive && (!s.branchId || s.branchId === branch?.id))
  const columns: Column[] =
    view === 'staff'
      ? team.map((s) => ({ key: s.id, date: sel, label: s.name, staffId: s.id, color: s.color, today: sel === todayIso }))
      : view === 'week'
        ? Array.from({ length: 7 }, (_, i) => {
            const d = addDays(weekStart(sel), i)
            return { key: d, date: d, label: words(d, lang, { weekday: 'short' }), sub: words(d, lang, { day: 'numeric' }), today: d === todayIso }
          })
        : [{ key: sel, date: sel, label: words(sel, lang, { weekday: 'long' }), sub: words(sel, lang, { day: 'numeric', month: 'long' }), today: sel === todayIso }]

  const label =
    view === 'month'
      ? words(sel, lang, { month: 'long', year: 'numeric' })
      : view === 'week' || view === 'list'
        ? `${words(first, lang, { day: 'numeric', month: 'short' })} – ${words(last, lang, { day: 'numeric', month: 'short', year: 'numeric' })}`
        : words(sel, lang, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })

  const active = appts.filter((a) => a.status !== 'cancelled' && a.status !== 'no_show')
  const sub = t('calendar.sub', { count: active.length, range: label })
  const newAt = (date: string, time?: string, staffId?: string) => setDraft({ date, time, staffId })

  /** A drop on the grid. Outside the stylist's hours it asks first; another booking in the way is refused. */
  const move = async (m: MoveRequest, force = false) => {
    try {
      const a = await api<Appointment>(`/appointments/${m.appt.id}/move`, {
        method: 'PATCH',
        body: { startsAt: m.startsAt, endsAt: m.endsAt, staffId: m.staffId, fromStaffId: m.fromStaffId, force },
      })
      await qc.invalidateQueries({ queryKey: calendarKeys.all })
      const who = m.staffId ? (team.find((s) => s.id === m.staffId)?.name ?? '') : ''
      toast({
        title: t(m.endsAt ? 'calendar.move.resized' : 'calendar.move.moved'),
        body: [a.client?.name ?? t('calendar.noClient'), `${clockAt(a.startsAt, tz)}–${clockAt(a.endsAt, tz)}`, who].filter(Boolean).join(' · '),
        icon: 'calendar',
        tone: 'success',
      })
    } catch (err) {
      if (err instanceof ApiError && err.code === 'OUTSIDE_HOURS') {
        const reason = String(err.details.reason ?? 'hours')
        const name = team.find((s) => s.id === err.details.staffId)?.name ?? ''
        setAsk({ m, why: t(`calendar.move.why.${reason === 'closed' || reason === 'time_off' ? reason : 'hours'}`, { name }) })
        return
      }
      const title = err instanceof ApiError && err.code === 'SLOT_TAKEN' ? t('calendar.move.taken') : t('calendar.move.failed')
      toast({ title, body: err instanceof ApiError && err.code === 'SLOT_TAKEN' ? undefined : errorText(err), icon: 'alert', tone: 'danger' })
    }
  }

  return (
    <div className="cl cal">
      <PageHead title={t('calendar.title')} sub={sub}>
        <button type="button" className="btn outline" onClick={() => setSel(todayIso)}>
          <Icon name="target" size={17} /> {t('calendar.today')}
        </button>
        {manage ? (
          <button type="button" className="btn outline" onClick={() => setWalkOpen(true)} aria-label={walkIns.data?.length ? t('calendar.walkIns.buttonCount', { count: queued }) : undefined}>
            <Icon name="userPlus" size={17} /> {t('calendar.walkIns.button')}
            {queued ? <span className="cal-badge hot">{queued}</span> : null}
          </button>
        ) : null}
        {manage ? (
          <button type="button" className="btn outline" onClick={() => setWaitOpen(true)} aria-label={offers ? t('calendar.waitlist.buttonOffers', { count: offers }) : undefined}>
            <Icon name="clock" size={17} /> {t('calendar.waitlist.button')}
            {waitlist.data?.length ? <span className={`cal-badge${offers ? ' hot' : ''}`}>{offers || waitlist.data.length}</span> : null}
          </button>
        ) : null}
        {manage ? (
          <button type="button" className="btn outline" onClick={() => setNewClass(true)}>
            <Icon name="users" size={17} /> {t('calendar.classes.new')}
          </button>
        ) : null}
        <button type="button" className="btn accent" onClick={() => newAt(sel)}>
          <Icon name="plus" size={17} stroke={2.4} /> {t('calendar.newAppointment')}
        </button>
      </PageHead>

      <Card className="cl-main cal-main" d={0}>
        <div className="cl-bar">
          <div className="cl-nav">
            <button type="button" className="cl-arrow" onClick={() => setSel(stepDate(view, sel, -1))} aria-label={t('calendar.previous')}>
              <Icon name="chevLeft" size={17} stroke={2.2} />
            </button>
            <button type="button" className="cl-arrow" onClick={() => setSel(stepDate(view, sel, 1))} aria-label={t('calendar.next')}>
              <Icon name="chevRight" size={17} stroke={2.2} />
            </button>
            <h2 className="cl-label" aria-live="polite">
              {label}
            </h2>
            <input type="date" className="input cal-jump" value={sel} onChange={(e) => e.target.value && setSel(e.target.value)} aria-label={t('calendar.goTo')} />
          </div>
          <div className="cal-tools">
            {(branches.data?.length ?? 0) > 1 ? (
              <Select label={t('calendar.branch')} icon="building" value={branch?.id ?? ''} options={(branches.data ?? []).map((b) => ({ value: b.id, label: b.name }))} onChange={(v) => setBranchId(v)} />
            ) : null}
            <label className="cal-check">
              <input type="checkbox" checked={cancelled} onChange={(e) => setCancelled(e.target.checked)} /> {t('calendar.showCancelled')}
            </label>
            {view !== 'month' && view !== 'list' ? (
              <select className="input cal-jump" aria-label={t('calendar.colorBy.label')} value={colorBy} onChange={(e) => setColorBy(e.target.value as ColorBy)}>
                {COLOR_BY.map((c) => (
                  <option key={c} value={c}>
                    {t(`calendar.colorBy.${c}`)}
                  </option>
                ))}
              </select>
            ) : null}
            <Segmented size="sm" label={t('calendar.view')} value={view} onChange={setView} items={VIEWS.map((v) => ({ value: v, label: t(`calendar.views.${v}`), icon: VIEW_ICON[v] }))} />
          </div>
        </div>

        {cal.error ? (
          <Empty
            icon="calendar"
            title={t('calendar.loadFailed')}
            action={
              <button type="button" className="btn sm accent" onClick={() => void cal.refetch()}>
                {t('calendar.retry')}
              </button>
            }
          />
        ) : view === 'month' ? (
          <MonthView
            sel={sel}
            todayIso={todayIso}
            tz={tz}
            appts={appts}
            lang={lang}
            onPick={(d) => {
              setSel(d)
              setView('day')
            }}
            onOpen={setOpen}
          />
        ) : view === 'list' ? (
          <ListView appts={appts} tz={tz} lang={lang} onOpen={setOpen} onNew={() => newAt(sel)} />
        ) : view === 'staff' && !columns.length ? (
          <Empty icon="users" title={t('calendar.noStaff')} body={t('calendar.noStaffBody')} />
        ) : (
          <TimeGrid
            columns={columns}
            appointments={appts}
            timeOff={timeOff}
            tz={tz}
            now={now}
            colorBy={colorBy}
            onOpen={setOpen}
            onNew={newAt}
            onMove={move}
            classes={cal.data?.classes ?? []}
            onOpenClass={setOpenClass}
          />
        )}
        {cal.data?.truncated ? <p className="muted cal-trunc">{t('calendar.truncated')}</p> : null}
      </Card>

      {ask ? <MoveAnyway why={ask.why} onClose={() => setAsk(null)} run={() => move(ask.m, true)} /> : null}
      {walkOpen ? <WalkIns branchId={branch?.id} tz={tz} staff={team} onClose={() => setWalkOpen(false)} /> : null}
      {waitOpen ? (
        <Waitlist
          tz={tz}
          today={todayIso}
          staff={team}
          onClose={() => setWaitOpen(false)}
          onBooked={(a) => {
            setWaitOpen(false)
            setSel(dateOf(a.startsAt, tz))
          }}
        />
      ) : null}
      {openClass ? <ClassModal key={openClass.id} cls={openClass} tz={tz} canManage={manage} onClose={() => setOpenClass(null)} /> : null}
      {newClass ? (
        <NewClass
          date={sel}
          tz={tz}
          staff={team}
          onClose={() => setNewClass(false)}
          onCreated={(c) => {
            setNewClass(false)
            setSel(dateOf(c.startsAt, tz))
          }}
        />
      ) : null}
      {open ? <AppointmentModal key={open.id} appt={open} tz={tz} onClose={() => setOpen(null)} /> : null}
      {draft ? (
        <NewAppointment
          draft={draft}
          branchId={branch?.id}
          staff={team}
          onClose={() => setDraft(null)}
          onBooked={(a) => {
            setDraft(null)
            setSel(dateOf(a.startsAt, tz))
          }}
        />
      ) : null}
    </div>
  )
}

/** "Asha doesn't work then. Move it anyway?" */
function MoveAnyway({ why, run, onClose }: { why: string; run: () => Promise<void>; onClose: () => void }) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  return (
    <Modal
      open
      onClose={onClose}
      title={t('calendar.move.askTitle')}
      sub={why}
      icon="calendar"
      width={440}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('calendar.move.keep')}
          </button>
          <button
            type="button"
            className="btn accent"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void run().finally(onClose)
            }}
          >
            {t('calendar.move.anyway')}
          </button>
        </>
      }
    />
  )
}

function Chip({ a, tz }: { a: Appointment; tz: string }) {
  return (
    <span className="cl-chip" style={{ '--tc': STATUS_COLOR[a.status] } as CSSProperties}>
      <i />
      <span>
        {clockAt(a.startsAt, tz)} {a.client?.name ?? a.items[0]?.serviceName}
      </span>
    </span>
  )
}

function MonthView({ sel, todayIso, tz, appts, lang, onPick, onOpen }: { sel: string; todayIso: string; tz: string; appts: Appointment[]; lang: string; onPick: (d: string) => void; onOpen: (a: Appointment) => void }) {
  const { t } = useTranslation()
  const month = sel.slice(0, 7)
  const gridStart = weekStart(`${month}-01`)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i))
  const byDay = new Map<string, Appointment[]>()
  for (const a of appts) {
    const d = dateOf(a.startsAt, tz)
    byDay.set(d, [...(byDay.get(d) ?? []), a])
  }
  return (
    <div className="cl-month">
      <div className="cl-mhead">
        {cells.slice(0, 7).map((d) => (
          <span key={d}>{words(d, lang, { weekday: 'short' })}</span>
        ))}
      </div>
      <div className="cl-mgrid">
        {cells.map((d, i) => {
          const list = byDay.get(d) ?? []
          const out = !d.startsWith(month)
          return (
            <div key={d} className={`cl-mc${out ? ' out' : ''}${d === todayIso ? ' today' : ''}${d === sel ? ' on' : ''}`} style={{ '--j': i } as CSSProperties}>
              <button type="button" className="cal-mday" onClick={() => onPick(d)} aria-label={t('calendar.dayCount', { date: words(d, lang, { weekday: 'long', day: 'numeric', month: 'long' }), count: list.length })}>
                <span className="cl-num">{Number(d.slice(8))}</span>
              </button>
              <span className="cl-chips">
                {list.slice(0, 3).map((a) => (
                  <button key={a.id} type="button" className="cal-mchip" onClick={() => onOpen(a)}>
                    <Chip a={a} tz={tz} />
                  </button>
                ))}
                {list.length > 3 ? <em className="cl-more">{t('calendar.more', { count: list.length - 3 })}</em> : null}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function ListView({ appts, tz, lang, onOpen, onNew }: { appts: Appointment[]; tz: string; lang: string; onOpen: (a: Appointment) => void; onNew: () => void }) {
  const { t } = useTranslation()
  if (!appts.length)
    return (
      <Empty
        icon="calendar"
        title={t('calendar.emptyList')}
        body={t('calendar.emptyListBody')}
        action={
          <button type="button" className="btn sm accent" onClick={onNew}>
            {t('calendar.newAppointment')}
          </button>
        }
      />
    )
  const groups: { date: string; items: Appointment[] }[] = []
  for (const a of appts) {
    const d = dateOf(a.startsAt, tz)
    const g = groups[groups.length - 1]
    if (g && g.date === d) g.items.push(a)
    else groups.push({ date: d, items: [a] })
  }
  return (
    <div className="cl-agenda">
      {groups.map((g, gi) => (
        <section key={g.date} className="cl-agroup" style={{ '--i': gi } as CSSProperties} aria-label={words(g.date, lang, { weekday: 'long', day: 'numeric', month: 'long' })}>
          <div className="cl-adate">
            <strong>{Number(g.date.slice(8))}</strong>
            <small>{words(g.date, lang, { month: 'short', weekday: 'short' })}</small>
          </div>
          <div className="cl-alist">
            {g.items.map((a, i) => (
              <button key={a.id} type="button" className="cl-ev cal-row" style={{ '--tc': STATUS_COLOR[a.status], '--i': i } as CSSProperties} onClick={() => onOpen(a)}>
                <span className="cl-ev-ic">
                  <Icon name="calendar" size={18} />
                </span>
                <span className="cl-ev-main">
                  <strong>{a.client?.name ?? t('calendar.noClient')}</strong>
                  <small>
                    {clockAt(a.startsAt, tz)}–{clockAt(a.endsAt, tz)} · {a.items.map((x) => x.serviceName).join(' + ')} · {[...new Set(a.items.map((x) => x.staffName))].join(', ')}
                  </small>
                </span>
                <span className="cal-status" style={{ '--tc': STATUS_COLOR[a.status] } as CSSProperties}>
                  <i /> {t(`calendar.status.${a.status}`)}
                </span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
