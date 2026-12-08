import { Overview } from './Overview'
import { Clients, Marketing, Register, Sales, Team } from './Tabs'

/** The page's own tabs (see sections.ts for how another file adds one). */
export const BUILT_IN = [
  { id: 'overview', order: 10, labelKey: 'analytics.tabs.overview', Component: Overview },
  { id: 'sales', order: 20, labelKey: 'analytics.tabs.sales', module: 'pos', Component: Sales },
  { id: 'team', order: 30, labelKey: 'analytics.tabs.team', module: 'bookings', Component: Team },
  // Clients: the clients (crm) and retention (bookings) reports. Marketing: campaigns (notifications), leads (crm) and
  // CSAT (no module): shown while any of its modules is on.
  { id: 'clients', order: 40, labelKey: 'analytics.tabs.clients', modules: ['crm', 'bookings'], Component: Clients },
  { id: 'marketing', order: 50, labelKey: 'analytics.tabs.marketing', modules: ['notifications', 'crm'], Component: Marketing },
  { id: 'register', order: 60, labelKey: 'analytics.tabs.register', module: 'pos', Component: Register },
]
