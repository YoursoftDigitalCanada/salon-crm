import { useEffect, useRef, useState } from 'react'
import Icon from '../../components/Icon'
import Illustration from '../../components/Illustrations'
import { Avatar, AvatarStack, Card, CardHead, Chip, CountUp, Empty, Menu, Priority, Progress, Ring, Segmented } from '../../components/ui'
import { useApp } from '../../app/store'
import { EVENT_TYPES, GOAL_CARDS } from '../../data/config'
import {
  DAYS,
  MONTHS_LONG,
  addDays,
  ampm,
  ampmShort,
  cx,
  dayTime,
  duration,
  fromIsoDay,
  hhmm,
  isoDay,
  minutesOf,
  sameDay,
  startOfWeek,
  until,
  usd,
  weekdayDate,
} from '../../lib/format'
import { uiZoom, useNow } from '../../lib/hooks'
import { copyText } from '../../lib/files'

/* ============================================================
   Notifications — swipe (or tap ⋯) to reveal actions, reply
   inline to messages
   ============================================================ */
function NoteItem({ n, open, onOpen, i }) {
  const { setNotifications, toast, go, notify } = useApp()
  const [reply, setReply] = useState('')
  const drag = useRef(null)
  const card = useRef(null)

  const remove = () => {
    setNotifications((l) => l.filter((x) => x.id !== n.id))
    toast({ title: 'Notification deleted', body: n.title, icon: 'trash', action: { label: 'Undo', run: () => setNotifications((l) => [n, ...l]) } })
  }
  const openTarget = () => {
    setNotifications((l) => l.map((x) => (x.id === n.id ? { ...x, unread: false } : x)))
    go(n.kind === 'event' ? 'calendar' : n.kind === 'message' ? 'messages' : n.kind === 'deal' ? 'deals' : 'activity')
  }
  const send = (e) => {
    e.preventDefault()
    if (!reply.trim()) return
    setNotifications((l) => l.map((x) => (x.id === n.id ? { ...x, unread: false, replied: reply.trim() } : x)))
    toast({ title: `Reply sent to ${n.from}`, body: reply.trim(), icon: 'send' })
    setReply('')
    window.setTimeout(() => notify({ kind: 'message', title: 'Message', topic: n.topic, from: n.from, preview: 'Thanks! That’s exactly what I needed 🙌' }), 2600)
  }

  /* pointer swipe: drag left to reveal the action tray */
  const down = (e) => {
    if (e.target.closest('button, input, a')) return
    drag.current = { x: e.clientX, base: open ? -64 : 0, moved: false, z: uiZoom() }
    card.current.style.transition = 'none'
    card.current.setPointerCapture(e.pointerId)
  }
  const move = (e) => {
    if (!drag.current) return
    const dx = Math.min(0, Math.max(-90, drag.current.base + (e.clientX - drag.current.x) / drag.current.z))
    if (Math.abs(e.clientX - drag.current.x) > 4) drag.current.moved = true
    card.current.style.transform = `translateX(${dx}px)`
  }
  const up = (e) => {
    if (!drag.current) return
    const dx = drag.current.base + (e.clientX - drag.current.x) / drag.current.z
    const moved = drag.current.moved
    drag.current = null
    card.current.style.transition = ''
    card.current.style.transform = ''
    if (moved) onOpen(dx < -32 ? n.id : null)
  }

  return (
    <li className={cx('nt', open && 'open')} style={{ '--i': i }}>
      <div className="nt-tray" aria-hidden={!open}>
        <button type="button" onClick={remove} aria-label="Delete notification" tabIndex={open ? 0 : -1}>
          <Icon name="trash" size={17} />
        </button>
        <button type="button" onClick={openTarget} aria-label="Open" tabIndex={open ? 0 : -1}>
          <Icon name="pencil" size={16} />
        </button>
      </div>
      <div className="nt-card" ref={card} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="nt-top">
          <strong>
            {n.kind === 'message' ? (
              <>
                Message <span className="nt-sep">|</span> {n.topic}
              </>
            ) : (
              n.title
            )}
            {n.unread ? <i className="nt-dot" /> : null}
          </strong>
          <Menu
            items={[
              { label: open ? 'Hide actions' : 'Show actions', icon: 'sliders', run: () => onOpen(open ? null : n.id) },
              { label: 'Open', icon: 'external', run: openTarget },
              { label: 'Mark as read', icon: 'check', run: () => setNotifications((l) => l.map((x) => (x.id === n.id ? { ...x, unread: false } : x))) },
              'divider',
              { label: 'Delete', icon: 'trash', tone: 'danger', run: remove },
            ]}
          />
        </div>
        {n.kind === 'event' ? (
          <>
            <p className="nt-sub">
              {n.sub} <span className="nt-sep">|</span> {n.meta}
            </p>
            <div className="nt-meta">
              <span>
                <Icon name="calendar" size={14} /> {weekdayDate(n.when)}
              </span>
              <span>
                <Icon name="clock" size={14} /> {ampmShort(hhmm(new Date(n.when)))} - {ampmShort(n.end)}
              </span>
            </div>
          </>
        ) : null}
        {n.kind === 'message' ? (
          <>
            <p className="nt-sub">
              <Icon name="mail" size={13} /> Message from {n.from}
            </p>
            {n.replied ? (
              <p className="nt-replied">
                <Icon name="reply" size={13} /> You: {n.replied}
              </p>
            ) : (
              <form className="nt-reply" onSubmit={send}>
                <input value={reply} onChange={(e) => setReply(e.target.value)} placeholder={n.preview} aria-label={`Reply to ${n.from}`} />
                <button type="submit" disabled={!reply.trim()} aria-label="Send reply">
                  <Icon name="send" size={14} />
                </button>
              </form>
            )}
          </>
        ) : null}
        {n.kind !== 'event' && n.kind !== 'message' ? (
          <p className="nt-sub">
            {n.sub}
            {n.amount ? (
              <Chip tone="green" className="sm nt-amt">
                +{usd(n.amount)}
              </Chip>
            ) : null}
          </p>
        ) : null}
      </div>
    </li>
  )
}

export function NotificationsCard({ d }) {
  const { notifications, setNotifications, toast } = useApp()
  const [open, setOpen] = useState(null)
  const [clearing, setClearing] = useState(false)
  const list = notifications.slice(0, 3)
  const first = list[0]?.id

  /* demo the swipe once the card has landed */
  useEffect(() => {
    const t = window.setTimeout(() => setOpen((o) => o ?? first ?? null), 2600)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const clear = () => {
    const saved = notifications
    setClearing(true)
    window.setTimeout(() => {
      setNotifications([])
      setClearing(false)
      toast({ title: 'All notifications cleared', icon: 'trash', action: { label: 'Undo', run: () => setNotifications(saved) } })
    }, 380)
  }

  return (
    <Card className="notes-card" d={d}>
      <CardHead title="Notifications">
        <button type="button" className="link-btn" onClick={clear} disabled={!notifications.length}>
          <Icon name="trash" size={15} /> Clear
        </button>
      </CardHead>
      {list.length ? (
        <ul className={cx('nt-list', clearing && 'clearing')}>
          {list.map((n, i) => (
            <NoteItem key={n.id} n={n} i={i} open={open === n.id} onOpen={setOpen} />
          ))}
        </ul>
      ) : (
        <Empty icon="checkCircle" title="You’re all caught up" body="New mentions, messages and reminders will show up here." />
      )}
      {notifications.length > 3 ? <p className="nt-more rv">+{notifications.length - 3} more in the bell menu</p> : null}
    </Card>
  )
}

/* ============================================================
   Assignments — a stacked deck you can flip through
   ============================================================ */
export function AssignmentsCard({ d }) {
  const { assignments, ownerOf, updateAssignment, removeAssignment, addAssignment, openModal, toast } = useApp()
  const [idx, setIdx] = useState(0)
  const [editing, setEditing] = useState(false)
  const [dir, setDir] = useState(1)
  const n = assignments.length
  const cur = n ? ((idx % n) + n) % n : 0
  const flip = (step) => {
    setDir(step)
    setIdx((x) => x + step)
  }
  const a = assignments[cur]

  const remove = (row) => {
    removeAssignment(row.id)
    toast({ title: 'Assignment removed', body: row.title, icon: 'trash', action: { label: 'Undo', run: () => addAssignment(row) } })
  }

  return (
    <Card className="assign-card" d={d}>
      <CardHead title="Assignments">
        <button type="button" className={cx('link-btn', editing && 'on')} onClick={() => setEditing((e) => !e)} aria-pressed={editing}>
          <Icon name={editing ? 'check' : 'pencil'} size={15} /> {editing ? 'Done' : 'Edit'}
        </button>
      </CardHead>
      {a ? (
        <div className="deck rv" style={{ '--i': 1 }}>
          {n > 2 ? <i className="deck-shadow two" /> : null}
          {n > 1 ? <i className="deck-shadow one" /> : null}
          <article key={`${a.id}-${idx}`} className={cx('as', a.done && 'done', dir > 0 ? 'in-r' : 'in-l')}>
            <div className="as-top">
              <span className="as-tags">
                {a.tags.map((t, i) => (
                  <span key={t} className={i === 0 ? 'hl' : ''}>
                    {t}
                  </span>
                ))}
              </span>
              <Menu
                items={[
                  { label: a.done ? 'Mark as open' : 'Mark as done', icon: 'check', run: () => updateAssignment(a.id, { done: !a.done }) },
                  { label: 'Edit', icon: 'pencil', run: () => openModal('assignment', { edit: a }) },
                  'divider',
                  { label: 'Delete', icon: 'trash', tone: 'danger', run: () => remove(a) },
                ]}
              />
            </div>
            <div className="as-mid">
              <h4>{a.title}</h4>
              <Priority value={a.priority} />
            </div>
            <div className="as-foot">
              <Chip tone={a.tone} className="fill">
                {a.label}
              </Chip>
              <span className="as-who">
                {ownerOf(a.assignee).name}
                <Avatar name={ownerOf(a.assignee).name} hue={ownerOf(a.assignee).hue} size={26} />
              </span>
            </div>
            {editing ? (
              <div className="as-edit">
                <button type="button" className="btn sm soft" onClick={() => openModal('assignment', { edit: a })}>
                  <Icon name="pencil" size={14} /> Edit
                </button>
                <button type="button" className="btn sm soft" onClick={() => updateAssignment(a.id, { done: !a.done })}>
                  <Icon name="check" size={14} /> {a.done ? 'Reopen' : 'Done'}
                </button>
                <button type="button" className="btn sm soft danger-text" onClick={() => remove(a)}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            ) : null}
          </article>
        </div>
      ) : (
        <Empty icon="edit" title="Nothing assigned" body="Hand off a piece of work to a teammate." />
      )}
      {n > 1 ? (
        <div className="deck-nav rv" style={{ '--i': 2 }}>
          <button type="button" className="icon-btn sm" onClick={() => flip(-1)} aria-label="Previous assignment">
            <Icon name="chevLeft" size={17} />
          </button>
          <span className="deck-dots">
            {assignments.map((x, i) => (
              <i key={x.id} className={i === cur ? 'on' : ''} />
            ))}
          </span>
          <button type="button" className="icon-btn sm" onClick={() => flip(1)} aria-label="Next assignment">
            <Icon name="chevRight" size={17} />
          </button>
        </div>
      ) : null}
      {n ? (
        <div className="as-sum rv" style={{ '--i': 3 }}>
          <div className="as-sum-top">
            <span>Team progress</span>
            <span>
              <b>{assignments.filter((x) => x.done).length}</b> of {n} done
            </span>
          </div>
          <Progress value={(assignments.filter((x) => x.done).length / n) * 100} />
          <AvatarStack ids={[...new Set(assignments.map((x) => x.assignee))]} size={26} max={5} />
        </div>
      ) : null}
      <button type="button" className="dashed-add rv" style={{ '--i': 4 }} onClick={() => openModal('assignment')}>
        <span>
          <Icon name="plus" size={16} stroke={2.6} />
        </span>
        Add new assignment
      </button>
    </Card>
  )
}

/* ============================================================
   Calendar — week strip + the day's agenda
   ============================================================ */
const TYPE = Object.fromEntries(EVENT_TYPES.map((t) => [t.id, t]))

export function CalendarCard({ d }) {
  const { events, removeEvent, openModal, go, toast, addEvent } = useApp()
  const today = new Date()
  const [week, setWeek] = useState(0)
  const [dir, setDir] = useState(0)
  const [sel, setSel] = useState(() => isoDay(today))
  const start = addDays(startOfWeek(today), week * 7)
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i))
  const busy = new Set(events.map((e) => e.date))
  const dayEvents = events.filter((e) => e.date === sel).sort((a, b) => minutesOf(a.start) - minutesOf(b.start))
  const shown = dayEvents.slice(0, 3)
  const mid = days[3]

  const step = (s) => {
    setDir(s)
    setWeek((w) => w + s)
    setSel(isoDay(addDays(fromIsoDay(sel), s * 7)))
  }

  return (
    <Card className="cal-card" d={d}>
      <CardHead title={`${MONTHS_LONG[mid.getMonth()]} ${mid.getFullYear()}`}>
        {week !== 0 ? (
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setDir(-Math.sign(week))
              setWeek(0)
              setSel(isoDay(today))
            }}
          >
            Today
          </button>
        ) : null}
        <button type="button" className="cal-arrow" onClick={() => step(-1)} aria-label="Previous week">
          <Icon name="chevLeft" size={15} stroke={2.2} />
        </button>
        <button type="button" className="cal-arrow" onClick={() => step(1)} aria-label="Next week">
          <Icon name="chevRight" size={15} stroke={2.2} />
        </button>
      </CardHead>

      <div key={week} className={cx('week rv', dir > 0 && 'from-r', dir < 0 && 'from-l')} style={{ '--i': 1 }}>
        {days.map((day, i) => {
          const iso = isoDay(day)
          return (
            <button key={iso} type="button" className={cx('wd', sel === iso && 'on', sameDay(day, today) && 'today')} onClick={() => setSel(iso)} style={{ '--j': i }} aria-pressed={sel === iso}>
              <small>{DAYS[day.getDay()]}</small>
              <strong>{day.getDate()}</strong>
              {busy.has(iso) ? <i /> : null}
            </button>
          )
        })}
      </div>

      <div key={sel} className="agenda">
        {shown.length ? (
          shown.map((e, i) => {
            const t = TYPE[e.type]
            return (
              <div key={e.id} className="ag" style={{ '--i': i }}>
                <div className="ag-time">
                  <span>
                    {ampm(e.start).replace(/ (AM|PM)$/, '')}-{ampm(e.end)}
                  </span>
                  <i />
                </div>
                <div className="ag-row">
                  <span className="ag-ic" style={{ '--tc': t.color }}>
                    <Icon name={t.icon} size={18} />
                  </span>
                  <span className="ag-txt">
                    <strong>{e.title}</strong>
                    <small>
                      {e.start} - {e.end} <i style={{ background: t.color }} /> {e.tag}
                    </small>
                  </span>
                  <Menu
                    icon="dotsV"
                    items={[
                      { label: 'Join call', icon: 'video', run: () => toast({ title: `Joining “${e.title}”`, body: e.location, icon: 'video' }) },
                      { label: 'Open calendar', icon: 'calendar', run: () => go('calendar', e.date) },
                      { label: 'Duplicate', icon: 'copy', run: () => addEvent({ ...e, id: undefined, title: `${e.title} (copy)` }) },
                      'divider',
                      {
                        label: 'Delete',
                        icon: 'trash',
                        tone: 'danger',
                        run: () => {
                          removeEvent(e.id)
                          toast({ title: 'Event deleted', body: e.title, icon: 'trash', action: { label: 'Undo', run: () => addEvent(e) } })
                        },
                      },
                    ]}
                  />
                </div>
              </div>
            )
          })
        ) : (
          <div className="ag-empty">
            <span>
              <Icon name="sparkle" size={18} />
            </span>
            <p>
              <strong>No meetings</strong>
              Enjoy the focus time.
            </p>
            <button type="button" className="btn sm soft" onClick={() => openModal('event', { date: sel })}>
              <Icon name="plus" size={14} stroke={2.4} /> Add
            </button>
          </div>
        )}
        {dayEvents.length > 3 ? (
          <button type="button" className="ag-more" onClick={() => go('calendar', sel)}>
            +{dayEvents.length - 3} more on {weekdayDate(fromIsoDay(sel))} <Icon name="arrowRight" size={14} />
          </button>
        ) : null}
      </div>
    </Card>
  )
}

/* ============================================================
   Today tasks
   ============================================================ */
const VIEWS = [
  { value: 'list', label: 'List', icon: 'rows' },
  { value: 'grid', label: 'Cards', icon: 'grid' },
  { value: 'board', label: 'Board', icon: 'board' },
]

function TaskMeta({ t }) {
  return (
    <span className="tk-meta">
      <span>
        <Icon name="paperclip" size={13} /> {t.files || 4}
      </span>
      <i />
      {t.files ? (
        <span>
          <Icon name="comment" size={13} /> {t.comments}
        </span>
      ) : (
        <span>
          <Icon name="calendar" size={13} /> {new Date(t.due).getDate()} {MONTHS_LONG[new Date(t.due).getMonth()]}
        </span>
      )}
    </span>
  )
}

export function TodayTasks({ d }) {
  const { tasks, team, updateTask, removeTasks, restoreTasks, openModal, go, toast } = useApp()
  const [view, setView] = useState('list')
  const [editing, setEditing] = useState(false)
  const list = tasks.filter((t) => t.today || sameDay(new Date(t.due), new Date())).slice(0, 4)

  const share = async () => {
    const ok = await copyText(`${window.location.origin}${window.location.pathname}#/tasks`)
    toast({ title: ok ? 'Link copied' : 'Sharing is blocked here', body: ok ? 'Anyone on your team can open today’s tasks.' : 'Copy the address bar instead.', icon: 'link' })
  }
  const complete = (t) => {
    const done = t.status !== 'done'
    updateTask(t.id, { status: done ? 'done' : 'progress', progress: done ? 100 : Math.min(t.progress, 90) })
    if (done) toast({ title: 'Task completed', body: t.title, icon: 'checkCircle', action: { label: 'Undo', run: () => updateTask(t.id, { status: t.status, progress: t.progress }) } })
  }
  const remove = (t) => {
    removeTasks([t.id])
    toast({ title: 'Task deleted', body: t.title, icon: 'trash', action: { label: 'Undo', run: () => restoreTasks([t]) } })
  }

  return (
    <Card className="tasks-card" d={d}>
      <header className="card-head rv tk-head">
        <div className="tk-title">
          <h3>Today tasks</h3>
          <AvatarStack ids={team.slice(0, 4).map((t) => t.id)} size={30} onAdd={() => openModal('invite')} addLabel="Invite teammate" />
        </div>
        <div className="card-actions">
          <Segmented className="round" size="sm" iconOnly items={VIEWS} value={view} onChange={setView} label="Task view" />
          <button type="button" className={cx('link-btn', editing && 'on')} onClick={() => setEditing((e) => !e)} aria-pressed={editing}>
            <Icon name={editing ? 'check' : 'pencil'} size={15} /> {editing ? 'Done' : 'Edit'}
          </button>
          <button type="button" className="link-btn" onClick={share}>
            <Icon name="share" size={15} /> Share
          </button>
        </div>
      </header>

      {!list.length ? (
        <Empty icon="checkCircle" title="Nothing due today" body="Plan tomorrow or take a well-earned break." action={<button type="button" className="btn sm accent" onClick={() => openModal('task')}>Add a task</button>} />
      ) : view === 'board' ? (
        <div key="board" className="tk-board">
          {[
            ['todo', 'To do'],
            ['progress', 'In progress'],
            ['done', 'Done'],
          ].map(([s, label], ci) => (
            <div key={s} className="tk-col" style={{ '--i': ci }}>
              <h5>
                {label} <em>{list.filter((t) => (s === 'progress' ? t.status === 'progress' || t.status === 'review' : t.status === s)).length}</em>
              </h5>
              {list
                .filter((t) => (s === 'progress' ? t.status === 'progress' || t.status === 'review' : t.status === s))
                .map((t) => (
                  <button key={t.id} type="button" className="tk-mini" onClick={() => complete(t)}>
                    <strong>{t.title}</strong>
                    <Progress value={t.progress} thin />
                  </button>
                ))}
            </div>
          ))}
        </div>
      ) : (
        <ul key={view} className={cx('tk-list', view === 'grid' && 'grid', editing && 'editing')}>
          {list.map((t, i) => (
            <li key={t.id} className={cx('tk', t.status === 'done' && 'done')} style={{ '--i': i }} onClick={() => (editing ? complete(t) : go('tasks', t.id))}>
              {editing ? (
                <button
                  type="button"
                  className={cx('check', t.status === 'done' && 'on')}
                  onClick={(e) => {
                    e.stopPropagation()
                    complete(t)
                  }}
                  aria-label={`Complete ${t.title}`}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="m3.6 8.3 2.8 2.8 6-6.2" />
                  </svg>
                </button>
              ) : null}
              <div className="tk-name">
                <strong>{t.title}</strong>
                <small>{dayTime(t.created)}</small>
              </div>
              <div className="tk-dur">
                <small>Duration</small>
                <strong>{duration(t.mins)}</strong>
              </div>
              <div className="tk-prog">
                <span>{t.progress}%</span>
                <Progress value={t.progress} color={t.progress >= 90 ? 'var(--accent)' : t.progress >= 40 ? 'var(--accent-2)' : 'var(--faint)'} thin />
              </div>
              <TaskMeta t={t} />
              {editing ? (
                <button
                  type="button"
                  className="tk-del"
                  onClick={(e) => {
                    e.stopPropagation()
                    remove(t)
                  }}
                  aria-label={`Delete ${t.title}`}
                >
                  <Icon name="trash" size={15} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

/* ============================================================
   Go premium
   ============================================================ */
export function PremiumCard({ d }) {
  const { premium, openModal } = useApp()
  return (
    <Card className={cx('premium', premium && 'is-pro')} d={d}>
      <span className="pm-glow" aria-hidden="true" />
      <div className="pm-art rv" style={{ '--i': 0 }}>
        <Illustration name="gift" />
      </div>
      <h3 className="rv" style={{ '--i': 1 }}>
        {premium ? 'You’re Premium!' : 'Go premium!'}
      </h3>
      <p className="rv" style={{ '--i': 2 }}>
        {premium ? 'Advanced analytics, forecasting and unlimited workflows are unlocked.' : 'Gain access to a range of benefits designed to enhance your sales workflow'}
      </p>
      <button type="button" className="btn solid rv" style={{ '--i': 3 }} onClick={() => openModal('upgrade')}>
        {premium ? (
          <>
            <Icon name="crown" size={16} /> Manage plan
          </>
        ) : (
          'Find out more'
        )}
      </button>
    </Card>
  )
}

/* ============================================================
   Goal rings (the two small cards)
   ============================================================ */
export function GoalCards({ d }) {
  const { go } = useApp()
  return (
    <div className="goals">
      {GOAL_CARDS.map((g, i) => (
        <Card key={g.id} className={cx('goal', g.tone)} d={d + i * 70}>
          <div className="goal-top rv" style={{ '--i': 0 }}>
            <Ring value={g.pct / 100} size={60} stroke={5} color={`var(--${g.tone})`} track="var(--soft-2)" delay={i * 120}>
              <strong>
                <CountUp value={g.pct} format={(v) => `${Math.round(v)}%`} delay={300 + i * 120} />
              </strong>
            </Ring>
            <div>
              <span className="eyebrow">{g.eyebrow}</span>
              <h4>{g.title}</h4>
            </div>
          </div>
          <div className="goal-foot rv" style={{ '--i': 1 }}>
            <p>
              {g.line1}
              <br />
              {g.line2}
            </p>
            {g.action ? (
              <button type="button" className="btn accent sm" onClick={() => go('tasks')}>
                {g.action}
              </button>
            ) : null}
          </div>
        </Card>
      ))}
    </div>
  )
}

/* ============================================================
   Board meeting invite
   ============================================================ */
export function MeetingCard({ d }) {
  const { meeting, setMeeting, events, openModal, toast, log } = useApp()
  const now = useNow(60000)
  const ev = events.find((e) => e.id === meeting.event)
  const accepted = meeting.status === 'accepted'
  if (!ev) {
    return (
      <Card className="meeting" d={d}>
        <Empty icon="calendar" title="No pending invites" />
      </Card>
    )
  }
  const when = fromIsoDay(ev.date)
  const accept = () => {
    setMeeting((m) => ({ ...m, status: 'accepted' }))
    log({ type: 'task', icon: 'calendar', tone: 'green', title: 'Invite accepted', body: `${ev.title} with ${meeting.with}` })
    toast({ title: 'Invite accepted', body: `${ev.title} · ${weekdayDate(when)} at ${ampmShort(ev.start)}`, icon: 'checkCircle' })
  }
  return (
    <Card className={cx('meeting', accepted && 'accepted')} d={d}>
      <CardHead title={ev.title}>
        <button type="button" className="link-btn" onClick={() => openModal('reschedule', { eventId: ev.id })}>
          <Icon name="pencil" size={15} /> Edit
        </button>
      </CardHead>
      <p className="mt-when rv" style={{ '--i': 1 }}>
        <i /> {MONTHS_LONG[when.getMonth()].slice(0, 3)} {when.getDate()} at {ampmShort(ev.start)} <em>· {until(when.getTime(), now)}</em>
      </p>
      <div className="mt-foot rv" style={{ '--i': 2 }}>
        <p>
          Meeting with {meeting.with},
          <br />
          {ev.location}
        </p>
        <div className="mt-btns">
          <button type="button" className="btn soft sm" onClick={() => openModal('reschedule', { eventId: ev.id })}>
            Reschedule
          </button>
          <button type="button" className={cx('btn sm', accepted ? 'ok' : 'accent')} onClick={accepted ? undefined : accept} aria-pressed={accepted}>
            {accepted ? (
              <>
                <Icon name="check" size={15} stroke={2.6} /> Accepted
              </>
            ) : (
              'Accept invite'
            )}
          </button>
        </div>
      </div>
    </Card>
  )
}
