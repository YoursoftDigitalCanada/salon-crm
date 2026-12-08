/* ============================================================
   Fixed settings the screens are built on (pipeline stages, task statuses, event types, automation building blocks)
   and the empty starting shapes for figures that come from the API in later phases.
   There is no demo data: a new salon starts empty, and every list shows its empty state.
   ============================================================ */

/* The theme's demo pipeline. The Leads page (Phase 14) reads the salon's own stages from GET /lead-stages; these stay
   for the theme's remaining demo screens (Companies, the demo store's toasts). */
export const STAGES = [
  { id: 'lead', label: 'New lead', color: 'var(--accent-2)', prob: 10 },
  { id: 'qualified', label: 'Qualified', color: 'var(--blue)', prob: 30 },
  { id: 'proposal', label: 'Proposal', color: 'var(--amber)', prob: 55 },
  { id: 'negotiation', label: 'Negotiation', color: 'var(--pink)', prob: 75 },
  { id: 'won', label: 'Won', color: 'var(--green)', prob: 100 },
  { id: 'lost', label: 'Lost', color: 'var(--muted)', prob: 0 },
]

export const PIPELINE = ['lead', 'qualified', 'proposal', 'negotiation', 'won']

export const OPEN_STAGES = ['lead', 'qualified', 'proposal', 'negotiation']

export const STATUS_TONE = { lead: 'accent', prospect: 'amber', customer: 'green', churned: 'red' }

/* Phase 14: the API's task statuses (PLAN.md §5.9 todo | doing | done): the theme's "In progress" is `doing`, its
   "In review" column is gone. Labels come from i18n (tasks.status.*). */
export const TASK_STATUSES = [
  { id: 'todo', label: 'To do', color: 'var(--muted)' },
  { id: 'doing', label: 'In progress', color: 'var(--accent)' },
  { id: 'done', label: 'Done', color: 'var(--green)' },
]

export const EVENT_TYPES = [
  { id: 'internal', label: 'Internal', color: 'var(--accent)', icon: 'users' },
  { id: 'client', label: 'Client', color: 'var(--red)', icon: 'briefcase' },
  { id: 'demo', label: 'Demo', color: 'var(--green)', icon: 'monitor' },
  { id: 'call', label: 'Call', color: 'var(--amber)', icon: 'phone' },
]

export const WORKFLOW_TRIGGERS = [
  { icon: 'user', label: 'Lead created' },
  { icon: 'trophy', label: 'Deal moved to Won' },
  { icon: 'calendar', label: 'Meeting booked' },
  { icon: 'mail', label: 'Email replied' },
  { icon: 'clock', label: 'No activity for 14 days' },
  { icon: 'heart', label: 'Health score below 40' },
]

export const WORKFLOW_ACTIONS = [
  { icon: 'mail', label: 'Send email' },
  { icon: 'edit', label: 'Create task' },
  { icon: 'bell', label: 'Notify owner' },
  { icon: 'chat', label: 'Post to team chat' },
  { icon: 'users', label: 'Assign to rep' },
  { icon: 'tag', label: 'Add tag' },
  { icon: 'clock', label: 'Wait 1 day' },
]

export const BOARDS = [
  { id: 'b1', title: 'Stay organized', sub: 'A clear structure for your pipeline', art: 'planner', to: 'deals' },
  { id: 'b2', title: 'Sync your contacts', sub: 'Every contact, always in sync', art: 'cards', to: 'contacts' },
  { id: 'b3', title: 'Collaborate and share', sub: 'Share notes with colleagues', art: 'windows', to: 'messages' },
  { id: 'b4', title: 'Automate follow-ups', sub: 'Workflows that never forget', art: 'rocket', to: 'workflows' },
]


/* ---------------- figures (filled from the API in the reports phase; zero until then) ---------------- */
const zeros = (n) => Array.from({ length: n }, () => 0)

export const KPIS = [
  { id: 'revenue', label: 'Total revenue', value: 0, delta: 0, icon: 'dollar', kind: 'usd', spark: zeros(12) },
  { id: 'leads', label: 'New leads', value: 0, delta: 0, icon: 'users', kind: 'num', spark: zeros(12) },
  { id: 'won', label: 'Deals won', value: 0, delta: 0, icon: 'trophy', kind: 'num', spark: zeros(12) },
  { id: 'rate', label: 'Win rate', value: 0, delta: 0, icon: 'target', kind: 'pct', spark: zeros(12) },
]

export const REVENUE = {
  week: { labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], revenue: zeros(7), target: zeros(7) },
  month: { labels: Array.from({ length: 30 }, (_, i) => `${i + 1}`), revenue: zeros(30), target: zeros(30) },
  year: { labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], revenue: zeros(12), target: zeros(12) },
}

export const LEAD_SOURCES = []
export const WIN_LOSS = []
export const TEAM_GOALS = []
export const CSAT = {
  score: 0,
  nps: 0,
  responses: 0,
  split: [
    { label: 'Promoters', v: 0, color: 'var(--green)' },
    { label: 'Passives', v: 0, color: 'var(--amber)' },
    { label: 'Detractors', v: 0, color: 'var(--red)' },
  ],
}
export const GOAL_CARDS = []
export const FUNNEL = []
export const HEATMAP = Array.from({ length: 7 }, () => zeros(12))

/* Billing (plans and invoices) arrives with the billing phase. */
export const PLANS = []
export const BILLING_HISTORY = []

export const SEARCH_PROMPTS = ['Search or type command', 'Find a client…', 'Create a new lead…', 'Open overdue tasks…', 'Find a product…']
