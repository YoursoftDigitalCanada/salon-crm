import { useRef } from 'react'
import Icon from '../../components/Icon'
import Illustration from '../../components/Illustrations'
import { Card, CountUp, Delta, Ring } from '../../components/ui'
import { MiniBars, Sparkline } from '../../components/Charts'
import { useApp } from '../../app/store'
import { useLive } from '../../app/live'
import { KPIS } from '../../data/config'
import { DAYS_LONG, MONTHS_LONG, cx, num, usd } from '../../lib/format'

/* ---------------- Hero greeting ---------------- */
export function Hero() {
  const { user, team } = useApp()
  const { visitors, trail } = useLive()
  const online = team.filter((t) => t.online).length
  const now = new Date()
  const lines = [[`Hi, ${user.first}!`], ['What', 'are', 'your'], ['plans', 'for', 'today?']]
  let w = 0
  return (
    <section className="hero">
      <span className="hero-date rv" style={{ '--i': 0 }}>
        {DAYS_LONG[now.getDay()]}, {now.getDate()} {MONTHS_LONG[now.getMonth()]}
      </span>
      <h1 className="hero-title" aria-label={`Hi, ${user.first}! What are your plans for today?`}>
        {lines.map((line, li) => (
          <span key={li} className="hero-line" aria-hidden="true">
            {line.map((word) => {
              const i = w++
              return (
                <span key={word} className="word" style={{ '--i': i }}>
                  {word}
                </span>
              )
            })}
            {li === 0 ? (
              <span className="hero-bubbles">
                <span className="hero-bubble" data-tip={`${online} teammates online`}>
                  <Icon name="users" size={17} stroke={2} />
                </span>
                <span className="hero-bubble orbit" data-tip="Synced just now">
                  <i />
                </span>
              </span>
            ) : null}
          </span>
        ))}
      </h1>
      <p className="hero-sub rv" style={{ '--i': 6 }}>
        This workspace is designed to keep your pipeline, contacts and follow-ups in one calm place.
      </p>
      <div className="hero-live rv" style={{ '--i': 7 }}>
        <span className="live-dot" />
        <span>
          <CountUp value={visitors} duration={600} /> people on your site right now
        </span>
        <span className="hero-trail">
          <Sparkline values={trail} height={26} width={90} fill={false} />
        </span>
      </div>
    </section>
  )
}

/* ---------------- Board cards strip ---------------- */
export function Boards() {
  const { boards, go, openModal, removeBoard, toast } = useApp()
  const strip = useRef(null)
  const nudge = (dir) => strip.current?.scrollBy({ left: dir * 260, behavior: 'smooth' })
  return (
    <section className="boards-wrap">
      <div className="boards" ref={strip}>
        <Card as="button" type="button" className="board add" d={60} onClick={() => openModal('board')} aria-label="Add new board">
          <span className="board-plus">
            <Icon name="plus" size={20} stroke={2.6} />
          </span>
          <span className="board-add-txt">Add board</span>
        </Card>
        {boards.map((b, i) => (
          <Card
            key={b.id}
            as="article"
            className={cx('board', b.fresh && 'fresh')}
            d={140 + i * 90}
            role="button"
            tabIndex={0}
            onClick={() => go(b.to)}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), go(b.to))}
          >
            <div className="board-art rv" style={{ '--i': 0 }}>
              <Illustration name={b.art} />
            </div>
            <h4 className="rv" style={{ '--i': 1 }}>
              {b.title}
            </h4>
            <p className="rv" style={{ '--i': 2 }}>
              {b.sub}
            </p>
            <span className="board-go" aria-hidden="true">
              <Icon name="arrowUpRight" size={16} stroke={2.2} />
            </span>
            {b.fresh ? (
              <button
                type="button"
                className="board-x"
                aria-label={`Remove ${b.title}`}
                onClick={(e) => {
                  e.stopPropagation()
                  removeBoard(b.id)
                  toast({ title: 'Board removed', body: b.title, icon: 'trash' })
                }}
              >
                <Icon name="close" size={14} stroke={2.4} />
              </button>
            ) : null}
          </Card>
        ))}
      </div>
      <div className="boards-nav">
        <button type="button" className="icon-btn sm" onClick={() => nudge(-1)} aria-label="Scroll boards left">
          <Icon name="chevLeft" size={18} />
        </button>
        <button type="button" className="icon-btn sm" onClick={() => nudge(1)} aria-label="Scroll boards right">
          <Icon name="chevRight" size={18} />
        </button>
      </div>
    </section>
  )
}

/* ---------------- KPI tiles ---------------- */
const KPI_STYLE = {
  revenue: { color: 'var(--accent)', graph: 'spark', fmt: (n) => usd(n) },
  leads: { color: 'var(--green)', graph: 'bars', fmt: (n) => num(Math.round(n)) },
  won: { color: 'var(--amber)', graph: 'spark', fmt: (n) => num(Math.round(n)) },
  rate: { color: 'var(--pink)', graph: 'ring', fmt: (n) => `${n.toFixed(1)}%` },
}
const KPI_TO = { revenue: 'analytics', leads: 'contacts', won: 'deals', rate: 'analytics' }

export function KpiRow() {
  const { kpi } = useLive()
  const { go } = useApp()
  return (
    <section className="kpis">
      {KPIS.map((k, i) => {
        const s = KPI_STYLE[k.id]
        return (
          <Card key={k.id} as="button" type="button" className={cx('kpi', `kpi-${k.id}`)} d={260 + i * 70} onClick={() => go(KPI_TO[k.id])} style={{ '--kc': s.color }}>
            <div className="kpi-main">
              <span className="kpi-label rv" style={{ '--i': 0 }}>
                <span className="kpi-ic">
                  <Icon name={k.icon} size={17} stroke={2} />
                </span>
                {k.label}
              </span>
              <strong className="kpi-val rv" style={{ '--i': 1 }}>
                <CountUp value={kpi[k.id]} format={s.fmt} delay={i * 90} duration={1600} />
              </strong>
              <span className="kpi-foot rv" style={{ '--i': 2 }}>
                <Delta value={k.delta} />
                <small>vs last month</small>
              </span>
            </div>
            <div className="kpi-graph">
              {s.graph === 'spark' ? <Sparkline values={k.spark} color={s.color} height={58} /> : null}
              {s.graph === 'bars' ? <MiniBars values={k.spark} color={s.color} height={52} /> : null}
              {s.graph === 'ring' ? (
                <Ring value={kpi[k.id] / 100} size={66} stroke={8} color={s.color}>
                  <Icon name="target" size={20} style={{ color: s.color }} />
                </Ring>
              ) : null}
            </div>
          </Card>
        )
      })}
    </section>
  )
}
