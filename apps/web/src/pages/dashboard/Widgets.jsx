import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import Icon from '../../components/Icon'
import { Card, CardHead, Chip, CountUp, Empty, Menu, Priority, Progress, Ring } from '../../components/ui'
import { useApp } from '../../app/store'
import { useAuth } from '../../app/auth'
import { useServerNotifications } from '../../app/notifications'
import { useErrorText } from '../../auth/kit'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { uiZoom, useNow } from '../../lib/hooks'
import { useMoney } from '../pos/money'
import { THEME_PRIORITY } from '../tasks/data'
import { markAllRead, notesView } from './notes'
import { addDay, clampWeek, dateOf, hasGoalCards, pct, REFRESH_MS, STATUS_TONE, tasksDone, timeIn, WEEK_LIMIT, weekKey, weekPath } from './data'

/* ============================================================
   Notifications — swipe (or tap ⋯) to reveal actions. Phase 14: the server's notifications for me in this salon
   (the bell's list, app/notifications.ts), replacing the theme's in-memory demo list.
   ============================================================ */
function NoteItem({ n, open, onOpen, i, onRead }) {
  const { go } = useApp()
  const canSeeActivity = useAuth().can('settings.manage')
  const drag = useRef(null)
  const card = useRef(null)

  const markRead = () => {
    if (!n.read) onRead([n.id])
  }
  /* "/messages/<id>" → the page and its param, as the bell does */
  const openTarget = () => {
    markRead()
    // A notice without a link falls back to the Activity page only for those who may open it (settings.manage).
    const link = n.link ?? (canSeeActivity ? '/activity' : null)
    if (!link) return
    const [, page, ...rest] = link.split('/')
    if (page) go(page, rest.join('/') || undefined)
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
        <button type="button" onClick={markRead} aria-label="Mark as read" tabIndex={open ? 0 : -1}>
          <Icon name="check" size={17} />
        </button>
        <button type="button" onClick={openTarget} aria-label="Open" tabIndex={open ? 0 : -1}>
          <Icon name="external" size={16} />
        </button>
      </div>
      <div className="nt-card" ref={card} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="nt-top">
          <strong>
            {n.title}
            {n.read ? null : <i className="nt-dot" />}
          </strong>
          <Menu
            items={[
              { label: open ? 'Hide actions' : 'Show actions', icon: 'sliders', run: () => onOpen(open ? null : n.id) },
              { label: 'Open', icon: 'external', run: openTarget },
              { label: 'Mark as read', icon: 'check', run: markRead },
            ]}
          />
        </div>
        {n.body ? <p className="nt-sub">{n.body}</p> : null}
      </div>
    </li>
  )
}

export function NotificationsCard({ d }) {
  const { toast } = useApp()
  const errorText = useErrorText()
  const bell = useServerNotifications()
  const [open, setOpen] = useState(null)
  const notifications = bell.items
  const list = notifications.slice(0, 3)
  const first = list[0]?.id

  /* demo the swipe once the card has landed */
  useEffect(() => {
    const t = window.setTimeout(() => setOpen((o) => o ?? first ?? null), 2600)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const readAll = () => void markAllRead(bell.readAll, toast, errorText)
  const view = notesView({ loading: bell.loading, error: bell.error, count: list.length })

  return (
    <Card className="notes-card" d={d}>
      <CardHead title="Notifications">
        <button type="button" className="link-btn" onClick={readAll} disabled={!bell.unread}>
          <Icon name="check" size={15} /> Mark all read
        </button>
      </CardHead>
      {view === 'loading' ? (
        <p className="muted" style={{ padding: '0 20px 20px' }} aria-busy="true">
          Loading…
        </p>
      ) : view === 'error' ? (
        <Empty icon="info" title="Couldn’t load notifications" body={<button type="button" className="link-btn" onClick={bell.retry}>Try again</button>} />
      ) : view === 'list' ? (
        <ul className="nt-list">
          {list.map((n, i) => (
            <NoteItem key={n.id} n={n} i={i} open={open === n.id} onOpen={setOpen} onRead={bell.read} />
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
   Today's appointments — the theme's assignments deck, one appointment per card (Phase 15). The salon's (or, for
   staff, the member's own) appointments today, not cancelled, by start time.
   ============================================================ */
export function AppointmentsCard({ d, data }) {
  const { t, i18n } = useTranslation()
  const { go } = useApp()
  const [idx, setIdx] = useState(0)
  const [dir, setDir] = useState(1)
  const a = data.appointments
  const items = a.items
  const n = items.length
  const cur = n ? ((idx % n) + n) % n : 0
  const flip = (step) => {
    setDir(step)
    setIdx((x) => x + step)
  }
  const x = items[cur]
  const lang = i18n.resolvedLanguage ?? 'en'
  const done = a.completed + a.noShow
  return (
    <Card className="assign-card" d={d}>
      <CardHead title={data.can.appointments === 'own' ? t('dashboard.today.mine') : t('dashboard.today.title')}>
        <button type="button" className="link-btn" onClick={() => go('calendar', data.today)}>
          <Icon name="calendar" size={15} /> {t('dashboard.today.open')}
        </button>
      </CardHead>
      {x ? (
        <div className="deck rv" style={{ '--i': 1 }}>
          {n > 2 ? <i className="deck-shadow two" /> : null}
          {n > 1 ? <i className="deck-shadow one" /> : null}
          <article key={`${x.id}-${idx}`} className={cx('as', (x.status === 'completed' || x.status === 'no_show') && 'done', dir > 0 ? 'in-r' : 'in-l')} data-appointment={x.refCode}>
            <div className="as-top">
              <span className="as-tags">
                <span className="hl">
                  {timeIn(x.startsAt, data.timezone, lang)} – {timeIn(x.endsAt, data.timezone, lang)}
                </span>
                <span>{x.refCode}</span>
              </span>
            </div>
            <div className="as-mid">
              <h4>{x.client ?? t('dashboard.today.walkIn')}</h4>
            </div>
            <div className="as-foot">
              <Chip tone={STATUS_TONE[x.status] ?? 'muted'} className="fill">
                {t(`dashboard.status.${x.status}`)}
              </Chip>
              <span className="as-who">{[x.services.join(', '), x.staff.join(', ')].filter(Boolean).join(' · ')}</span>
            </div>
          </article>
        </div>
      ) : (
        <Empty icon="calendar" title={t('dashboard.today.empty')} body={t('dashboard.today.emptyBody')} />
      )}
      {n > 1 ? (
        <div className="deck-nav rv" style={{ '--i': 2 }}>
          <button type="button" className="icon-btn sm" onClick={() => flip(-1)} aria-label={t('dashboard.today.previous')}>
            <Icon name="chevLeft" size={17} />
          </button>
          <span className="deck-dots">
            {items.slice(0, 12).map((y, i) => (
              <i key={y.id} className={i === cur ? 'on' : ''} />
            ))}
          </span>
          <button type="button" className="icon-btn sm" onClick={() => flip(1)} aria-label={t('dashboard.today.next')}>
            <Icon name="chevRight" size={17} />
          </button>
        </div>
      ) : null}
      <div className="as-sum rv" style={{ '--i': 3 }}>
        <div className="as-sum-top">
          <span>{t('dashboard.today.progress')}</span>
          <span data-testid="today-progress">{t('dashboard.today.doneOf', { done, count: a.booked })}</span>
        </div>
        <Progress value={a.booked ? (done / a.booked) * 100 : 0} />
        <div className="as-sum-top">
          <span>{t('dashboard.today.upcoming', { count: a.upcoming })}</span>
          <span>{t('dashboard.today.inSalon', { count: a.inSalon })}</span>
        </div>
      </div>
    </Card>
  )
}

/* ============================================================
   Calendar — the week strip and the chosen day's appointments (Phase 15: from the API, salon days, Monday first).
   ============================================================ */
export function CalendarCard({ d, data }) {
  const { t, i18n } = useTranslation()
  const { go } = useApp()
  const [week, setWeek] = useState(0)
  const [dir, setDir] = useState(0)
  const [sel, setSel] = useState(data.today)
  // Other weeks come from GET /reports/dashboard/week (this week is the dashboard's own).
  const other = useQuery({ queryKey: weekKey(week), queryFn: () => api(weekPath(week)), enabled: week !== 0, refetchInterval: REFRESH_MS })
  const w = week === 0 ? data.week : other.data?.week
  const failed = week !== 0 && !w && other.isError
  const lang = i18n.resolvedLanguage ?? 'en'
  const wd = new Intl.DateTimeFormat(lang, { weekday: 'short', timeZone: 'UTC' })
  const title = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(dateOf(w ? addDay(w.start, 3) : data.today))
  const day = w?.days.find((x) => x.date === sel)

  const step = (s) => {
    if (clampWeek(week + s) === week) return
    setDir(s)
    setWeek(week + s)
    setSel((cur) => addDay(cur, s * 7))
  }

  return (
    <Card className="cal-card" d={d}>
      <CardHead title={title}>
        {week !== 0 ? (
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setDir(-Math.sign(week))
              setWeek(0)
              setSel(data.today)
            }}
          >
            {t('dashboard.week.today')}
          </button>
        ) : null}
        <button type="button" className="cal-arrow" onClick={() => step(-1)} disabled={week <= -WEEK_LIMIT} aria-label={t('dashboard.week.previous')}>
          <Icon name="chevLeft" size={15} stroke={2.2} />
        </button>
        <button type="button" className="cal-arrow" onClick={() => step(1)} disabled={week >= WEEK_LIMIT} aria-label={t('dashboard.week.next')}>
          <Icon name="chevRight" size={15} stroke={2.2} />
        </button>
      </CardHead>

      {w ? (
        <div key={week} className={cx('week rv', dir > 0 && 'from-r', dir < 0 && 'from-l')} style={{ '--i': 1 }}>
          {w.days.map((x, i) => (
            <button key={x.date} type="button" className={cx('wd', sel === x.date && 'on', x.date === data.today && 'today')} onClick={() => setSel(x.date)} style={{ '--j': i }} aria-pressed={sel === x.date} data-count={x.count}>
              <small>{wd.format(dateOf(x.date))}</small>
              <strong>{Number(x.date.slice(8))}</strong>
              {x.count ? <i /> : null}
            </button>
          ))}
        </div>
      ) : failed ? (
        <p className="muted cal-error" style={{ padding: '0 20px' }} role="alert" data-testid="week-error">
          {t('dashboard.week.error')}{' '}
          <button type="button" className="link-btn" onClick={() => void other.refetch()}>
            {t('dashboard.retry')}
          </button>
        </p>
      ) : (
        <p className="muted" style={{ padding: '0 20px' }} aria-busy="true">
          {t('dashboard.loading')}
        </p>
      )}

      <div key={sel} className="agenda">
        {day?.items.length ? (
          day.items.map((e, i) => (
            <div key={e.id} className="ag" style={{ '--i': i }}>
              <div className="ag-time">
                <span>{timeIn(e.startsAt, data.timezone, lang)}</span>
                <i />
              </div>
              <div className="ag-row">
                <span className="ag-ic" style={{ '--tc': `var(--${STATUS_TONE[e.status] === 'muted' ? 'faint' : STATUS_TONE[e.status] ?? 'accent'})` }}>
                  <Icon name="calendar" size={18} />
                </span>
                <span className="ag-txt">
                  <strong>{e.client ?? t('dashboard.today.walkIn')}</strong>
                  <small>
                    {timeIn(e.startsAt, data.timezone, lang)} – {timeIn(e.endsAt, data.timezone, lang)} · {e.services.join(', ') || t(`dashboard.status.${e.status}`)}
                  </small>
                </span>
                <Menu icon="dotsV" items={[{ label: t('dashboard.week.openDay'), icon: 'calendar', run: () => go('calendar', sel) }]} />
              </div>
            </div>
          ))
        ) : (
          <div className="ag-empty">
            <span>
              <Icon name="sparkle" size={18} />
            </span>
            <p>
              <strong>{t('dashboard.week.empty')}</strong>
              {t('dashboard.week.emptyBody')}
            </p>
            <button type="button" className="btn sm soft" onClick={() => go('calendar', sel)}>
              <Icon name="calendar" size={14} stroke={2.4} /> {t('dashboard.week.openDay')}
            </button>
          </div>
        )}
        {day && day.count > day.items.length ? (
          <button type="button" className="ag-more" onClick={() => go('calendar', sel)}>
            {t('dashboard.week.more', { count: day.count - day.items.length })} <Icon name="arrowRight" size={14} />
          </button>
        ) : null}
      </div>
    </Card>
  )
}

/* ============================================================
   Today tasks — my tasks (Phase 14's GET /tasks?mine=true): due today in the salon's day, and overdue ones.
   ============================================================ */
export function TodayTasks({ d, tasks, timezone }) {
  const { t, i18n } = useTranslation()
  const { go, toast } = useApp()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const lang = i18n.resolvedLanguage ?? 'en'
  const setStatus = useMutation({
    mutationFn: ({ task, status }) => api(`/tasks/${task.id}`, { method: 'PATCH', body: { status } }),
    onSuccess: (_, { task, status }) => {
      if (status === 'done') toast({ title: t('dashboard.tasks.completed'), body: task.title, icon: 'checkCircle' })
    },
    onError: (err) => toast({ title: t('dashboard.tasks.failed'), body: errorText(err), icon: 'info', tone: 'danger' }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['tasks'] }),
  })
  const list = tasks.list.slice(0, 6)
  const now = useNow(60_000)
  return (
    <Card className="tasks-card" d={d}>
      <header className="card-head rv tk-head">
        <div className="tk-title">
          <h3>{t('dashboard.tasks.title')}</h3>
        </div>
        <div className="card-actions">
          <button type="button" className="link-btn" onClick={() => go('tasks')}>
            <Icon name="arrowUpRight" size={15} /> {t('dashboard.tasks.all')}
          </button>
        </div>
      </header>
      {tasks.loading ? (
        <p className="muted" style={{ padding: '0 20px 20px' }} aria-busy="true">
          {t('dashboard.loading')}
        </p>
      ) : tasks.error ? (
        <Empty icon="info" title={t('dashboard.tasks.error')} body={<button type="button" className="link-btn" onClick={tasks.retry}>{t('dashboard.retry')}</button>} />
      ) : !list.length ? (
        <Empty icon="checkCircle" title={t('dashboard.tasks.empty')} body={t('dashboard.tasks.emptyBody')} action={<button type="button" className="btn sm accent" onClick={() => go('tasks')}>{t('dashboard.tasks.open')}</button>} />
      ) : (
        <ul className="tk-list editing">
          {list.map((x, i) => {
            const done = x.status === 'done'
            const late = !done && x.dueAt && Date.parse(x.dueAt) < now
            return (
              <li key={x.id} className={cx('tk', done && 'done')} style={{ '--i': i }} onClick={() => go('tasks', x.id)} data-task={x.id}>
                <button
                  type="button"
                  className={cx('check', done && 'on')}
                  onClick={(e) => {
                    e.stopPropagation()
                    setStatus.mutate({ task: x, status: done ? 'todo' : 'done' })
                  }}
                  aria-label={done ? t('dashboard.tasks.reopen', { title: x.title }) : t('dashboard.tasks.complete', { title: x.title })}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="m3.6 8.3 2.8 2.8 6-6.2" />
                  </svg>
                </button>
                <div className="tk-name">
                  <strong>{x.title}</strong>
                  <small>{x.clientName ?? x.leadName ?? ''}</small>
                </div>
                <div className="tk-dur">
                  <small>{late ? t('dashboard.tasks.overdue') : t('dashboard.tasks.due')}</small>
                  <strong>{x.dueAt ? new Intl.DateTimeFormat(lang, { ...(late ? { day: 'numeric', month: 'short' } : {}), hour: 'numeric', minute: '2-digit', timeZone: timezone }).format(new Date(x.dueAt)) : '—'}</strong>
                </div>
                <div className="tk-prog">
                  <Priority value={THEME_PRIORITY[x.priority]} />
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}

/* ============================================================
   Goal rings (the two small cards): this month's sales target (the stylists' targets, shown to those who see money)
   and my tasks done today. A card with no goal behind it is not drawn.
   ============================================================ */
export function GoalCards({ d, data, tasks }) {
  const { t } = useTranslation()
  const { go } = useApp()
  const money = useMoney()
  const cards = []
  if (data.goals) {
    cards.push({
      id: 'sales',
      tone: 'accent',
      pct: pct(data.goals.attainment),
      eyebrow: t('dashboard.goals.salesEyebrow'),
      title: t('dashboard.goals.sales'),
      line1: t('dashboard.goals.salesSoFar', { amount: money(data.goals.sales) }),
      line2: t('dashboard.goals.salesTarget', { amount: money(data.goals.target) }),
      to: 'analytics',
      action: t('dashboard.goals.report'),
    })
  }
  const done = tasksDone(tasks.today)
  if (hasGoalCards(null, tasks)) {
    cards.push({
      id: 'tasks',
      tone: 'green',
      pct: pct(done.fraction),
      eyebrow: t('dashboard.goals.tasksEyebrow'),
      title: t('dashboard.goals.tasks'),
      line1: t('dashboard.goals.tasksDone', { done: done.done, count: done.of }),
      line2: '',
      to: 'tasks',
      action: t('dashboard.goals.openTasks'),
    })
  }
  if (!cards.length) return null
  return (
    <div className="goals" style={cards.length === 1 ? { gridTemplateColumns: '1fr' } : undefined}>
      {cards.map((g, i) => (
        <Card key={g.id} className={cx('goal', g.tone)} d={d + i * 70} data-goal={g.id}>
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
              {g.line2 ? (
                <>
                  <br />
                  {g.line2}
                </>
              ) : null}
            </p>
            <button type="button" className="btn accent sm" onClick={() => go(g.to)}>
              {g.action}
            </button>
          </div>
        </Card>
      ))}
    </div>
  )
}
