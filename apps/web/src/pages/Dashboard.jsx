import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Empty } from '../components/ui'
import { api } from '../lib/api'
import { cx } from '../lib/format'
import { Boards, Hero, KpiRow } from './dashboard/Top'
import { AppointmentsCard, CalendarCard, GoalCards, NotificationsCard, TodayTasks } from './dashboard/Widgets'
import { useMyTasks } from './dashboard/tasks'
import { LeadSourcesCard, RevenueCard, SatisfactionCard, TargetsCard } from './dashboard/Graphs'
import { dashboardKey, dashboardPath, hasGoalCards, REFRESH_MS } from './dashboard/data'
import { StaleNote } from './analytics/Section'
import '../styles/pages/dashboard.css'
import AutomationOffBanner from '../components/AutomationOffBanner'

/** A row of cards: what the member may not see is left out, and the rest share the row. */
function Row({ className, children }) {
  const cards = (Array.isArray(children) ? children : [children]).filter(Boolean)
  if (!cards.length) return null
  return <div className={cx('dash-row', className, cards.length < 3 && `n-${cards.length}`)}>{cards}</div>
}

/* The home page (Phase 15): every figure from GET /reports/dashboard (the salon's day in its time zone), the
   notifications and my tasks from their own routes (Phase 14). Each card shows only when the member may see what is
   in it (the API answers null for the rest). The theme's Premium, meeting invite and won-vs-lost cards are gone (no
   billing plan, no meeting invites, leads have no won/lost dates to chart by month). --d on each card staggers the
   entrance. */
export default function Dashboard() {
  const { t } = useTranslation()
  const q = useQuery({ queryKey: dashboardKey(0), queryFn: () => api(dashboardPath(0)), refetchInterval: REFRESH_MS })
  const tasks = useMyTasks()
  const d = q.data
  return (
    <div className="dash">
      <AutomationOffBanner />
      <div className="dash-top">
        <Hero today={d?.today} />
        <Boards />
      </div>

      {q.isLoading ? (
        <p className="muted" aria-busy="true">
          {t('dashboard.loading')}
        </p>
      ) : !d ? (
        <Empty icon="info" title={t('dashboard.error')} body={<button type="button" className="link-btn" onClick={() => q.refetch()}>{t('dashboard.retry')}</button>} />
      ) : (
        <>
          {/* A refresh that failed keeps what was shown, with a note (the error card is only for no data at all). */}
          {q.isError ? <StaleNote text={t('dashboard.stale')} retry={t('dashboard.retry')} onRetry={() => q.refetch()} busy={q.isFetching} /> : null}
          <KpiRow d={d} />

          <Row className="r-three">
            <NotificationsCard key="notes" d={520} />
            {d.appointments ? <AppointmentsCard key="today" d={600} data={d} /> : null}
            {d.week ? <CalendarCard key="week" d={680} data={d} /> : null}
          </Row>

          <Row className="r-charts">
            {d.revenue ? <RevenueCard key="revenue" d={760} revenue={d.revenue} /> : null}
            {d.leadSources ? <LeadSourcesCard key="leads" d={840} leads={d.leadSources} /> : null}
          </Row>

          <Row className="r-charts">
            <TodayTasks key="tasks" d={900} tasks={tasks} timezone={d.timezone} />
            {hasGoalCards(d.goals, tasks) ? (
              <div key="goals" className="side-stack">
                <GoalCards d={1000} data={d} tasks={tasks} />
              </div>
            ) : null}
          </Row>

          <Row className="r-pair">
            {d.goals ? <TargetsCard key="targets" d={1240} goals={d.goals} /> : null}
            {d.reviews ? <SatisfactionCard key="reviews" d={1300} reviews={d.reviews} /> : null}
          </Row>
        </>
      )}
    </div>
  )
}
