import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../../components/Icon'
import { Card, CardHead, CountUp, Delta, Menu, Segmented } from '../../components/ui'
import { AreaChart, Donut, Gauge, MultiRing } from '../../components/Charts'
import { useApp } from '../../app/store'
import { cx } from '../../lib/format'
import { downloadCsv } from '../../lib/files'
import { useMoney } from '../pos/money'
import { change, pct, revenueSeries, reviewBands, topSources, total } from './data'

/* ============================================================
   Revenue overview — the wave chart (Phase 15: the salon's sales less refunds per salon day / month, from
   GET /reports/dashboard). The theme's "Target" line is gone: targets are monthly per stylist (the goals cards),
   not a daily series.
   ============================================================ */
export function RevenueCard({ d, revenue }) {
  const { t, i18n } = useTranslation()
  const money = useMoney()
  const [range, setRange] = useState('week')
  const lang = i18n.resolvedLanguage ?? 'en'
  const data = revenueSeries(revenue, range, lang)
  const sum = total(data.values)
  // Against the period before: only the week has its full previous period in the answer (the 7 days before it).
  const before = range === 'week' ? total(revenue.month.slice(16, 23).map((x) => Number(x.amount))) : null
  const delta = range === 'week' ? change(sum, before) : null
  const compact = new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 })
  const ranges = [
    { value: 'week', label: t('dashboard.revenue.week') },
    { value: 'month', label: t('dashboard.revenue.month') },
    { value: 'year', label: t('dashboard.revenue.year') },
  ]
  return (
    <Card className="rev-card" d={d}>
      <CardHead title={t('dashboard.revenue.title')} sub={t('dashboard.revenue.sub')}>
        <Segmented size="sm" items={ranges} value={range} onChange={setRange} label={t('dashboard.revenue.range')} />
      </CardHead>
      <div className="rev-sum rv" style={{ '--i': 1 }}>
        <div>
          <strong data-testid="revenue-total" data-value={sum}>
            <CountUp value={sum} format={(n) => money(n)} duration={1100} />
          </strong>
          <span>
            {delta === null ? null : <Delta value={delta} />} {t(`dashboard.revenue.${range}Sub`)}
          </span>
        </div>
      </div>
      <div className="rv" style={{ '--i': 2 }}>
        <AreaChart
          key={range}
          labels={data.labels}
          series={[{ name: t('dashboard.revenue.series'), values: data.values, color: 'var(--accent)', fill: true }]}
          height={238}
          format={(v) => money(v)}
          tickFormat={(v) => compact.format(v)}
          every={range === 'month' ? 5 : 1}
          zero
        />
      </div>
    </Card>
  )
}

/* ============================================================
   Lead sources — donut (Phase 15: the salon's leads this month by source, Phase 14's leads).
   ============================================================ */
const SRC_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)']

export function LeadSourcesCard({ d, leads }) {
  const { t, i18n } = useTranslation()
  const { go, toast } = useApp()
  const [active, setActive] = useState(null)
  const nf = new Intl.NumberFormat(i18n.resolvedLanguage ?? 'en')
  // Six colours: past five sources, the rest add up with "other" into one slice.
  const rows = topSources(leads.sources)
  const label = (name) => t(`leads.source.${name}`, { defaultValue: name })
  const sum = rows.reduce((s, x) => s + x.v, 0)
  const cur = active != null ? rows[active] : null
  return (
    <Card className="src-card" d={d}>
      <CardHead title={t('dashboard.leads.title')} sub={t('dashboard.leads.sub')}>
        <Menu
          items={[
            { label: t('dashboard.leads.open'), icon: 'users', run: () => go('deals') },
            {
              label: t('dashboard.leads.export'),
              icon: 'download',
              run: () => {
                downloadCsv(`lead-sources-${leads.month}`, rows, [
                  { label: 'Source', get: (s) => label(s.name) },
                  { label: 'Leads', get: (s) => s.v },
                  { label: 'Share %', get: (s) => s.share },
                ])
                toast({ title: t('dashboard.leads.exported'), icon: 'download' })
              },
            },
          ]}
        />
      </CardHead>
      {sum ? (
        <div className="src-body">
          <Donut data={rows} colors={SRC_COLORS} size={196} stroke={24} active={active} onActive={setActive}>
            <span key={cur?.name ?? 'all'} className="donut-txt">
              <small>{cur ? label(cur.name) : t('dashboard.leads.total')}</small>
              <strong>{cur ? nf.format(cur.v) : <CountUp value={sum} delay={300} />}</strong>
              <em>{cur ? `${cur.share}%` : t('dashboard.leads.thisMonth')}</em>
            </span>
          </Donut>
          <ul className="src-legend">
            {rows.map((s, i) => (
              <li key={s.name} className={cx(active === i && 'on', active != null && active !== i && 'dim')} onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)} style={{ '--i': i }}>
                <i className="sw" style={{ background: SRC_COLORS[i] }} />
                <span>{label(s.name)}</span>
                <b>{Math.round(s.share)}%</b>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="muted" style={{ padding: '0 20px 20px' }}>
          {t('dashboard.leads.empty')}
        </p>
      )}
    </Card>
  )
}

/* ============================================================
   Team targets — concentric rings (Phase 15: each stylist's sales before tax this month against their monthly
   target, from the staff report; up to four rings).
   ============================================================ */
const RING_COLORS = ['var(--accent)', 'var(--green)', 'var(--amber)', 'var(--pink)']

export function TargetsCard({ d, goals }) {
  const { t } = useTranslation()
  const money = useMoney()
  const [active, setActive] = useState(null)
  const top = [...goals.staff].sort((a, b) => Number(b.target) - Number(a.target)).slice(0, 4)
  const items = top.map((g, i) => ({ id: g.staffId, label: g.name, value: Number(g.sales), goal: Number(g.target) || 1, color: RING_COLORS[i] }))
  return (
    <Card className="tg-card" d={d}>
      <CardHead title={t('dashboard.targets.title')} sub={t('dashboard.targets.sub')} />
      <div className="tg-body">
        <div className="tg-rings rv" style={{ '--i': 1 }}>
          <MultiRing items={items} size={178} stroke={15} gap={6} active={active} onActive={setActive} />
          <span className="tg-center">
            <strong>
              <CountUp value={active != null ? pct(top[active].attainment) : pct(goals.attainment)} format={(n) => `${Math.round(n)}%`} duration={600} />
            </strong>
            <small>{active != null ? top[active].name : t('dashboard.targets.salon')}</small>
          </span>
        </div>
        <ul className="tg-list">
          {top.map((g, i) => (
            <li key={g.staffId} className={cx(active === i && 'on', active != null && active !== i && 'dim')} onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)} style={{ '--i': i }}>
              <i className="sw" style={{ background: RING_COLORS[i] }} />
              <span>
                <small>{g.name}</small>
                <strong>
                  {money(g.sales)} <em>/ {money(g.target)}</em>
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
   Client satisfaction — gauge (Phase 15: the average review rating of the last 30 days, Phase 9's reviews). The
   theme's NPS chip is gone: no NPS is asked; the split is 4-5 stars, 3, 1-2.
   ============================================================ */
export function SatisfactionCard({ d, reviews }) {
  const { t, i18n } = useTranslation()
  const nf = new Intl.NumberFormat(i18n.resolvedLanguage ?? 'en')
  const b = reviewBands(reviews.byRating)
  const split = [
    { label: t('dashboard.reviews.good'), v: b.good, color: 'var(--green)' },
    { label: t('dashboard.reviews.mixed'), v: b.mixed, color: 'var(--amber)' },
    { label: t('dashboard.reviews.poor'), v: b.poor, color: 'var(--red)' },
  ]
  const avg = reviews.average ?? 0
  return (
    <Card className="cs-card" d={d}>
      <CardHead title={t('dashboard.reviews.title')} sub={t('dashboard.reviews.sub', { count: reviews.count, n: nf.format(reviews.count) })}>
        <span className="chip green">
          <Icon name="star" size={14} /> {t('dashboard.reviews.days')}
        </span>
      </CardHead>
      <div className="rv" style={{ '--i': 1 }}>
        <Gauge value={avg / 5} size={210} stroke={16}>
          <strong className="cs-score" data-testid="review-average">
            {reviews.average === null ? '—' : <CountUp value={avg} format={(n) => n.toFixed(1)} duration={1800} delay={400} />}
            <em>/5</em>
          </strong>
        </Gauge>
      </div>
      {reviews.count ? (
        <>
          <div className="cs-split rv" style={{ '--i': 2 }}>
            {split.map((s) => (
              <i key={s.label} style={{ flex: s.v, background: s.color }} data-tip={`${s.label} ${s.v}%`} />
            ))}
          </div>
          <ul className="cs-legend rv" style={{ '--i': 3 }}>
            {split.map((s) => (
              <li key={s.label}>
                <i className="sw" style={{ background: s.color }} />
                {s.label}
                <b>{s.v}%</b>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </Card>
  )
}
