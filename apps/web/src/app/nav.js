/* Every page in the app. `rail` pages sit in the purple side band, `top` pages in the tab row of the top bar.
   `module`: the salon must have it switched on. `perms`: the member needs at least one of them (PLAN.md §7, §10).
   Labels come from the i18n catalogue (nav.<id>); `label` here is the English fallback. */
export const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: 'grid', rail: true, top: true, hint: 'Your day at a glance' },
  { id: 'deals', label: 'Leads', icon: 'board', rail: true, hint: 'Lead pipeline', module: 'crm', perms: ['clients.view', 'clients.edit'] },
  { id: 'contacts', label: 'Clients', icon: 'user', rail: true, hint: 'Clients and staff', module: 'crm', perms: ['clients.view', 'clients.own'] },
  { id: 'pos', label: 'Checkout', icon: 'receipt', rail: true, hint: 'Ring up a sale', module: 'pos', perms: ['pos.sell'] },
  { id: 'inventory', label: 'Inventory', icon: 'archive', rail: true, hint: 'Products and stock', module: 'inventory', perms: ['inventory.view', 'inventory.manage'] },
  { id: 'analytics', label: 'Reports', icon: 'pie', rail: true, hint: 'Revenue, bookings and team', perms: ['reports.all', 'reports.own'] },
  { id: 'activity', label: 'Activity', icon: 'bell', rail: true, hint: 'Everything that happened', perms: ['settings.manage'] },
  { id: 'calendar', label: 'Calendar', icon: 'calendar', rail: true, hint: 'Appointments', module: 'bookings', perms: ['appointments.all', 'appointments.own'] },
  { id: 'reviews', label: 'Reviews', icon: 'star', rail: true, hint: 'What clients say', module: 'bookings', perms: ['clients.view'] },
  { id: 'inbox', label: 'Inbox', icon: 'mail', rail: true, hint: 'Client messages', module: 'notifications', perms: ['inbox.use'] },
  { id: 'ai', label: 'AI & Calls', icon: 'phone', rail: true, hint: 'Calls, AI receptionist, numbers and knowledge', perms: ['calls.listen', 'settings.manage'] },
  { id: 'tasks', label: 'Tasks', icon: 'note', rail: true, hint: 'To-dos and follow-ups', perms: ['tasks.use'] },
  { id: 'messages', label: 'Team chat', icon: 'chat', rail: true, hint: 'Team chat', perms: ['chat.use'] },
  { id: 'workflows', label: 'Automations', icon: 'workflow', top: true, hint: 'Automations', module: 'notifications', perms: ['workflows.manage'] },
  { id: 'integrations', label: 'Integrations', icon: 'plug', top: true, hint: 'Connected apps', perms: ['integrations.manage'] },
  { id: 'settings', label: 'Settings', icon: 'gear', hint: 'Profile, appearance, salon' },
]

export const PAGE_IDS = NAV.map((n) => n.id)
export const navOf = (id) => NAV.find((n) => n.id === id) ?? NAV[0]

/** May this member open this page? `can(perm)` / `hasModule(m)` come from the session. */
export const allowed = (item, can, hasModule) => (!item.module || hasModule(item.module)) && (!item.perms || item.perms.some((p) => can(p)))
