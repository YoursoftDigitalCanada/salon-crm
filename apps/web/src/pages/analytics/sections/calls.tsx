// Plugs the calls section (Phase 15, Dev B; Calls.tsx) into the Analytics page as a tab (sections.ts picks it up).
// Owners and managers (reports.all, the route's rule); no module of its own (the Calls routes have none).
import type { AnalyticsSection } from '../sections'
import { CallsSection } from '../Calls'

const section: AnalyticsSection = {
  id: 'calls',
  order: 70,
  labelKey: 'analytics.calls.tab',
  module: null,
  perm: 'reports.all',
  Component: ({ range, branchId }) => <CallsSection range={range} branchId={branchId} />,
}
export default section
