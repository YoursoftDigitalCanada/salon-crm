import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInfiniteQuery } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { Avatar, Card, CardHead, CountUp, Empty, PageHead, Progress, SearchInput, Segmented } from '../components/ui'
import { Bars, MultiRing } from '../components/Charts'
import { useApp } from '../app/store'
import { useServerNotifications } from '../app/notifications'
import { api } from '../lib/api'
import { DAYS_LONG, ago, cx, dateLong, hueOf, sameDay, sum } from '../lib/format'
import { useNow } from '../lib/hooks'
import { downloadCsv } from '../lib/files'
import { ACTIVITY_STEP, activityQuery } from './activity/data'
import '../styles/pages/activity.css'

/* The theme's Activity page on GET /activity (Phase 14): the salon's audit trail as deal / contact / email / task /
   system events, newest first, a page at a time, filtered by type and text on the server. The side cards summarise
   what has been loaded for today. "Mark all read" clears the bell (GET/POST /notifications, app/notifications.ts). */

const TYPES = [
  { value: 'deal', icon: 'board', color: 'var(--green)' },
  { value: 'contact', icon: 'user', color: 'var(--accent)' },
  { value: 'task', icon: 'note', color: 'var(--amber)' },
  { value: 'email', icon: 'mail', color: 'var(--blue)' },
  { value: 'system', icon: 'bolt', color: 'var(--pink)' },
]
const TYPE = Object.fromEntries(TYPES.map((t) => [t.value, t]))
const STEP = ACTIVITY_STEP
const HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]
const hourLabel = (h) => `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`

export default function Activity() {
  const { t } = useTranslation()
  const { toast } = useApp()
  const bell = useServerNotifications()
  const now = useNow(15000)
  const [type, setType] = useState('all')
  const [q, setQ] = useState('')
  const [term, setTerm] = useState('')
  useEffect(() => {
    const id = window.setTimeout(() => setTerm(q), 300)
    return () => window.clearTimeout(id)
  }, [q])

  const feed = useInfiniteQuery({
    queryKey: ['activity', 'feed', type, term],
    queryFn: ({ pageParam }) => api(activityQuery({ type, q: term }, pageParam)),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  })
  const items = useMemo(() => (feed.data?.pages ?? []).flatMap((p) => p.data).map((a) => ({ ...a, time: Date.parse(a.at) })), [feed.data])

  const dayLabel = (ts) => {
    const d = new Date(ts)
    if (sameDay(d, new Date(now))) return t('activity.today')
    if (sameDay(d, new Date(now - 86400000))) return t('activity.yesterday')
    return `${DAYS_LONG[d.getDay()]}, ${dateLong(ts)}`
  }
  const groups = []
  items.forEach((a) => {
    const label = dayLabel(a.time)
    const g = groups[groups.length - 1]
    if (g && g.label === label) g.items.push(a)
    else groups.push({ label, items: [a] })
  })

  /* ---------- today (from what is loaded) ---------- */
  const today = items.filter((a) => sameDay(new Date(a.time), new Date(now)))
  const byType = Object.fromEntries(TYPES.map((x) => [x.value, today.filter((a) => a.type === x.value).length]))
  const rings = [
    { label: t('activity.ring.deals'), value: byType.deal, goal: 4, color: 'var(--green)' },
    { label: t('activity.ring.clients'), value: byType.email + byType.contact, goal: 8, color: 'var(--blue)' },
    { label: t('activity.ring.tasks'), value: byType.task, goal: 5, color: 'var(--amber)' },
  ]
  const [ring, setRing] = useState(null)
  const hourNow = new Date(now).getHours()
  const hourly = HOURS.map((h) => ({ label: hourLabel(h), v: today.filter((a) => new Date(a.time).getHours() === h).length }))
  const hlHour = Math.max(0, HOURS.indexOf(Math.min(19, Math.max(8, hourNow))))
  const people = Object.values(
    items.reduce((acc, a) => {
      /* Phase 16: support acting as a member isn't that member's own activity */
      if (a.who && !a.who.support) acc[a.who.id] = { id: a.who.id, name: a.who.name, actions: (acc[a.who.id]?.actions ?? 0) + 1 }
      return acc
    }, {}),
  )
    .sort((a, b) => b.actions - a.actions)
    .slice(0, 5)
  const topActions = people[0]?.actions || 1

  const markAll = () => {
    bell.read()
    toast({ title: t('activity.caughtUp'), body: t('activity.markedRead', { count: bell.unread }), icon: 'checkCircle' })
  }
  const exportFeed = () => {
    downloadCsv(`salon-activity-${new Date(now).toISOString().slice(0, 10)}`, items, [
      { label: t('activity.col.when'), get: (a) => a.at.replace('T', ' ').slice(0, 16) },
      { label: t('activity.col.type'), get: (a) => t(`activity.type.${a.type}`) },
      { label: t('activity.col.title'), get: (a) => a.title },
      { label: t('activity.col.details'), get: (a) => a.body },
      { label: t('activity.col.by'), get: (a) => a.who?.name ?? t('activity.automation') },
    ])
    toast({ title: t('activity.exported'), body: t('activity.exportedBody', { count: items.length }), icon: 'download' })
  }
  const filters = [{ value: 'all', label: t('activity.type.all') }, ...TYPES.map((x) => ({ value: x.value, label: t(`activity.type.${x.value}`) }))]

  return (
    <div className="activity">
      <PageHead title={t('activity.title')} sub={t('activity.sub')}>
        <button type="button" className="btn outline" onClick={exportFeed} disabled={!items.length}>
          <Icon name="download" size={17} /> {t('activity.export')}
        </button>
        <button type="button" className="btn accent" onClick={markAll} disabled={!bell.unread}>
          <Icon name="checkCircle" size={17} /> {t('activity.markAll')}
          {bell.unread ? ` (${bell.unread})` : ''}
        </button>
      </PageHead>

      <div className="ac-layout">
        <Card className="ac-feed" d={140}>
          <CardHead title={t('activity.timeline')} sub={t('activity.events', { count: items.length })} />

          <div className="ac-tools rv" style={{ '--i': 1 }}>
            <SearchInput value={q} onChange={setQ} placeholder={t('activity.search')} />
            <div className="ac-filter">
              <Segmented size="sm" items={filters} value={type} onChange={setType} label={t('activity.filterLabel')} />
            </div>
          </div>

          {feed.isError ? (
            <Empty
              icon="info"
              title={t('activity.loadFailed')}
              body={feed.error.message}
              action={
                <button type="button" className="btn outline" onClick={() => void feed.refetch()}>
                  {t('activity.retry')}
                </button>
              }
            />
          ) : feed.isPending ? (
            <div className="page-loader" aria-label={t('activity.loading')}>
              <span />
              <span />
              <span />
            </div>
          ) : groups.length ? (
            <div className="tl" key={`${type}-${term}`}>
              {groups.map((g) => (
                <section key={g.label} className="tl-group">
                  <h5 className="tl-day">
                    {g.label}
                    <em>{g.items.length}</em>
                  </h5>
                  <ul>
                    {g.items.map((a, i) => {
                      const look = TYPE[a.type] ?? TYPE.system
                      return (
                        <li key={a.id} className="tl-item" style={{ '--i': i, '--tc': look.color }}>
                          <span className={cx('tl-ic', a.tone)}>
                            <Icon name={a.icon} size={17} />
                          </span>
                          <div className="tl-body">
                            <div className="tl-top">
                              <strong>{a.title}</strong>
                              <time dateTime={a.at}>{ago(a.time, now)}</time>
                            </div>
                            {a.body ? <p>{a.body}</p> : null}
                            <div className="tl-meta">
                              {a.who ? (
                                <span className="tl-who">
                                  <Avatar name={a.who.name} hue={hueOf(a.who.id)} size={22} />
                                  {a.who.name}
                                </span>
                              ) : (
                                <span className="tl-who auto">
                                  <span className="tl-bot">
                                    <Icon name="bolt" size={12} stroke={2.2} />
                                  </span>
                                  {t('activity.automation')}
                                </span>
                              )}
                              <span className="tl-type">
                                <i style={{ background: look.color }} />
                                {t(`activity.type.${a.type}`)}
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
            <Empty icon="bell" title={t('activity.empty')} body={term ? t('activity.noMatch', { q: term }) : t('activity.emptyBody')} />
          )}

          {feed.hasNextPage ? (
            <button type="button" className="ac-more" disabled={feed.isFetchingNextPage} onClick={() => void feed.fetchNextPage()}>
              {t('activity.loadMore')} <Icon name="chevDown" size={16} />
            </button>
          ) : items.length > STEP ? (
            <p className="ac-end">{t('activity.end')}</p>
          ) : null}
        </Card>

        <aside className="ac-side">
          <Card className="ac-glance" d={220}>
            <CardHead title={t('activity.glance')} sub={t('activity.events', { count: today.length })} />
            <div className="gl-body">
              <div className="gl-rings rv" style={{ '--i': 1 }}>
                <MultiRing items={rings} size={150} stroke={12} gap={5} active={ring} onActive={setRing} />
                <span className="gl-center">
                  <strong>
                    <CountUp value={ring != null ? rings[ring].value : today.length} duration={600} />
                  </strong>
                  <small>{ring != null ? rings[ring].label : t('activity.eventsWord')}</small>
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
              {TYPES.map((x) => (
                <button key={x.value} type="button" className={cx('gl-type', type === x.value && 'on')} onClick={() => setType(type === x.value ? 'all' : x.value)} style={{ '--tc': x.color }}>
                  <Icon name={x.icon} size={15} />
                  <b>{byType[x.value]}</b>
                  <small>{t(`activity.type.${x.value}`)}</small>
                </button>
              ))}
            </div>
          </Card>

          <Card className="ac-hours" d={300}>
            <CardHead title={t('activity.byHour')} sub={t('activity.touches', { count: sum(hourly.map((h) => h.v)) })} />
            <div className="rv" style={{ '--i': 1 }}>
              <Bars data={hourly} height={150} highlight={hlHour} format={(v) => t('activity.events', { count: v })} />
            </div>
          </Card>

          <Card className="ac-top" d={380}>
            <CardHead title={t('activity.mostActive')} sub={t('activity.mostActiveSub')} />
            {people.length ? (
              <ol className="tp-list">
                {people.map((p, i) => (
                  <li key={p.id} style={{ '--i': i }}>
                    <span className="tp-rank">{i + 1}</span>
                    <Avatar name={p.name} hue={hueOf(p.id)} size={36} />
                    <div className="tp-main">
                      <div className="tp-top">
                        <strong>{p.name}</strong>
                        <b>
                          <CountUp value={p.actions} delay={500 + i * 80} />
                        </b>
                      </div>
                      <Progress value={(p.actions / topActions) * 100} color={i === 0 ? 'var(--accent)' : 'var(--accent-2)'} thin />
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <Empty icon="users" title={t('activity.nobodyYet')} />
            )}
          </Card>
        </aside>
      </div>
    </div>
  )
}
