// The Analytics page's calls section (Phase 15, Dev B): GET /reports/calls for a range of salon days. Volume by day,
// the inbound answer rate (answered ÷ inbound calls that have ended), the AI's bookings and the revenue of the ones
// that happened, outbound reach, outcomes and sentiment from the call summaries. Owners and managers (reports.all).
// Calls belong to the salon, not a branch: with a branch picked, a note says the figures are the whole salon's.
// A refresh that fails keeps the figures shown with a note; the error card is only for no figures at all.
import { useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Empty } from '../../components/typed'
import { api } from '../../lib/api'
import { useMoney } from '../pos/money'
import { durationText, nonZero, rateText, reportPath, tickEvery, dayLabels, type CallReport, CALLS_KEY } from './insights'
import { AreaChart, Bars, Donut, useSectionRange, type Range } from './charts'
import { Panel, SectionHead, StaleNote, Tile } from './Section'
import './insights.css'

const SENTIMENT_COLORS = { positive: 'var(--green)', neutral: 'var(--amber)', negative: 'var(--red)' } as const

export function CallsSection({ range: given, branchId = null }: { range?: Range; branchId?: string | null } = {}) {
  const { t, i18n } = useTranslation()
  const money = useMoney()
  const lang = i18n.resolvedLanguage ?? 'en'
  const { range, key, setKey, own } = useSectionRange(given)
  const [active, setActive] = useState<number | null>(null)
  const q = useQuery({ queryKey: [...CALLS_KEY, range.from, range.to], queryFn: () => api<CallReport>(reportPath('calls', range)), placeholderData: keepPreviousData })
  const r = q.data
  const nf = new Intl.NumberFormat(lang)

  return (
    <section className="an-sec" aria-label={t('analytics.calls.title')} data-testid="calls-section">
      <SectionHead kind="calls" title={t('analytics.calls.title')} sub={t('analytics.calls.sub')} range={range} rangeKey={key} setKey={setKey} own={own} />
      {q.isLoading ? (
        <p className="muted" aria-busy="true">
          {t('analytics.calls.loading')}
        </p>
      ) : !r ? (
        <Empty icon="info" title={t('analytics.calls.error')} body={<button type="button" className="link-btn" onClick={() => void q.refetch()}>{t('analytics.calls.retry')}</button>} />
      ) : (
        <>
          {q.isError ? <StaleNote text={t('analytics.calls.stale')} retry={t('analytics.calls.retry')} onRetry={() => void q.refetch()} busy={q.isFetching} /> : null}
          {branchId ? <p className="an-sec-note" data-testid="calls-salon-wide">{t('analytics.calls.salonWide')}</p> : null}
          {!r.setup.liveAgents || !r.setup.activeNumbers ? <p className="an-sec-note">{t('analytics.calls.notSetUp')}</p> : null}
          <div className="an-kpis">
            <Tile id="calls" i={0} label={t('analytics.calls.kpi.calls')} icon="phone" color="var(--accent)" value={r.totals.calls} fmt={(n) => nf.format(Math.round(n))} foot={t('analytics.calls.kpi.callsFoot', { inbound: nf.format(r.totals.inbound), outbound: nf.format(r.totals.outbound) })} spark={r.days.map((d) => d.inbound + d.outbound)} />
            <Tile
              id="answerRate"
              i={1}
              label={t('analytics.calls.kpi.answerRate')}
              icon="checkCircle"
              color="var(--green)"
              value={r.totals.answerRate ?? 0}
              text={rateText(r.totals.answerRate, lang)}
              foot={t('analytics.calls.kpi.answerFoot', { answered: nf.format(r.totals.inboundAnswered), missed: nf.format(r.totals.inboundMissed) })}
              spark={r.days.map((d) => d.answered)}
            />
            <Tile id="aiBookings" i={2} label={t('analytics.calls.kpi.aiBookings')} icon="calendar" color="var(--amber)" value={r.totals.aiBookings} fmt={(n) => nf.format(Math.round(n))} foot={t('analytics.calls.kpi.aiBookingsFoot', { count: r.totals.aiBookingsCompleted })} spark={r.days.map((d) => d.aiBookings)} />
            <Tile
              id="aiRevenue"
              i={3}
              label={t('analytics.calls.kpi.aiRevenue')}
              icon="dollar"
              color="var(--pink)"
              value={Number(r.totals.aiBookedRevenue ?? 0)}
              fmt={(n) => money(n)}
              text={r.totals.aiBookedRevenue === null ? '—' : undefined}
              foot={r.totals.aiBookedRevenue === null ? t('analytics.calls.kpi.noPos') : t('analytics.calls.kpi.aiRevenueFoot')}
            />
          </div>

          <div className="an-row r1">
            <Panel d={460} title={t('analytics.calls.volume')} sub={t('analytics.calls.volumeSub')}>
              <div className="legend an-sec-legend">
                <span>
                  <i className="sw" style={{ background: 'var(--accent)' }} /> {t('analytics.calls.answered')}
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--red)' }} /> {t('analytics.calls.missed')}
                </span>
                <span>
                  <i className="sw dash" style={{ color: 'var(--green)' } as CSSProperties} /> {t('analytics.calls.outbound')}
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--amber)' }} /> {t('analytics.calls.reached')}
                </span>
              </div>
              <AreaChart
                key={`${range.from}-${range.to}`}
                labels={dayLabels(r.days.map((d) => d.date), lang)}
                series={[
                  { name: t('analytics.calls.answered'), values: r.days.map((d) => d.answered), color: 'var(--accent)', fill: true },
                  { name: t('analytics.calls.missed'), values: r.days.map((d) => d.missed), color: 'var(--red)' },
                  { name: t('analytics.calls.outbound'), values: r.days.map((d) => d.outbound), color: 'var(--green)', dashed: true },
                  { name: t('analytics.calls.reached'), values: r.days.map((d) => d.reached), color: 'var(--amber)' },
                ]}
                height={240}
                format={(v) => nf.format(v)}
                every={tickEvery(r.days.length)}
                zero
              />
            </Panel>
            <Panel d={540} title={t('analytics.calls.breakdown')} sub={t('analytics.calls.breakdownSub')}>
              <dl className="an-sec-list" data-testid="calls-breakdown">
                <dt>{t('analytics.calls.byAi')}</dt>
                <dd>{nf.format(r.totals.inboundAnsweredByAi)}</dd>
                <dt>{t('analytics.calls.bySalon')}</dt>
                <dd>{nf.format(r.totals.inboundAnsweredBySalon)}</dd>
                <dt>{t('analytics.calls.missed')}</dt>
                <dd>{nf.format(r.totals.inboundMissed)}</dd>
                <dt>{t('analytics.calls.reachRate')}</dt>
                <dd>{rateText(r.totals.reachRate, lang)}</dd>
                <dt>{t('analytics.calls.voicemail')}</dt>
                <dd>{nf.format(r.totals.outboundVoicemail)}</dd>
                <dt>{t('analytics.calls.notReached')}</dt>
                <dd>{nf.format(r.totals.outboundNotReached)}</dd>
                <dt>{t('analytics.calls.talkTime')}</dt>
                <dd>{durationText(r.totals.talkSeconds)}</dd>
                <dt>{t('analytics.calls.avgCall')}</dt>
                <dd>{durationText(r.totals.avgDurationS)}</dd>
              </dl>
            </Panel>
          </div>

          <div className="an-row r2">
            <Panel d={620} title={t('analytics.calls.outcomes')} sub={t('analytics.calls.outcomesSub')}>
              {nonZero(r.outcomes).length ? (
                <Bars data={nonZero(r.outcomes).map((o) => ({ label: o.outcome === 'none' ? t('analytics.calls.noSummary') : t(`ai.calls.outcome.${o.outcome}`), v: o.count }))} height={220} format={(v) => nf.format(v)} />
              ) : (
                <p className="muted an-sec-empty">{t('analytics.calls.noCalls')}</p>
              )}
            </Panel>
            <Panel d={700} title={t('analytics.calls.sentiment')} sub={t('analytics.calls.sentimentSub')}>
              {r.sentiment.some((s) => s.count) ? (
                <div className="ind-body">
                  <Donut data={r.sentiment.map((s) => ({ name: s.sentiment, v: s.count }))} colors={r.sentiment.map((s) => SENTIMENT_COLORS[s.sentiment])} size={170} stroke={22} active={active} onActive={setActive}>
                    <span className="donut-txt">
                      <small>{active != null ? t(`ai.calls.sentiment.${r.sentiment[active]!.sentiment}`) : t('analytics.calls.summarised')}</small>
                      <strong>{nf.format(active != null ? r.sentiment[active]!.count : r.sentiment.reduce((s, x) => s + x.count, 0))}</strong>
                    </span>
                  </Donut>
                  <ul className="ind-legend">
                    {r.sentiment.map((s) => (
                      <li key={s.sentiment}>
                        <i className="sw" style={{ background: SENTIMENT_COLORS[s.sentiment] }} />
                        <span>{t(`ai.calls.sentiment.${s.sentiment}`)}</span>
                        <b>{nf.format(s.count)}</b>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="muted an-sec-empty">{t('analytics.calls.noCalls')}</p>
              )}
            </Panel>
          </div>
        </>
      )}
    </section>
  )
}
