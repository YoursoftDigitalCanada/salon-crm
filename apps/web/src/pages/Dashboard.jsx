import { Boards, Hero, KpiRow } from './dashboard/Top'
import { AssignmentsCard, CalendarCard, GoalCards, MeetingCard, NotificationsCard, PremiumCard, TodayTasks } from './dashboard/Widgets'
import { LeadSourcesCard, RevenueCard, SatisfactionCard, TargetsCard, WinLossCard } from './dashboard/Graphs'
import '../styles/pages/dashboard.css'

/* The home page. Rows follow the reference layout, with the KPI strip and
   two rows of charts woven in. --d on each card staggers the entrance. */
export default function Dashboard() {
  return (
    <div className="dash">
      <div className="dash-top">
        <Hero />
        <Boards />
      </div>

      <KpiRow />

      <div className="dash-row r-three">
        <NotificationsCard d={520} />
        <AssignmentsCard d={600} />
        <CalendarCard d={680} />
      </div>

      <div className="dash-row r-charts">
        <RevenueCard d={760} />
        <LeadSourcesCard d={840} />
      </div>

      <div className="dash-row r-bottom">
        <TodayTasks d={900} />
        <PremiumCard d={960} />
        <div className="side-stack">
          <GoalCards d={1000} />
          <MeetingCard d={1120} />
        </div>
      </div>

      <div className="dash-row r-insights">
        <WinLossCard d={1180} />
        <TargetsCard d={1240} />
        <SatisfactionCard d={1300} />
      </div>
    </div>
  )
}
