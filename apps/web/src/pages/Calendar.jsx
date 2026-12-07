import { useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { AvatarStack, Card, CardHead, CountUp, Empty, Menu, PageHead, Ring, Segmented, Toggle } from '../components/ui'
import { useApp } from '../app/store'
import { EVENT_TYPES } from '../data/config'
import { DAYS, DAYS_LONG, MONTHS, MONTHS_LONG, addDays, ampm, ampmShort, cx, fromIsoDay, hhmm, isoDay, minutesOf, sameDay, startOfDay, startOfWeek, uid } from '../lib/format'
import { useNow } from '../lib/hooks'
import '../styles/pages/calendar.css'

const TYPE = Object.fromEntries(EVENT_TYPES.map((t) => [t.id, t]))
const VIEWS = [
  { value: 'month', label: 'Month', icon: 'grid' },
  { value: 'week', label: 'Week', icon: 'board' },
  { value: 'agenda', label: 'Agenda', icon: 'list' },
]
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/
const H0 = 8
const H1 = 19
const ROW = 52
const HOURS = Array.from({ length: H1 - H0 + 1 }, (_, i) => H0 + i)
const WEEK_TARGET_H = 30

const byStart = (a, b) => (a.date === b.date ? minutesOf(a.start) - minutesOf(b.start) : a.date < b.date ? -1 : 1)
const lenH = (e) => Math.max(0, minutesOf(e.end) - minutesOf(e.start)) / 60

/** Side-by-side lanes for events that overlap in the week view. */
function layout(list) {
  const lanes = []
  const placed = list.map((e) => {
    const s = minutesOf(e.start)
    let lane = lanes.findIndex((end) => end <= s)
    if (lane === -1) lane = lanes.length
    lanes[lane] = minutesOf(e.end)
    return { e, lane }
  })
  return placed.map((p) => ({ ...p, lanes: Math.max(1, lanes.length) }))
}

/* "#/calendar/2026-11-12" opens that month with the day selected */
export default function Calendar({ param }) {
  const start = ISO_RE.test(param ?? '') ? param : null
  return <CalendarView key={start ?? 'today'} initial={start} />
}

/* ---------------- one event row (side panel + agenda) ---------------- */
function EventRow({ e, i = 0, showDate = false }) {
  const { removeEvent, addEvent, toast, go } = useApp()
  const t = TYPE[e.type] ?? EVENT_TYPES[0]
  const remove = () => {
    removeEvent(e.id)
    toast({ title: 'Event deleted', body: e.title, icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => addEvent(e) } })
  }
  return (
    <div className="cl-ev" style={{ '--tc': t.color, '--i': i }}>
      <span className="cl-ev-ic">
        <Icon name={t.icon} size={18} />
      </span>
      <div className="cl-ev-main">
        <strong>{e.title}</strong>
        <small>
          {showDate ? `${DAYS[fromIsoDay(e.date).getDay()]} · ` : ''}
          {ampm(e.start)} – {ampm(e.end)}
          {e.location ? ` · ${e.location}` : ''}
        </small>
        <div className="cl-ev-foot">
          <AvatarStack ids={e.attendees ?? []} size={24} max={4} />
          <span className="cl-ev-tag">
            <i /> {e.tag || t.label}
          </span>
        </div>
      </div>
      <Menu
        icon="dotsV"
        items={[
          { label: 'Join call', icon: 'video', run: () => toast({ title: `Joining “${e.title}”`, body: e.location || 'Video call', icon: 'video' }) },
          { label: 'Duplicate', icon: 'copy', run: () => (addEvent({ ...e, id: `e${uid()}`, title: `${e.title} (copy)` }), toast({ title: 'Event duplicated', body: e.title, icon: 'copy' })) },
          { label: 'Open on dashboard', icon: 'grid', run: () => go('dashboard') },
          'divider',
          { label: 'Delete', icon: 'trash', tone: 'danger', run: remove },
        ]}
      />
    </div>
  )
}

function CalendarView({ initial }) {
  const { events, openModal } = useApp()
  const now = useNow(60000)
  const today = new Date(now)
  const todayIso = isoDay(today)

  const [sel, setSel] = useState(() => initial ?? isoDay(new Date()))
  const [anchor, setAnchor] = useState(() => {
    const d = initial ? fromIsoDay(initial) : new Date()
    return new Date(d.getFullYear(), d.getMonth(), 1)
  })
  const [view, setView] = useState('month')
  const [dir, setDir] = useState(0)
  const [hidden, setHidden] = useState([])

  const visible = useMemo(() => events.filter((e) => !hidden.includes(e.type)).sort(byStart), [events, hidden])
  const byDay = useMemo(() => {
    const m = new Map()
    visible.forEach((e) => m.set(e.date, [...(m.get(e.date) ?? []), e]))
    return m
  }, [visible])

  const selDate = fromIsoDay(sel)
  const weekStart = startOfWeek(selDate)
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i))
  const gridStart = startOfWeek(anchor)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i))

  /* ---------- navigation ---------- */
  const monthOf = (d) => new Date(d.getFullYear(), d.getMonth(), 1)
  const step = (s) => {
    setDir(s)
    if (view === 'week') {
      const next = addDays(selDate, s * 7)
      setSel(isoDay(next))
      setAnchor(monthOf(next))
      return
    }
    const next = new Date(anchor.getFullYear(), anchor.getMonth() + s, 1)
    setAnchor(next)
    setSel(next.getMonth() === today.getMonth() && next.getFullYear() === today.getFullYear() ? todayIso : isoDay(next))
  }
  const goToday = () => {
    setDir(sel < todayIso ? 1 : -1)
    setSel(todayIso)
    setAnchor(monthOf(today))
  }
  const pick = (iso) => {
    setSel(iso)
    const d = fromIsoDay(iso)
    if (d.getMonth() !== anchor.getMonth() || d.getFullYear() !== anchor.getFullYear()) {
      setDir(iso < sel ? -1 : 1)
      setAnchor(monthOf(d))
    }
  }

  /* ---------- numbers ---------- */
  const monthCount = visible.filter((e) => {
    const d = fromIsoDay(e.date)
    return d.getMonth() === anchor.getMonth() && d.getFullYear() === anchor.getFullYear()
  }).length
  const todayCount = (byDay.get(todayIso) ?? []).length
  const weekIso = weekDays.map(isoDay)
  const weekEvents = events.filter((e) => weekIso.includes(e.date))
  const weekHours = weekEvents.reduce((s, e) => s + lenH(e), 0)
  const dayList = byDay.get(sel) ?? []

  const label =
    view === 'week'
      ? `${weekDays[0].getDate()} ${weekDays[0].getMonth() !== weekDays[6].getMonth() ? MONTHS[weekDays[0].getMonth()] : ''} – ${weekDays[6].getDate()} ${MONTHS[weekDays[6].getMonth()]} ${weekDays[6].getFullYear()}`.replace(/\s+/g, ' ')
      : view === 'agenda'
        ? 'Upcoming'
        : `${MONTHS_LONG[anchor.getMonth()]} ${anchor.getFullYear()}`

  /* agenda: the next 45 days */
  const agenda = useMemo(() => {
    const from = isoDay(startOfDay(new Date(now)))
    const to = isoDay(addDays(new Date(now), 45))
    const groups = []
    visible
      .filter((e) => e.date >= from && e.date <= to)
      .forEach((e) => {
        const g = groups[groups.length - 1]
        if (g && g.date === e.date) g.items.push(e)
        else groups.push({ date: e.date, items: [e] })
      })
    return groups
  }, [visible, now])

  const nowMin = today.getHours() * 60 + today.getMinutes()

  return (
    <div className="cl">
      <PageHead title="Calendar" sub={`${monthCount} events in ${MONTHS_LONG[anchor.getMonth()]} · ${todayCount ? `${todayCount} today` : 'nothing booked today'}`}>
        <button type="button" className="btn outline" onClick={goToday}>
          <Icon name="target" size={17} /> Today
        </button>
        <button type="button" className="btn accent" onClick={() => openModal('event', { date: sel })}>
          <Icon name="plus" size={17} stroke={2.4} /> New event
        </button>
      </PageHead>

      <div className="cl-page">
        <Card className="cl-main" d={0}>
          <div className="cl-bar rv" style={{ '--i': 0 }}>
            <div className="cl-nav">
              {view !== 'agenda' ? (
                <>
                  <button type="button" className="cl-arrow" onClick={() => step(-1)} aria-label={view === 'week' ? 'Previous week' : 'Previous month'}>
                    <Icon name="chevLeft" size={17} stroke={2.2} />
                  </button>
                  <button type="button" className="cl-arrow" onClick={() => step(1)} aria-label={view === 'week' ? 'Next week' : 'Next month'}>
                    <Icon name="chevRight" size={17} stroke={2.2} />
                  </button>
                </>
              ) : null}
              <h2 key={label} className="cl-label">
                {label}
              </h2>
            </div>
            <Segmented size="sm" items={VIEWS} value={view} onChange={setView} label="Calendar view" />
          </div>

          {view === 'month' ? (
            <div className="cl-month rv" style={{ '--i': 1 }}>
              <div className="cl-mhead">
                {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
                  <span key={d}>{d}</span>
                ))}
              </div>
              <div key={isoDay(anchor)} className={cx('cl-mgrid', dir > 0 && 'from-r', dir < 0 && 'from-l')}>
                {cells.map((d, i) => {
                  const iso = isoDay(d)
                  const list = byDay.get(iso) ?? []
                  const out = d.getMonth() !== anchor.getMonth()
                  return (
                    <button
                      key={iso}
                      type="button"
                      className={cx('cl-mc', out && 'out', iso === todayIso && 'today', iso === sel && 'on', (d.getDay() === 0 || d.getDay() === 6) && 'wkend')}
                      onClick={() => pick(iso)}
                      onDoubleClick={() => openModal('event', { date: iso })}
                      style={{ '--j': i }}
                      aria-label={`${DAYS_LONG[d.getDay()]} ${d.getDate()} ${MONTHS_LONG[d.getMonth()]}, ${list.length} events`}
                      aria-pressed={iso === sel}
                    >
                      <span className="cl-num">{d.getDate()}</span>
                      <span className="cl-chips">
                        {list.slice(0, 2).map((e) => (
                          <span key={e.id} className="cl-chip" style={{ '--tc': TYPE[e.type]?.color }}>
                            <i />
                            <span>
                              {ampmShort(e.start).replace(' ', '').toLowerCase()} {e.title}
                            </span>
                          </span>
                        ))}
                        {list.length > 2 ? <em className="cl-more">+{list.length - 2} more</em> : null}
                      </span>
                      {list.length ? (
                        <span className="cl-dots" aria-hidden="true">
                          {list.slice(0, 3).map((e) => (
                            <i key={e.id} style={{ background: TYPE[e.type]?.color }} />
                          ))}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
              <p className="cl-hint">
                <Icon name="info" size={14} /> Double-click a day to book an event there.
              </p>
            </div>
          ) : null}

          {view === 'week' ? (
            <div className="cl-week-wrap rv" style={{ '--i': 1 }}>
              <div key={isoDay(weekStart)} className={cx('cl-week', dir > 0 && 'from-r', dir < 0 && 'from-l')}>
                <div className="cl-whead">
                  <span />
                  {weekDays.map((d) => {
                    const iso = isoDay(d)
                    return (
                      <button key={iso} type="button" className={cx('cl-wd', iso === sel && 'on', iso === todayIso && 'today')} onClick={() => setSel(iso)} aria-pressed={iso === sel}>
                        <small>{DAYS[d.getDay()]}</small>
                        <strong>{d.getDate()}</strong>
                      </button>
                    )
                  })}
                </div>
                <div className="cl-wbody" style={{ '--rows': H1 - H0, '--row': `${ROW}px` }}>
                  <div className="cl-gutter" aria-hidden="true">
                    {HOURS.map((h) => (
                      <span key={h} style={{ top: (h - H0) * ROW }}>
                        {ampmShort(`${h}:00`)}
                      </span>
                    ))}
                  </div>
                  {weekDays.map((d) => {
                    const iso = isoDay(d)
                    const list = layout((byDay.get(iso) ?? []).filter((e) => minutesOf(e.end) > H0 * 60 && minutesOf(e.start) < H1 * 60))
                    return (
                      <div key={iso} className={cx('cl-wcol', iso === todayIso && 'today', iso === sel && 'on')} onDoubleClick={(ev) => ev.target === ev.currentTarget && openModal('event', { date: iso })}>
                        {list.map(({ e, lane, lanes }, k) => {
                          const s = Math.max(minutesOf(e.start), H0 * 60)
                          const en = Math.min(minutesOf(e.end), H1 * 60)
                          return (
                            <button
                              key={e.id}
                              type="button"
                              className={cx('cl-wev', en - s <= 35 && 'short')}
                              style={{
                                top: ((s - H0 * 60) / 60) * ROW,
                                height: Math.max(22, ((en - s) / 60) * ROW - 4),
                                left: `calc(${(lane / lanes) * 100}% + 3px)`,
                                width: `calc(${100 / lanes}% - 6px)`,
                                '--tc': TYPE[e.type]?.color,
                                '--k': k,
                              }}
                              onClick={() => setSel(iso)}
                              title={`${e.title} · ${ampm(e.start)} – ${ampm(e.end)}`}
                            >
                              <strong>{e.title}</strong>
                              <small>
                                {e.start} – {e.end}
                              </small>
                            </button>
                          )
                        })}
                        {iso === todayIso && nowMin > H0 * 60 && nowMin < H1 * 60 ? <i className="cl-now" style={{ top: ((nowMin - H0 * 60) / 60) * ROW }} data-time={hhmm(today)} /> : null}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          ) : null}

          {view === 'agenda' ? (
            <div className="cl-agenda rv" style={{ '--i': 1 }}>
              {agenda.length ? (
                agenda.map((g, gi) => {
                  const d = fromIsoDay(g.date)
                  const rel = g.date === todayIso ? 'Today' : sameDay(d, addDays(today, 1)) ? 'Tomorrow' : DAYS_LONG[d.getDay()]
                  return (
                    <section key={g.date} className={cx('cl-agroup', g.date === todayIso && 'today')} style={{ '--i': gi }}>
                      <button type="button" className="cl-adate" onClick={() => pick(g.date)}>
                        <strong>{d.getDate()}</strong>
                        <small>
                          {MONTHS[d.getMonth()]} · {rel}
                        </small>
                      </button>
                      <div className="cl-alist">
                        {g.items.map((e, i) => (
                          <EventRow key={e.id} e={e} i={i} />
                        ))}
                      </div>
                    </section>
                  )
                })
              ) : (
                <Empty icon="calendar" title="Nothing coming up" body="Book a meeting and it will show up here." action={<button type="button" className="btn sm accent" onClick={() => openModal('event', { date: todayIso })}>New event</button>} />
              )}
            </div>
          ) : null}
        </Card>

        <aside className="cl-side">
          <Card className="cl-day" d={80}>
            <CardHead title={`${DAYS_LONG[selDate.getDay()]}, ${selDate.getDate()} ${MONTHS_LONG[selDate.getMonth()]}`} sub={sel === todayIso ? `Today · ${dayList.length} event${dayList.length === 1 ? '' : 's'}` : `${dayList.length} event${dayList.length === 1 ? '' : 's'}`}>
              <button type="button" className="icon-btn sm on" onClick={() => openModal('event', { date: sel })} aria-label="Add event on this day" data-tip="Add event">
                <Icon name="plus" size={17} stroke={2.4} />
              </button>
            </CardHead>
            <div key={sel} className="cl-daylist">
              {dayList.length ? (
                dayList.map((e, i) => <EventRow key={e.id} e={e} i={i} />)
              ) : (
                <div className="cl-free">
                  <span>
                    <Icon name="sparkle" size={18} />
                  </span>
                  <p>
                    <strong>A free day</strong>
                    No meetings booked — perfect for deep work.
                  </p>
                </div>
              )}
            </div>
          </Card>

          <Card className="cl-stats" d={160}>
            <CardHead title="This week" sub={`${weekDays[0].getDate()} ${MONTHS[weekDays[0].getMonth()]} – ${weekDays[6].getDate()} ${MONTHS[weekDays[6].getMonth()]}`} />
            <div className="cl-stats-body rv" style={{ '--i': 1 }}>
              <Ring value={weekHours / WEEK_TARGET_H} size={104} stroke={10}>
                <span className="cl-ring-txt">
                  <strong>
                    <CountUp value={weekHours} format={(n) => `${n.toFixed(1)}h`} duration={900} />
                  </strong>
                  <small>booked</small>
                </span>
              </Ring>
              <ul>
                <li>
                  <small>Meetings</small>
                  <strong>
                    <CountUp value={weekEvents.length} duration={800} />
                  </strong>
                </li>
                <li>
                  <small>Free focus</small>
                  <strong>{Math.max(0, WEEK_TARGET_H - weekHours).toFixed(1)}h</strong>
                </li>
              </ul>
            </div>
            <div className="cl-split rv" style={{ '--i': 2 }}>
              {EVENT_TYPES.map((t) => {
                const n = weekEvents.filter((e) => e.type === t.id).length
                return n ? <i key={t.id} style={{ flex: n, background: t.color }} data-tip={`${t.label} · ${n}`} /> : null
              })}
              {!weekEvents.length ? <i style={{ flex: 1, background: 'var(--soft-2)' }} /> : null}
            </div>
          </Card>

          <Card className="cl-types" d={240}>
            <CardHead title="Calendars" sub="Show or hide event types" />
            <ul>
              {EVENT_TYPES.map((t, i) => {
                const on = !hidden.includes(t.id)
                return (
                  <li key={t.id} className={cx('rv', !on && 'off')} style={{ '--i': i + 1, '--tc': t.color }}>
                    <span className="cl-type-ic">
                      <Icon name={t.icon} size={16} />
                    </span>
                    <span className="cl-type-txt">
                      <strong>{t.label}</strong>
                      <small>{events.filter((e) => e.type === t.id).length} events</small>
                    </span>
                    <Toggle size="sm" on={on} onChange={(v) => setHidden((h) => (v ? h.filter((x) => x !== t.id) : [...h, t.id]))} label={`Show ${t.label} events`} />
                  </li>
                )
              })}
            </ul>
          </Card>
        </aside>
      </div>
    </div>
  )
}
