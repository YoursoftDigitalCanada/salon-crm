// The Analytics page's WhatsApp section (Phase 15, Dev B): GET /reports/whatsapp for a range of salon days. Messages
// the salon sent and how many were delivered and read, the bot's replies, bookings made on WhatsApp (by the AI or the
// booking form) and Meta's charges in the WhatsApp account's currency (Phase 11's numbers, not worked out here).
// Owners and managers (reports.all), with the notifications module on. WhatsApp belongs to the salon, not a branch: with
// a branch picked, a note says the figures are the whole salon's. A refresh that fails keeps the figures shown with a
// note; the error card is only for no figures at all. Bookings are in three parts: by the AI, in the WhatsApp booking
// form, and other (added by the team with source WhatsApp).
import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Empty } from '../../components/typed'
import { api } from '../../lib/api'
import { useMoney } from '../pos/money'
import { costPerCharged, dayLabels, eventLabel, metaMoney, rateText, reportPath, tickEvery, type WhatsAppReport, WHATSAPP_KEY } from './insights'
import { AreaChart, useSectionRange, type Range } from './charts'
import { Panel, SectionHead, StaleNote, Tile } from './Section'
import './insights.css'


export function WhatsAppSection({ range: given, branchId = null }: { range?: Range; branchId?: string | null } = {}) {
  const { t, i18n } = useTranslation()
  const money = useMoney()
  const lang = i18n.resolvedLanguage ?? 'en'
  const { range, key, setKey, own } = useSectionRange(given)
  const q = useQuery({ queryKey: [...WHATSAPP_KEY, range.from, range.to], queryFn: () => api<WhatsAppReport>(reportPath('whatsapp', range)), placeholderData: keepPreviousData })
  const r = q.data
  const nf = new Intl.NumberFormat(lang)
  const per = r ? costPerCharged(r.cost) : null

  return (
    <section className="an-sec" aria-label={t('analytics.whatsapp.title')} data-testid="whatsapp-section">
      <SectionHead kind="whatsapp" title={t('analytics.whatsapp.title')} sub={t('analytics.whatsapp.sub')} range={range} rangeKey={key} setKey={setKey} own={own} />
      {q.isLoading ? (
        <p className="muted" aria-busy="true">
          {t('analytics.whatsapp.loading')}
        </p>
      ) : !r ? (
        <Empty icon="info" title={t('analytics.whatsapp.error')} body={<button type="button" className="link-btn" onClick={() => void q.refetch()}>{t('analytics.whatsapp.retry')}</button>} />
      ) : (
        <>
          {q.isError ? <StaleNote text={t('analytics.whatsapp.stale')} retry={t('analytics.whatsapp.retry')} onRetry={() => void q.refetch()} busy={q.isFetching} /> : null}
          {branchId ? <p className="an-sec-note" data-testid="whatsapp-salon-wide">{t('analytics.whatsapp.salonWide')}</p> : null}
          {!r.connected ? <p className="an-sec-note">{t('analytics.whatsapp.notConnected')}</p> : null}
          <div className="an-kpis">
            <Tile id="sent" i={0} label={t('analytics.whatsapp.kpi.sent')} icon="send" color="var(--accent)" value={r.totals.sent} fmt={(n) => nf.format(Math.round(n))} foot={t('analytics.whatsapp.kpi.sentFootNotSent', { failed: nf.format(r.totals.failed), notSent: nf.format(r.totals.notSent) })} spark={r.days.map((d) => d.sent)} />
            <Tile
              id="deliveryRate"
              i={1}
              label={t('analytics.whatsapp.kpi.delivered')}
              icon="checkCircle"
              color="var(--green)"
              value={r.totals.deliveryRate ?? 0}
              text={rateText(r.totals.deliveryRate, lang)}
              foot={t('analytics.whatsapp.kpi.readFoot', { rate: rateText(r.totals.readRate, lang) })}
              spark={r.days.map((d) => d.delivered)}
            />
            <Tile id="bookings" i={2} label={t('analytics.whatsapp.kpi.bookings')} icon="calendar" color="var(--amber)" value={r.bookings.total} fmt={(n) => nf.format(Math.round(n))} foot={t('analytics.whatsapp.kpi.bookingsParts', { ai: nf.format(r.bookings.byAi), flow: nf.format(r.bookings.byFlow), other: nf.format(r.bookings.other) })} />
            <Tile
              id="cost"
              i={3}
              label={t('analytics.whatsapp.kpi.cost')}
              icon="dollar"
              color="var(--pink)"
              value={r.cost.totalCost}
              text={metaMoney(r.cost.totalCost, r.cost.currency, lang)}
              foot={per === null ? t('analytics.whatsapp.kpi.costNone') : t('analytics.whatsapp.kpi.costApprox', { amount: metaMoney(per, r.cost.currency, lang) })}
            />
          </div>

          <div className="an-row r1">
            <Panel d={460} title={t('analytics.whatsapp.volume')} sub={t('analytics.whatsapp.volumeSub')}>
              <div className="legend an-sec-legend">
                <span>
                  <i className="sw" style={{ background: 'var(--accent)' }} /> {t('analytics.whatsapp.sent')}
                </span>
                <span>
                  <i className="sw" style={{ background: 'var(--green)' }} /> {t('analytics.whatsapp.read')}
                </span>
                <span>
                  <i className="sw dash" style={{ color: 'var(--amber)' } as CSSProperties} /> {t('analytics.whatsapp.received')}
                </span>
              </div>
              <AreaChart
                key={`${range.from}-${range.to}`}
                labels={dayLabels(r.days.map((d) => d.date), lang)}
                series={[
                  { name: t('analytics.whatsapp.sent'), values: r.days.map((d) => d.sent), color: 'var(--accent)', fill: true },
                  { name: t('analytics.whatsapp.read'), values: r.days.map((d) => d.read), color: 'var(--green)' },
                  { name: t('analytics.whatsapp.received'), values: r.days.map((d) => d.received), color: 'var(--amber)', dashed: true },
                ]}
                height={240}
                format={(v) => nf.format(v)}
                every={tickEvery(r.days.length)}
                zero
              />
            </Panel>
            <Panel d={540} title={t('analytics.whatsapp.funnel')} sub={t('analytics.whatsapp.funnelSub')}>
              <dl className="an-sec-list" data-testid="whatsapp-breakdown">
                <dt>{t('analytics.whatsapp.sent')}</dt>
                <dd>{nf.format(r.totals.sent)}</dd>
                <dt>{t('analytics.whatsapp.delivered')}</dt>
                <dd>{nf.format(r.totals.delivered)}</dd>
                <dt>{t('analytics.whatsapp.read')}</dt>
                <dd>{nf.format(r.totals.read)}</dd>
                <dt>{t('analytics.whatsapp.failed')}</dt>
                <dd>{nf.format(r.totals.failed)}</dd>
                <dt>{t('analytics.whatsapp.notSent')}</dt>
                <dd>{nf.format(r.totals.notSent)}</dd>
                <dt>{t('analytics.whatsapp.queued')}</dt>
                <dd>{nf.format(r.totals.queued)}</dd>
                <dt>{t('analytics.whatsapp.received')}</dt>
                <dd>{nf.format(r.totals.received)}</dd>
                <dt>{t('analytics.whatsapp.bot')}</dt>
                <dd>{nf.format(r.totals.botReplies)}</dd>
                <dt>{t('analytics.whatsapp.byAi')}</dt>
                <dd data-booking="ai">{nf.format(r.bookings.byAi)}</dd>
                <dt>{t('analytics.whatsapp.byFlow')}</dt>
                <dd data-booking="flow">{nf.format(r.bookings.byFlow)}</dd>
                <dt>{t('analytics.whatsapp.byOther')}</dt>
                <dd data-booking="other">{nf.format(r.bookings.other)}</dd>
                <dt>{t('analytics.whatsapp.completed')}</dt>
                <dd>{nf.format(r.bookings.completed)}</dd>
                <dt>{t('analytics.whatsapp.cancelled')}</dt>
                <dd>{nf.format(r.bookings.cancelled)}</dd>
                <dt>{t('analytics.whatsapp.bookingsRevenue')}</dt>
                <dd data-booking="revenue">{r.bookings.revenue === null ? t('analytics.whatsapp.noPos') : money(r.bookings.revenue)}</dd>
              </dl>
            </Panel>
          </div>

          <div className="an-row r2">
            <Panel d={620} title={t('analytics.whatsapp.byMessage')} sub={t('analytics.whatsapp.byMessageSub')}>
              {r.events.length ? (
                <table className="an-sec-table">
                  <thead>
                    <tr>
                      <th>{t('analytics.whatsapp.message')}</th>
                      <th>{t('analytics.whatsapp.sent')}</th>
                      <th>{t('analytics.whatsapp.delivered')}</th>
                      <th>{t('analytics.whatsapp.read')}</th>
                      <th>{t('analytics.whatsapp.failed')}</th>
                      <th>{t('analytics.whatsapp.notSent')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.events.map((e) => (
                      <tr key={e.event}>
                        <td>{e.event === 'other' ? t('analytics.whatsapp.otherMessages') : eventLabel(e.event)}</td>
                        <td>{nf.format(e.sent)}</td>
                        <td>{nf.format(e.delivered)}</td>
                        <td>{nf.format(e.read)}</td>
                        <td>{nf.format(e.failed)}</td>
                        <td>{nf.format(e.notSent)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted an-sec-empty">{t('analytics.whatsapp.none')}</p>
              )}
            </Panel>
            <Panel d={700} title={t('analytics.whatsapp.cost')} sub={r.cost.currency ? t('analytics.whatsapp.costSub', { currency: r.cost.currency }) : t('analytics.whatsapp.costNotYet')}>
              <table className="an-sec-table" data-testid="whatsapp-cost">
                <thead>
                  <tr>
                    <th>{t('analytics.whatsapp.category')}</th>
                    <th>{t('analytics.whatsapp.charged')}</th>
                    <th>{t('analytics.whatsapp.free')}</th>
                    <th>{t('analytics.whatsapp.amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {r.cost.categories.map((c) => (
                    <tr key={c.category}>
                      <td>{t(`settings.channels.whatsapp.costs.${c.category}`)}</td>
                      <td>{nf.format(c.charged)}</td>
                      <td>{nf.format(c.free)}</td>
                      <td>{metaMoney(c.cost, r.cost.currency, lang)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          </div>
        </>
      )}
    </section>
  )
}
