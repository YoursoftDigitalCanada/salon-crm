/* Every page in the app. `rail` pages sit in the purple side band,
   `top` pages in the tab row of the top bar. */
export const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: 'grid', rail: true, top: true, hint: 'Your day at a glance' },
  { id: 'deals', label: 'Deals', icon: 'board', rail: true, hint: 'Pipeline board and list' },
  { id: 'contacts', label: 'Contacts', icon: 'user', rail: true, hint: 'People and companies' },
  { id: 'analytics', label: 'Analytics', icon: 'pie', rail: true, badge: 'PRO', hint: 'Revenue, funnel and team' },
  { id: 'activity', label: 'Activity', icon: 'bell', rail: true, hint: 'Everything that happened' },
  { id: 'calendar', label: 'Calendar', icon: 'calendar', rail: true, hint: 'Meetings and events' },
  { id: 'inbox', label: 'Inbox', icon: 'mail', rail: true, hint: 'Customer email' },
  { id: 'tasks', label: 'Tasks', icon: 'note', rail: true, hint: 'To-dos and follow-ups' },
  { id: 'messages', label: 'Messages', icon: 'chat', rail: true, hint: 'Team chat' },
  { id: 'workflows', label: 'Workflows', icon: 'workflow', top: true, hint: 'Automations' },
  { id: 'integrations', label: 'Integrations', icon: 'plug', top: true, hint: 'Connected apps' },
  { id: 'settings', label: 'Settings', icon: 'gear', hint: 'Profile, appearance, billing' },
]

export const PAGE_IDS = NAV.map((n) => n.id)
export const navOf = (id) => NAV.find((n) => n.id === id) ?? NAV[0]
