import { useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { Card, CardHead, CountUp, Delta, PageHead, Segmented } from '../components/ui'
import { AreaChart, Bars, Donut, Funnel, Heatmap, Sparkline } from '../components/Charts'
import { useApp } from '../app/store'
import { FUNNEL, HEATMAP, REVENUE } from '../data/seed'
import { compact, cx, num, sum, usd } from '../lib/format'
import { downloadCsv } from '../lib/files'
import { Leaderboard, Locked, ProChip } from './analytics/Parts'
import '../styles/pages/analytics.css'

const RANGES = [
  { value: '7d', label: '7D' },
  { value: '30d', label: '30D' },
  { value: '12m', label: '12M' },
]
const KEY = { '7d': 'week', '30d': 'month', '12m': 'year' }
const RANGE_LABEL = { '7d': 'last 7 days', '30d': 'last 30 days', '12m': 'last 12 months' }

/* headline numbers per range */
const STATS = {
  '7d': { won: 9, size: 8420, rate: 61.8, deltas: [6.8, 12.5, -2.4, 1.6], wonSpark: [1, 2, 1, 2, 1, 0, 2], sizeSpark: [8.9, 8.1, 8.6, 8.2, 8.8, 8.3, 8.4], rateSpark: [60, 61, 59, 62, 61, 63, 61.8] },
  '30d': { won: 28, size: 9860, rate: 63.4, deltas: [12.4, 8.2, 3.1, -1.3], wonSpark: [3, 4, 2, 5, 4, 6, 4], sizeSpark: [9.1, 9.4, 9.2, 9.8, 9.5, 10.1, 9.9], rateSpark: [65, 64, 66, 63, 64, 62, 63.4] },
  '12m': { won: 86, size: 10240, rate: 64.2, deltas: [18.2, 14.6, 5.4, 2.2], wonSpark: [5, 6, 6, 7, 8, 7, 8, 9, 7, 9, 10, 4], sizeSpark: [8.2, 8.6, 8.4, 9.1, 9.4, 9.2, 9.8, 10.1, 9.9, 10.4, 10.2, 10.6], rateSpark: [60, 61, 62, 61, 63, 62, 64, 63, 65, 64, 64, 64.2] },
}

/* next six months, in $k */
const FORECAST = {
  labels: ['Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May'],
  best: [318, 336, 355, 376, 398, 424],
  weighted: [306, 320, 336, 352, 370, 391],
  commit: [296, 305, 316, 327, 339, 352],
}

const HOURS = ['8a', '9a', '10a', '11a', '12p', '1p', '2p', '3p', '4p', '5p', '6p', '7p']
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const IND_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)']
const k$ = (v) => `$${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10}k`

export default function Analytics() {
  const { premium, deals, team, companyOf, openModal, toast } = useApp()
  const [range, setRange] = useState('30d')
  const [hideTarget, setHideTarget] = useState(false)
  const [ind, setInd] = useState(null)
  const data = REVENUE[KEY[range]]
  const st = STATS[range]
  const revenue = sum(data.revenue) * 1000
  const hit = Math.round((sum(data.revenue) / sum(data.target)) * 100)
  const best = data.labels[data.revenue.indexOf(Math.max(...data.revenue))]

  const kpis = [
    { id: 'rev', label: 'Revenue', value: revenue, fmt: (n) => usd(n), icon: 'dollar', color: 'var(--accent)', spark: data.revenue, delta: st.deltas[0] },
    { id: 'won', label: 'Deals won', value: st.won, fmt: (n) => num(Math.round(n)), icon: 'trophy', color: 'var(--green)', spark: st.wonSpark, delta: st.deltas[1] },
    { id: 'size', label: 'Avg deal size', value: st.size, fmt: (n) => usd(n), icon: 'briefcase', color: 'var(--amber)', spark: st.sizeSpark, delta: st.deltas[2] },
    { id: 'rate', label: 'Win rate', value: st.rate, fmt: (n) => `${n.toFixed(1)}%`, icon: 'target', color: 'var(--pink)', spark: st.rateSpark, delta: st.deltas[3] },
  ]

  /* pipeline value by industry, from live deals */
  const industries = useMemo(() => {
    const m = {}
    deals
      .filter((d) => d.stage !== 'lost')
      .forEach((d) => {
        const k = companyOf(d.company).industry || 'Other'
        m[k] = (m[k] ?? 0) + d.value
      })
    const all = Object.entries(m)
      .map(([name, v]) => ({ name, v }))
      .sort((a, b) => b.v - a.v)
    const top = all.slice(0, 5)
    const rest = sum(all.slice(5).map((x) => x.v))
    return rest ? [...top, { name: 'Other', v: rest }] : top
  }, [deals, companyOf])
  const indTotal = sum(industries.map((x) => x.v))

  const reps = team.map((t) => ({ label: t.id === 'me' ? 'You' : t.name.split(' ')[0], v: Math.round(t.won / 1000) }))
  const topRep = reps.reduce((bi, r, i) => (r.v > reps[bi].v ? i : bi), 0)

  const exportReport = () => {
    downloadCsv(
      `planora-revenue-${range}`,
      data.labels.map((label, i) => ({ label, rev: data.revenue[i], target: data.target[i] })),
      [
        { label: 'Period', get: (r) => r.label },
        { label: 'Revenue ($k)', get: (r) => r.rev },
        { label: 'Target ($k)', get: (r) => r.target },
        { label: 'Attainment %', get: (r) => Math.round((r.rev / r.target) * 100) },
      ],
    )
    toast({ title: 'Report exported', body: `Revenue for the ${RANGE_LABEL[range]} saved as CSV`, icon: 'download' })
  }

  const series = [
    { name: 'Revenue', values: data.revenue, color: 'var(--accent)', fill: true },
    ...(hideTarget ? [] : [{ name: 'Target', values: data.target, color: 'var(--green)', dashed: true }]),
  ]
  const forecastSeries = [
    { name: 'Best case', values: FORECAST.best, color: 'var(--accent-2)', fill: true },
    { name: 'Weighted', values: FORECAST.weighted, color: 'var(--accent)' },
    { name: 'Committed', values: FORECAST.commit, color: 'var(--green)', dashed: true },
  ]

  return (
    <div className="analytics">
      <PageHead title="Analytics" eyebrow="Insights" sub="How revenue, conversion and your team are trending — and where the next quarter is heading.">
        <Segmented items={RANGES} value={range} onChange={setRange} label="Date range" />
        <button type="button" className="btn outline" onClick={exportReport}>
          <Icon name="download" size={17} /> Export report
        </button>
        {!premium ? (
          <button type="button" className="btn accent" onClick={() => openModal('upgrade')}>
            <Icon name="crown" size={17} /> Go Pro
          </button>
        ) : null}
      </PageHead>

      <div className="an-kpis">
        {kpis.map((k, i) => (
          <Card key={k.id} className="an-kpi" d={140 + i * 80} style={{ '--kc': k.color }}>
            <div className="an-kpi-top rv" style={{ '--i': 0 }}>
              <span className="an-kpi-ic">
                <Icon name={k.icon} size={17} stroke={2} />
              </span>
              <span>{k.label}</span>
              <Delta value={k.delta} />
            </div>
            <strong className="an-kpi-val rv" style={{ '--i': 1 }}>
              <CountUp value={k.value} format={k.fmt} duration={1200} />
            </strong>
            <div className="an-kpi-spark" key={range}>
              <Sparkline values={k.spark} color={k.color} height={46} />
            </div>
            <small className="rv" style={{ '--i': 2 }}>
              {RANGE_LABEL[range]}
            </small>
          </Card>
        ))}
      </div>

      <div className="an-row r1">
        <Card className="an-rev" d={460}>
          <CardHead title="Revenue vs target" sub={`Closed revenue, ${RANGE_LABEL[range]}`}>
            <div className="legend">
              <span>
                <i className="sw" style={{ background: 'var(--accent)' }} /> Revenue
              </span>
              <button type="button" className={hideTarget ? 'off' : ''} onClick={() => setHideTarget((h) => !h)} aria-pressed={!hideTarget}>
                <i className="sw dash" style={{ color: 'var(--green)' }} /> Target
              </button>
            </div>
          </CardHead>
          <div className="an-rev-sum rv" style={{ '--i': 1 }}>
            <div>
              <small>Total</small>
              <strong>
                <CountUp value={revenue} format={(n) => compact(n)} duration={900} />
              </strong>
            </div>
            <div>
              <small>Target hit</small>
              <strong className={hit >= 100 ? 'good' : ''}>
                <CountUp value={hit} format={(n) => `${Math.round(n)}%`} duration={900} />
              </strong>
            </div>
            <div>
              <small>Best period</small>
              <strong>{best}</strong>
            </div>
            <div>
              <small>Average</small>
              <strong>{k$(sum(data.revenue) / data.revenue.length)}</strong>
            </div>
          </div>
          <div className="rv" style={{ '--i': 2 }}>
            <AreaChart key={`${range}-${hideTarget}`} labels={data.labels} series={series} height={260} format={k$} every={range === '30d' ? 5 : 1} />
          </div>
        </Card>

        <Card className="an-funnel" d={540}>
          <CardHead title="Conversion funnel" sub="Visitors to closed-won, this quarter">
            <span className="chip green sm">
              {((FUNNEL[FUNNEL.length - 1].v / FUNNEL[0].v) * 100).toFixed(2)}% overall
            </span>
          </CardHead>
          <Funnel data={FUNNEL} />
          <p className="an-note rv" style={{ '--i': 6 }}>
            <Icon name="sparkle" size={14} />
            <span>
              Biggest drop: <b>Qualified → Proposal</b>. Faster demos could lift it.
            </span>
          </p>
        </Card>
      </div>

      <div className="an-row r2">
        <Card className="an-forecast" d={620}>
          <CardHead title="Revenue forecast" sub="Next six months, from your weighted pipeline">
            <ProChip premium={premium} />
          </CardHead>
          <Locked locked={!premium} title="Forecasting is a Pro feature" body="See best-case, weighted and committed revenue for the next two quarters.">
            <div className="fc-sum">
              <div>
                <small>Committed</small>
                <strong>{compact(sum(FORECAST.commit) * 1000)}</strong>
              </div>
              <div>
                <small>Weighted</small>
                <strong className="acc">{compact(sum(FORECAST.weighted) * 1000)}</strong>
              </div>
              <div>
                <small>Best case</small>
                <strong>{compact(sum(FORECAST.best) * 1000)}</strong>
              </div>
            </div>
            <AreaChart key={`fc-${premium}`} labels={FORECAST.labels} series={forecastSeries} height={220} format={k$} />
            <div className="legend fc-legend">
              {forecastSeries.map((s) => (
                <span key={s.name}>
                  <i className={cx('sw', s.dashed && 'dash')} style={s.dashed ? { color: s.color } : { background: s.color }} /> {s.name}
                </span>
              ))}
            </div>
          </Locked>
        </Card>

        <Card className="an-ind" d={700}>
          <CardHead title="Pipeline by industry" sub="Open and won deal value" />
          <div className="ind-body">
            <Donut data={industries} colors={IND_COLORS} size={186} stroke={24} active={ind} onActive={setInd}>
              <span key={ind ?? 'all'} className="ind-center">
                <small>{ind != null ? industries[ind].name : 'Pipeline'}</small>
                <strong>{compact(ind != null ? industries[ind].v : indTotal)}</strong>
                <em>{ind != null ? `${Math.round((industries[ind].v / indTotal) * 100)}% of total` : `${industries.length} industries`}</em>
              </span>
            </Donut>
            <ul className="ind-legend">
              {industries.map((x, i) => (
                <li key={x.name} className={cx(ind === i && 'on', ind != null && ind !== i && 'dim')} onMouseEnter={() => setInd(i)} onMouseLeave={() => setInd(null)} style={{ '--i': i }}>
                  <i className="sw" style={{ background: IND_COLORS[i] }} />
                  <span>{x.name}</span>
                  <b>{compact(x.v)}</b>
                </li>
              ))}
            </ul>
          </div>
        </Card>
      </div>

      <div className="an-row r3">
        <Card className="an-reps" d={780}>
          <CardHead title="Closed won by rep" sub="This quarter, in $k" />
          <div className="rv" style={{ '--i': 1 }}>
            <Bars data={reps} height={268} highlight={topRep} format={(v) => `$${v}k`} />
          </div>
        </Card>

        <Card className="an-heat" d={860}>
          <CardHead title="When your team sells" sub="Calls, emails and meetings by hour">
            <ProChip premium={premium} />
          </CardHead>
          <Locked locked={!premium} title="Activity heatmaps are Pro" body="Find the hours your customers actually pick up the phone.">
            <Heatmap data={HEATMAP} rows={WEEKDAYS} cols={HOURS} label={(v) => `${v} activities`} />
            <div className="heat-scale">
              <span>Less</span>
              {[0.1, 0.3, 0.55, 0.8, 1].map((v) => (
                <i key={v} style={{ '--v': v }} />
              ))}
              <span>More</span>
            </div>
          </Locked>
        </Card>
      </div>

      <Card className="an-lb" d={940}>
        <CardHead title="Team leaderboard" sub="Ranked by quota attainment this quarter">
          <button type="button" className="link-btn" onClick={() => openModal('invite')}>
            <Icon name="userPlus" size={15} /> Invite
          </button>
        </CardHead>
        <Leaderboard team={team} />
      </Card>
    </div>
  )
}
