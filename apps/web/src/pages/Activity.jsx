import { useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { Avatar, Card, CardHead, Chip, CountUp, Empty, PageHead, Progress, SearchInput, Segmented } from '../components/ui'
import { Bars, MultiRing } from '../components/Charts'
import { useApp } from '../app/store'
import { DAYS_LONG, ago, cx, dateLong, sameDay, sum } from '../lib/format'
import { useNow } from '../lib/hooks'
import { downloadCsv } from '../lib/files'
import '../styles/pages/activity.css'

const TYPES = [
  { value: 'deal', label: 'Deals', icon: 'board', color: 'var(--green)' },
  { value: 'contact', label: 'Contacts', icon: 'user', color: 'var(--accent)' },
  { value: 'task', label: 'Tasks', icon: 'note', color: 'var(--amber)' },
  { value: 'email', label: 'Email', icon: 'mail', color: 'var(--blue)' },
  { value: 'system', label: 'System', icon: 'bolt', color: 'var(--pink)' },
]
const TYPE = Object.fromEntries(TYPES.map((t) => [t.value, t]))
const STEP = 10
const HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]
/* typical volume per hour, blended with what actually happened today */
const BASE_HOURLY = [3, 5, 8, 7, 4, 6, 9, 8, 6, 5, 3, 1]
const hourLabel = (h) => `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`

const dayLabel = (ts, now) => {
  const d = new Date(ts)
  const today = new Date(now)
  const yest = new Date(now - 86400000)
  if (sameDay(d, today)) return 'Today'
  if (sameDay(d, yest)) return 'Yesterday'
  return `${DAYS_LONG[d.getDay()]}, ${dateLong(ts)}`
}

export default function Activity() {
  const { activity, notifications, setNotifications, team, ownerOf, prefs, updatePrefs, toast, go } = useApp()
  const now = useNow(15000)
  const [type, setType] = useState('all')
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(STEP)

  const term = q.trim().toLowerCase()
  const searched = useMemo(() => activity.filter((a) => !term || `${a.title} ${a.body}`.toLowerCase().includes(term)), [activity, term])
  const counts = useMemo(() => Object.fromEntries(TYPES.map((t) => [t.value, searched.filter((a) => a.type === t.value).length])), [searched])
  const filtered = useMemo(() => searched.filter((a) => type === 'all' || a.type === type).sort((a, b) => b.time - a.time), [searched, type])
  const shown = filtered.slice(0, limit)

  const groups = []
  shown.forEach((a) => {
    const label = dayLabel(a.time, now)
    const g = groups[groups.length - 1]
    if (g && g.label === label) g.items.push(a)
    else groups.push({ label, items: [a] })
  })

  /* ---------- today ---------- */
  const today = activity.filter((a) => sameDay(new Date(a.time), new Date(now)))
  const byType = Object.fromEntries(TYPES.map((t) => [t.value, today.filter((a) => a.type === t.value).length]))
  const rings = [
    { label: 'Deals moved', value: byType.deal, goal: 4, color: 'var(--green)' },
    { label: 'Calls & emails', value: byType.email + byType.contact, goal: 8, color: 'var(--blue)' },
    { label: 'Tasks done', value: byType.task, goal: 5, color: 'var(--amber)' },
  ]
  const [ring, setRing] = useState(null)
  const hourNow = new Date(now).getHours()
  const hourly = HOURS.map((h, i) => ({
    label: hourLabel(h),
    v: (h <= hourNow ? BASE_HOURLY[i] : 0) + today.filter((a) => new Date(a.time).getHours() === h).length,
  }))
  const hlHour = Math.max(0, HOURS.indexOf(Math.min(19, Math.max(8, hourNow))))

  const performers = team
    .map((t) => ({ ...t, actions: t.calls + t.meetings + activity.filter((a) => a.who === t.id).length }))
    .sort((a, b) => b.actions - a.actions)
    .slice(0, 5)
  const topActions = performers[0]?.actions || 1

  const unread = notifications.filter((n) => n.unread).length
  const markAll = () => {
    setNotifications((l) => l.map((n) => ({ ...n, unread: false })))
    toast({ title: 'All caught up', body: `${unread} notification${unread === 1 ? '' : 's'} marked as read`, icon: 'checkCircle' })
  }
  const exportFeed = () => {
    downloadCsv(`planora-activity-${new Date(now).toISOString().slice(0, 10)}`, filtered, [
      { label: 'When', get: (a) => new Date(a.time).toISOString().replace('T', ' ').slice(0, 16) },
      { label: 'Type', get: (a) => TYPE[a.type]?.label ?? a.type },
      { label: 'Title', get: (a) => a.title },
      { label: 'Details', get: (a) => a.body },
      { label: 'By', get: (a) => (a.who ? ownerOf(a.who).name : 'Automation') },
    ])
    toast({ title: 'Activity exported', body: `${filtered.length} events saved as CSV`, icon: 'download' })
  }
  const pick = (setter) => (v) => {
    setter(v)
    setLimit(STEP)
  }

  const filters = [{ value: 'all', label: 'All', count: searched.length }, ...TYPES.map((t) => ({ value: t.value, label: t.label, count: counts[t.value] }))]

  return (
    <div className="activity">
      <PageHead title="Activity" sub="Everything that happened across your pipeline, inbox and team — as it happens.">
        <button type="button" className="btn outline" onClick={exportFeed}>
          <Icon name="download" size={17} /> Export
        </button>
        <button type="button" className="btn accent" onClick={markAll} disabled={!unread}>
          <Icon name="checkCircle" size={17} /> Mark all read{unread ? ` (${unread})` : ''}
        </button>
      </PageHead>

      <div className="ac-layout">
        <Card className="ac-feed" d={140}>
          <CardHead title="Timeline" sub={`${filtered.length} event${filtered.length === 1 ? '' : 's'}`}>
            <button
              type="button"
              className={cx('live-pill', prefs.live && 'on')}
              onClick={() => updatePrefs({ live: !prefs.live })}
              aria-pressed={prefs.live}
              data-tip={prefs.live ? 'Pause live updates' : 'Resume live updates'}
            >
              <i />
              {prefs.live ? 'Live' : 'Paused'}
              <Icon name={prefs.live ? 'pause' : 'play'} size={13} stroke={2.4} />
            </button>
          </CardHead>

          <div className="ac-tools rv" style={{ '--i': 1 }}>
            <SearchInput value={q} onChange={pick(setQ)} placeholder="Search activity…" />
            <div className="ac-filter">
              <Segmented size="sm" items={filters} value={type} onChange={pick(setType)} label="Filter activity" />
            </div>
          </div>

          {groups.length ? (
            <div className="tl" key={`${type}-${term}`}>
              {groups.map((g) => (
                <section key={g.label} className="tl-group">
                  <h5 className="tl-day">
                    {g.label}
                    <em>{g.items.length}</em>
                  </h5>
                  <ul>
                    {g.items.map((a, i) => {
                      const t = TYPE[a.type] ?? TYPE.system
                      const who = a.who ? ownerOf(a.who) : null
                      const fresh = a.fresh && now - a.time < 120000
                      return (
                        <li key={a.id} className={cx('tl-item', fresh && 'fresh')} style={{ '--i': i, '--tc': t.color }}>
                          <span className={cx('tl-ic', a.tone)}>
                            <Icon name={a.icon} size={17} />
                          </span>
                          <div className="tl-body">
                            <div className="tl-top">
                              <strong>{a.title}</strong>
                              {fresh ? <Chip tone="accent" className="sm tl-new">New</Chip> : null}
                              <time dateTime={new Date(a.time).toISOString()}>{ago(a.time, now)}</time>
                            </div>
                            <p>{a.body}</p>
                            <div className="tl-meta">
                              {who ? (
                                <span className="tl-who">
                                  <Avatar name={who.name} hue={who.hue} size={22} />
                                  {who.id === 'me' ? 'You' : who.name}
                                </span>
                              ) : (
                                <span className="tl-who auto">
                                  <span className="tl-bot">
                                    <Icon name="bolt" size={12} stroke={2.2} />
                                  </span>
                                  Automation
                                </span>
                              )}
                              <span className="tl-type">
                                <i style={{ background: t.color }} />
                                {t.label}
                              </span>
                            </div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              ))}
            </div>
          ) : (
            <Empty icon="bell" title="Nothing here yet" body={term ? `No activity matches “${q}”.` : 'New events will appear as they happen.'} />
          )}

          {filtered.length > limit ? (
            <button type="button" className="ac-more" onClick={() => setLimit((l) => l + STEP)}>
              Load {Math.min(STEP, filtered.length - limit)} more <Icon name="chevDown" size={16} />
            </button>
          ) : filtered.length > STEP ? (
            <p className="ac-end">You’ve reached the beginning ✨</p>
          ) : null}
        </Card>

        <aside className="ac-side">
          <Card className="ac-glance" d={220}>
            <CardHead title="Today at a glance" sub={`${today.length} events so far`} />
            <div className="gl-body">
              <div className="gl-rings rv" style={{ '--i': 1 }}>
                <MultiRing items={rings} size={150} stroke={12} gap={5} active={ring} onActive={setRing} />
                <span className="gl-center">
                  <strong>
                    <CountUp value={ring != null ? rings[ring].value : today.length} duration={600} />
                  </strong>
                  <small>{ring != null ? rings[ring].label : 'events'}</small>
                </span>
              </div>
              <ul className="gl-list">
                {rings.map((r, i) => (
                  <li key={r.label} className={cx(ring === i && 'on', ring != null && ring !== i && 'dim')} onMouseEnter={() => setRing(i)} onMouseLeave={() => setRing(null)} style={{ '--i': i }}>
                    <i className="sw" style={{ background: r.color }} />
                    <span>{r.label}</span>
                    <b>
                      {r.value}
                      <em>/{r.goal}</em>
                    </b>
                  </li>
                ))}
              </ul>
            </div>
            <div className="gl-types rv" style={{ '--i': 3 }}>
              {TYPES.map((t) => (
                <button key={t.value} type="button" className={cx('gl-type', type === t.value && 'on')} onClick={() => pick(setType)(type === t.value ? 'all' : t.value)} style={{ '--tc': t.color }}>
                  <Icon name={t.icon} size={15} />
                  <b>{byType[t.value]}</b>
                  <small>{t.label}</small>
                </button>
              ))}
            </div>
          </Card>

          <Card className="ac-hours" d={300}>
            <CardHead title="Activity by hour" sub={`Today · ${sum(hourly.map((h) => h.v))} touches`} />
            <div className="rv" style={{ '--i': 1 }}>
              <Bars data={hourly} height={150} highlight={hlHour} format={(v) => `${v} events`} />
            </div>
          </Card>

          <Card className="ac-top" d={380}>
            <CardHead title="Top performers" sub="Calls, meetings and updates">
              <button type="button" className="link-btn" onClick={() => go('analytics')}>
                Leaderboard <Icon name="arrowRight" size={14} />
              </button>
            </CardHead>
            <ol className="tp-list">
              {performers.map((p, i) => (
                <li key={p.id} style={{ '--i': i }}>
                  <span className="tp-rank">{i + 1}</span>
                  <Avatar name={p.name} hue={p.hue} size={36} online={p.online} />
                  <div className="tp-main">
                    <div className="tp-top">
                      <strong>{p.id === 'me' ? 'You' : p.name}</strong>
                      <b>
                        <CountUp value={p.actions} delay={500 + i * 80} />
                      </b>
                    </div>
                    <Progress value={(p.actions / topActions) * 100} color={i === 0 ? 'var(--accent)' : 'var(--accent-2)'} thin />
                  </div>
                </li>
              ))}
            </ol>
          </Card>
        </aside>
      </div>
    </div>
  )
}
