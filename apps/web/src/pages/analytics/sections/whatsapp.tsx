// Plugs the WhatsApp section (Phase 15, Dev B; WhatsApp.tsx) into the Analytics page as a tab (sections.ts picks it
// up). Owners and managers (reports.all) with the notifications module, as GET /reports/whatsapp.
import type { AnalyticsSection } from '../sections'
import { WhatsAppSection } from '../WhatsApp'

const section: AnalyticsSection = {
  id: 'whatsapp',
  order: 80,
  labelKey: 'analytics.whatsapp.tab',
  module: 'notifications',
  perm: 'reports.all',
  Component: ({ range, branchId }) => <WhatsAppSection range={range} branchId={branchId} />,
}
export default section
