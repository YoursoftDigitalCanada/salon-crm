import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../../components/Icon'
import { Card, CardHead, CountUp, Delta } from '../../components/ui'
import { AreaChart, Bars, Donut, Funnel, Sparkline } from '../../components/Charts'
import { useAuth } from '../../app/auth'
import { cx } from '../../lib/format'
import { ExportMenu, Pending, StaffBoard } from './Parts'
import { useFmt, useReport } from './hooks'
import { amount, avgOf, change, clampIndex, daysIn, grainFor, groupDays, reportOn, revenueEmpty, revenueLine, salonLine } from './report'

const IND_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)']

/** The overview: the headline numbers, revenue against target, the lead funnel, the money's mix, and the team. */
export function Overview({ range, branchId }) {
  const { t } = useTranslation()
  const { hasModule } = useAuth()
  const f = useFmt()
  const params = { ...range, branchId }
  const on = (k) => reportOn(k, hasModule)
  const rev = useReport('revenue', params, on('revenue'))
  const ret = useReport('retention', params, on('retention'))
  const leads = useReport('leads', params, on('leads'))
  const staff = useReport('staff', params, on('staff'))
  const [hideTarget, setHideTarget] = useState(false)
  const [mix, setMix] = useState(null)
  const days = daysIn(range)
  const grain = grainFor(days)
  // Revenue excludes wallet top-ups and gift cards sold (the API's one definition). Against a target the chart draws the
  // before-tax revenue of the stylists who have a target (the target line's and "Target hit"'s scope), with the whole
  // salon's revenue before tax as its own line.
  const hasTarget = !!rev.data?.target
  const targetShown = hasTarget && !hideTarget
  const line = revenueLine(targetShown)
  const salon = salonLine(targetShown)
  const series = rev.data ? groupDays(rev.data.byDay, grain, ['revenue', 'revenueBeforeTax', 'targetAchieved', 'sales', 'target']) : []
  const label = (k) => (grain === 'month' ? f.month(k) : f.day(k))

  const tot = rev.data?.totals
  const prev = rev.data?.previous
  const kpis = [
    { id: 'rev', label: t('analytics.kpi.revenue'), value: amount(tot?.revenue), fmt: (n) => f.money(n), icon: 'dollar', color: 'var(--accent)', spark: series.map((p) => p.revenue ?? 0), delta: change(tot?.revenue, prev?.revenue), show: on('revenue') },
    { id: 'sales', label: t('analytics.kpi.sales'), value: amount(tot?.sales), fmt: (n) => f.int(Math.round(n)), icon: 'receipt', color: 'var(--green)', spark: series.map((p) => p.sales ?? 0), delta: change(tot?.sales, prev?.sales), show: on('revenue') },
    { id: 'avg', label: t('analytics.kpi.avgSale'), value: amount(tot?.avgSale), fmt: (n) => f.money(n), icon: 'tag', color: 'var(--amber)', spark: series.map((p) => avgOf(p)), delta: change(tot?.avgSale, prev?.avgSale), show: on('revenue') },
    {
      id: 'rebook',
      label: t('analytics.kpi.rebooking'),
      value: (ret.data?.rebooking.rate ?? 0) * 100,
      fmt: () => f.pct(ret.data?.rebooking.rate),
      icon: 'refresh',
      color: 'var(--pink)',
      spark: (ret.data?.byMonth ?? []).map((m) => (m.rate ?? 0) * 100),
      delta: null,
      show: on('retention'),
    },
  ].filter((k) => k.show)
  const rangeLabel = t('analytics.rangeLabel', { from: f.day(range.from), to: f.day(range.to), count: days })

  const lineName = targetShown ? t('analytics.revenue.targetedLine') : t('analytics.revenue.net')
  const salonName = t('analytics.revenue.beforeTaxLine')
  const chart = [
    { name: lineName, values: series.map((p) => p[line] ?? 0), color: 'var(--accent)', fill: true },
    ...(salon ? [{ name: salonName, values: series.map((p) => p[salon] ?? 0), color: 'var(--blue)' }] : []),
    ...(targetShown ? [{ name: t('analytics.revenue.target'), values: series.map((p) => p.target ?? 0), color: 'var(--green)', dashed: true }] : []),
  ]
  const best = series.reduce((b, p) => ((p.revenue ?? 0) > (b?.revenue ?? 0) ? p : b), null)
  const methods = (rev.data?.byMethod ?? []).map((m) => ({ name: t(`analytics.methods.${m.method}`, { defaultValue: m.method }), v: Math.max(0, amount(m.net)) })).filter((m) => m.v > 0)
  const methodTotal = methods.reduce((s, m) => s + m.v, 0)
  // The hovered way of paying, while it is still in the list (another range may have fewer).
  const active = clampIndex(mix, methods.length)
  const byStaff = (rev.data?.byStaff ?? []).slice(0, 8).map((s) => ({ label: (s.name ?? t('analytics.unassigned')).split(' ')[0], v: Math.max(0, amount(s.revenue)) }))
  const topStaff = byStaff.reduce((bi, r, i) => (r.v > (byStaff[bi]?.v ?? 0) ? i : bi), 0)
  const funnel = (leads.data?.funnel ?? []).map((s) => ({ label: s.name, v: s.reached }))

  return (
    <>
      {kpis.length ? (
        <div className="an-kpis">
          {kpis.map((k, i) => (
            <Card key={k.id} className={cx('an-kpi', (k.id === 'rebook' ? ret : rev).isPlaceholderData && 'is-refreshing')} d={140 + i * 80} style={{ '--kc': k.color }} data-testid={`kpi-${k.id}`}>
              <div className="an-kpi-top rv" style={{ '--i': 0 }}>
                <span className="an-kpi-ic">
                  <Icon name={k.icon} size={17} stroke={2} />
                </span>
                <span>{k.label}</span>
                {k.delta !== null ? <Delta value={k.delta} /> : null}
              </div>
              <strong className="an-kpi-val rv" style={{ '--i': 1 }}>
                {(k.id === 'rebook' ? ret : rev).data ? <CountUp value={k.value} format={k.fmt} duration={900} /> : '—'}
              </strong>
              <div className="an-kpi-spark" key={`${range.from}-${range.to}`}>
                <Sparkline values={k.spark.length > 1 ? k.spark : [0, 0]} color={k.color} height={46} />
              </div>
              <small className="rv" style={{ '--i': 2 }}>
                {k.delta !== null ? t('analytics.vsPrevious') : rangeLabel}
              </small>
            </Card>
          ))}
        </div>
      ) : null}

      <div className="an-row r1">
        {on('revenue') ? (
          <Card className="an-rev" d={460}>
            <CardHead title={t('analytics.revenue.title')} sub={rangeLabel}>
              {hasTarget ? (
                <div className="legend">
                  <span>
                    <i className="sw" style={{ background: 'var(--accent)' }} /> {lineName}
                  </span>
                  {salon ? (
                    <span data-testid="legend-salon">
                      <i className="sw" style={{ background: 'var(--blue)' }} /> {salonName}
                    </span>
                  ) : null}
                  <button type="button" className={hideTarget ? 'off' : ''} onClick={() => setHideTarget((h) => !h)} aria-pressed={!hideTarget}>
                    <i className="sw dash" style={{ color: 'var(--green)' }} /> {t('analytics.revenue.target')}
                  </button>
                </div>
              ) : null}
              <ExportMenu kind="revenue" params={params} label={t('analytics.exportOf', { report: t('analytics.revenue.title') })} />
            </CardHead>
            <Pending q={rev} empty={revenueEmpty} emptyTitle={t('analytics.revenue.empty')} emptyBody={t('analytics.revenue.emptyBody')} icon="dollar">
              {(d) => (
                <>
                  <div className="an-rev-sum rv" style={{ '--i': 1 }}>
                    <div>
                      <small>{t('analytics.revenue.total')}</small>
                      <strong data-testid="revenue-net">{f.money(d.totals.revenue)}</strong>
                    </div>
                    <div>
                      <small>{t('analytics.revenue.moneyTaken')}</small>
                      <strong data-testid="revenue-taken">{d.totals.taken ? f.money(d.totals.taken.net) : '—'}</strong>
                    </div>
                    <div>
                      <small>{t('analytics.revenue.targetHit')}</small>
                      <strong className={(d.target?.attainment ?? 0) >= 1 ? 'good' : ''}>{d.target ? f.pct(d.target.attainment, 0) : '—'}</strong>
                    </div>
                    <div>
                      <small>{t('analytics.revenue.best')}</small>
                      <strong>{best ? label(best.key) : '—'}</strong>
                    </div>
                  </div>
                  {d.target ? (
                    <p className="field-hint an-note" data-testid="target-note">
                      {t('analytics.revenue.targetNote', { count: d.target.stylists, achieved: f.money(d.target.achieved), target: f.money(d.target.amount), salon: f.money(d.target.salonRevenueBeforeTax) })}
                    </p>
                  ) : null}
                  <div className="rv" style={{ '--i': 2 }}>
                    <AreaChart
                      key={`${range.from}-${hideTarget}-${grain}`}
                      labels={series.map((p) => label(p.key))}
                      series={chart}
                      height={260}
                      format={(v) => f.compact(v)}
                      every={Math.max(1, Math.ceil(series.length / 8))}
                      zero
                    />
                  </div>
                </>
              )}
            </Pending>
          </Card>
        ) : null}

        {on('leads') ? (
          <Card className="an-funnel" d={540}>
            <CardHead title={t('analytics.leads.funnel')} sub={rangeLabel}>
              {leads.data ? <span className="chip green sm">{t('analytics.leads.winRate', { rate: f.pct(leads.data.totals.winRate) })}</span> : null}
              <ExportMenu kind="leads" params={params} label={t('analytics.exportOf', { report: t('analytics.leads.funnel') })} />
            </CardHead>
            <Pending q={leads} empty={(d) => !d.totals.leads} emptyTitle={t('analytics.leads.empty')} icon="flag">
              {(d) => (
                <>
                  <p className="field-hint an-note">
                    {d.note ? t('analytics.leads.note') : null} {t('analytics.leads.lostApart', { count: d.lost ?? d.totals.lost })}
                  </p>
                  <Funnel data={funnel} format={(v) => f.int(v)} />
                </>
              )}
            </Pending>
          </Card>
        ) : null}
      </div>

      {on('revenue') ? (
        <div className="an-row r2">
          <Card className="an-reps" d={620}>
            <CardHead title={t('analytics.revenue.byStaff')} sub={rangeLabel} />
            <Pending q={rev} empty={() => !byStaff.length} emptyTitle={t('analytics.revenue.empty')} icon="users">
              {() => (
                <div className="rv" style={{ '--i': 1 }}>
                  <Bars data={byStaff} height={268} highlight={topStaff} format={(v) => f.compact(v)} />
                </div>
              )}
            </Pending>
          </Card>

          <Card className="an-ind" d={700}>
            <CardHead title={t('analytics.revenue.byMethod')} sub={t('analytics.revenue.byMethodSub')} />
            <Pending q={rev} empty={() => !methods.length} emptyTitle={t('analytics.revenue.empty')} icon="receipt">
              {() => (
                <div className="ind-body">
                  <Donut data={methods} colors={IND_COLORS} size={186} stroke={24} active={active} onActive={setMix}>
                    <span key={active ?? 'all'} className="ind-center">
                      <small>{active != null ? methods[active].name : t('analytics.revenue.payments')}</small>
                      <strong>{f.compact(active != null ? methods[active].v : methodTotal)}</strong>
                      <em>{active != null ? f.pct(methods[active].v / methodTotal, 0) : t('analytics.revenue.methods', { count: methods.length })}</em>
                    </span>
                  </Donut>
                  <ul className="ind-legend">
                    {methods.map((x, i) => (
                      <li key={x.name} className={cx(active === i && 'on', active != null && active !== i && 'dim')} onMouseEnter={() => setMix(i)} onMouseLeave={() => setMix(null)} style={{ '--i': i }}>
                        <i className="sw" style={{ background: IND_COLORS[i % IND_COLORS.length] }} />
                        <span>{x.name}</span>
                        <b>{f.compact(x.v)}</b>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </Pending>
          </Card>
        </div>
      ) : null}

      {on('staff') ? (
        <Card className="an-lb" d={780}>
          <CardHead title={t('analytics.staff.board')} sub={t('analytics.staff.boardSub')}>
            <ExportMenu kind="staff" params={params} label={t('analytics.exportOf', { report: t('analytics.staff.board') })} />
          </CardHead>
          <Pending q={staff} empty={(d) => !d.data.length} emptyTitle={t('analytics.staff.empty')} icon="users">
            {(d) => <StaffBoard rows={d.data} />}
          </Pending>
        </Card>
      ) : null}
    </>
  )
}
