import { useState } from 'react'
import Icon from '../../components/Icon'
import { Card, CardHead, CountUp, Delta, Menu, Segmented } from '../../components/ui'
import { AreaChart, DivergingBars, Donut, Gauge, MultiRing } from '../../components/Charts'
import { useApp } from '../../app/store'
import { CSAT, LEAD_SOURCES, REVENUE, TEAM_GOALS, WIN_LOSS } from '../../data/config'
import { cx, num, sum } from '../../lib/format'
import { downloadCsv } from '../../lib/files'

const k$ = (v) => `$${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10}k`
const RANGES = [
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'year', label: 'Year' },
]
/* change vs the previous period: from the reports API in a later phase */
const DELTAS = { week: 0, month: 0, year: 0 }

/* ============================================================
   Revenue overview — the wave chart
   ============================================================ */
export function RevenueCard({ d }) {
  const [range, setRange] = useState('year')
  const [hide, setHide] = useState({})
  const data = REVENUE[range]
  const series = [
    { name: 'Revenue', values: data.revenue, color: 'var(--accent)', fill: true },
    { name: 'Target', values: data.target, color: 'var(--green)', dashed: true },
  ].filter((s) => !hide[s.name])
  const total = sum(data.revenue)
  const flip = (k) =>
    setHide((h) => {
      const next = { ...h, [k]: !h[k] }
      return next.Revenue && next.Target ? h : next
    })
  return (
    <Card className="rev-card" d={d}>
      <CardHead title="Revenue overview" sub="Closed revenue against your target">
        <Segmented size="sm" items={RANGES} value={range} onChange={setRange} label="Range" />
      </CardHead>
      <div className="rev-sum rv" style={{ '--i': 1 }}>
        <div>
          <strong>
            <CountUp value={total * 1000} format={(n) => `$${num(Math.round(n))}`} duration={1100} />
          </strong>
          <span>
            <Delta value={DELTAS[range]} /> vs previous {range}
          </span>
        </div>
        <div className="legend">
          <button type="button" className={hide.Revenue ? 'off' : ''} onClick={() => flip('Revenue')} aria-pressed={!hide.Revenue}>
            <i className="sw" style={{ background: 'var(--accent)' }} /> Revenue
          </button>
          <button type="button" className={hide.Target ? 'off' : ''} onClick={() => flip('Target')} aria-pressed={!hide.Target}>
            <i className="sw dash" style={{ color: 'var(--green)' }} /> Target
          </button>
        </div>
      </div>
      <div className="rv" style={{ '--i': 2 }}>
        <AreaChart key={`${range}-${Object.keys(hide).filter((k) => hide[k]).join()}`} labels={data.labels} series={series} height={238} format={k$} tickFormat={(v) => k$(v)} every={range === 'month' ? 5 : 1} />
      </div>
    </Card>
  )
}

/* ============================================================
   Lead sources — donut
   ============================================================ */
const SRC_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)']

export function LeadSourcesCard({ d }) {
  const { go, toast } = useApp()
  const [active, setActive] = useState(null)
  const total = sum(LEAD_SOURCES.map((s) => s.v))
  const cur = active != null ? LEAD_SOURCES[active] : null
  return (
    <Card className="src-card" d={d}>
      <CardHead title="Lead sources" sub="Where this month’s leads came from">
        <Menu
          items={[
            { label: 'View contacts', icon: 'users', run: () => go('contacts') },
            {
              label: 'Export CSV',
              icon: 'download',
              run: () => {
                downloadCsv('salon-lead-sources', LEAD_SOURCES, [
                  { label: 'Source', get: (s) => s.name },
                  { label: 'Leads', get: (s) => s.v },
                  { label: 'Share %', get: (s) => ((s.v / total) * 100).toFixed(1) },
                ])
                toast({ title: 'Lead sources exported', icon: 'download' })
              },
            },
          ]}
        />
      </CardHead>
      <div className="src-body">
        <Donut data={LEAD_SOURCES} colors={SRC_COLORS} size={196} stroke={24} active={active} onActive={setActive}>
          <span key={cur?.name ?? 'all'} className="donut-txt">
            <small>{cur ? cur.name : 'Total leads'}</small>
            <strong>{cur ? num(cur.v) : <CountUp value={total} delay={300} />}</strong>
            <em>{cur ? `${((cur.v / total) * 100).toFixed(1)}%` : 'this month'}</em>
          </span>
        </Donut>
        <ul className="src-legend">
          {LEAD_SOURCES.map((s, i) => (
            <li key={s.name} className={cx(active === i && 'on', active != null && active !== i && 'dim')} onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)} style={{ '--i': i }}>
              <i className="sw" style={{ background: SRC_COLORS[i] }} />
              <span>{s.name}</span>
              <b>{Math.round((s.v / total) * 100)}%</b>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  )
}

/* ============================================================
   Won vs lost — diverging (up and down) bars
   ============================================================ */
export function WinLossCard({ d }) {
  const won = sum(WIN_LOSS.map((m) => m.won))
  const lost = sum(WIN_LOSS.map((m) => m.lost))
  return (
    <Card className="wl-card" d={d}>
      <CardHead title="Won vs lost" sub="Revenue per month — up is won, down is lost">
        <div className="legend">
          <span>
            <i className="sw" style={{ background: 'var(--accent)' }} /> Won
          </span>
          <span>
            <i className="sw" style={{ background: 'var(--red)' }} /> Lost
          </span>
        </div>
      </CardHead>
      <div className="rv" style={{ '--i': 1 }}>
        <DivergingBars data={WIN_LOSS} height={210} format={(v) => `$${v}k`} />
      </div>
      <div className="wl-sum rv" style={{ '--i': 2 }}>
        <div>
          <small>Won</small>
          <strong className="up">
            <CountUp value={won} format={(n) => `$${Math.round(n)}k`} />
          </strong>
        </div>
        <div>
          <small>Lost</small>
          <strong className="down">
            <CountUp value={lost} format={(n) => `$${Math.round(n)}k`} />
          </strong>
        </div>
        <div>
          <small>Net</small>
          <strong>
            <CountUp value={won - lost} format={(n) => `$${Math.round(n)}k`} />
          </strong>
        </div>
        <div>
          <small>Win rate</small>
          <strong>
            <CountUp value={won + lost ? (won / (won + lost)) * 100 : 0} format={(n) => `${n.toFixed(1)}%`} />
          </strong>
        </div>
      </div>
    </Card>
  )
}

/* ============================================================
   Team targets — concentric rings
   ============================================================ */
export function TargetsCard({ d }) {
  const [active, setActive] = useState(null)
  // No goals set yet reads as 0%, not NaN.
  const avg = TEAM_GOALS.length ? Math.round((sum(TEAM_GOALS.map((g) => (g.goal ? g.value / g.goal : 0))) / TEAM_GOALS.length) * 100) : 0
  return (
    <Card className="tg-card" d={d}>
      <CardHead title="Team targets" sub="This month’s activity goals" />
      <div className="tg-body">
        <div className="tg-rings rv" style={{ '--i': 1 }}>
          <MultiRing items={TEAM_GOALS} size={178} stroke={15} gap={6} active={active} onActive={setActive} />
          <span className="tg-center">
            <strong>
              <CountUp value={active != null ? Math.round((TEAM_GOALS[active].value / TEAM_GOALS[active].goal) * 100) : avg} format={(n) => `${Math.round(n)}%`} duration={600} />
            </strong>
            <small>{active != null ? TEAM_GOALS[active].label : 'on track'}</small>
          </span>
        </div>
        <ul className="tg-list">
          {TEAM_GOALS.map((g, i) => (
            <li key={g.id} className={cx(active === i && 'on', active != null && active !== i && 'dim')} onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)} style={{ '--i': i }}>
              <i className="sw" style={{ background: g.color }} />
              <span>
                <small>{g.label}</small>
                <strong>
                  <CountUp value={g.value} delay={400 + i * 100} /> <em>/ {g.goal}</em>
                </strong>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  )
}

/* ============================================================
   Customer satisfaction — gauge
   ============================================================ */
export function SatisfactionCard({ d }) {
  return (
    <Card className="cs-card" d={d}>
      <CardHead title="Satisfaction" sub={`${num(CSAT.responses)} survey responses`}>
        <span className="chip green">
          <Icon name="smile" size={14} /> NPS {CSAT.nps}
        </span>
      </CardHead>
      <div className="rv" style={{ '--i': 1 }}>
        <Gauge value={CSAT.score / 5} size={210} stroke={16}>
          <strong className="cs-score">
            <CountUp value={CSAT.score} format={(n) => n.toFixed(1)} duration={1800} delay={400} />
            <em>/5</em>
          </strong>
        </Gauge>
      </div>
      <div className="cs-split rv" style={{ '--i': 2 }}>
        {CSAT.split.map((s) => (
          <i key={s.label} style={{ flex: s.v, background: s.color }} data-tip={`${s.label} ${s.v}%`} />
        ))}
      </div>
      <ul className="cs-legend rv" style={{ '--i': 3 }}>
        {CSAT.split.map((s) => (
          <li key={s.label}>
            <i className="sw" style={{ background: s.color }} />
            {s.label}
            <b>{s.v}%</b>
          </li>
        ))}
      </ul>
    </Card>
  )
}
