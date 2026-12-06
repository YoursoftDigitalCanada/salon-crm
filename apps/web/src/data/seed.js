/* ============================================================
   Demo data. Every list is a named export so it is easy to swap
   for a real API. Dates are generated relative to today, so the
   dashboard always looks current.
   ============================================================ */
import { addDays, hueOf, isoDay, rng, startOfDay } from '../lib/format'

const today = startOfDay()
/** timestamp `days` from today at "HH:MM" */
const at = (days, time = '09:00') => {
  const d = addDays(today, days)
  const [h, m] = time.split(':').map(Number)
  d.setHours(h, m, 0, 0)
  return d.getTime()
}
const day = (days) => isoDay(addDays(today, days))
const minsAgo = (m) => Date.now() - m * 60000

/* ---------------- you + team ---------------- */
export const USER = {
  id: 'me',
  first: 'James',
  name: 'James Carter',
  email: 'james@planora.app',
  role: 'Sales Director',
  phone: '+1 (415) 555-0132',
  location: 'San Francisco, CA',
  company: 'Planora Inc.',
  hue: 248,
}

export const TEAM = [
  { id: 'me', name: 'James Carter', role: 'Sales Director', hue: 248, online: true, email: 'james@planora.app', won: 186000, quota: 220000, calls: 64, meetings: 18 },
  { id: 'r1', name: 'Rachel Lee', role: 'Account Executive', hue: 330, online: true, email: 'rachel@planora.app', won: 142000, quota: 160000, calls: 88, meetings: 21 },
  { id: 'r2', name: 'Ken Smith', role: 'Product Lead', hue: 200, online: true, email: 'ken@planora.app', won: 98000, quota: 140000, calls: 41, meetings: 15 },
  { id: 'r3', name: 'Amara Okafor', role: 'Sales Development Rep', hue: 28, online: false, email: 'amara@planora.app', won: 64000, quota: 90000, calls: 132, meetings: 26 },
  { id: 'r4', name: 'Diego Ramos', role: 'Account Manager', hue: 160, online: true, email: 'diego@planora.app', won: 121000, quota: 130000, calls: 57, meetings: 19 },
  { id: 'r5', name: 'Mei Tanaka', role: 'Solutions Engineer', hue: 280, online: false, email: 'mei@planora.app', won: 76000, quota: 100000, calls: 36, meetings: 22 },
  { id: 'r6', name: 'Liam Brooks', role: 'Customer Success', hue: 100, online: true, email: 'liam@planora.app', won: 54000, quota: 80000, calls: 72, meetings: 17 },
]

/* ---------------- pipeline ---------------- */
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

/* contact status → chip tone */
export const STATUS_TONE = { lead: 'accent', prospect: 'amber', customer: 'green', churned: 'red' }

/* ---------------- companies ---------------- */
export const COMPANIES = [
  { id: 'c1', name: 'Lumen Labs', industry: 'SaaS', color: '#6c63f0', employees: 240, arr: 1200000, city: 'Austin, TX', health: 86, owner: 'r1', domain: 'lumenlabs.io' },
  { id: 'c2', name: 'Brightwave Media', industry: 'Media', color: '#ec6fae', employees: 85, arr: 420000, city: 'Brooklyn, NY', health: 64, owner: 'r2', domain: 'brightwave.co' },
  { id: 'c3', name: 'Kestrel Health', industry: 'Healthcare', color: '#45b88f', employees: 1200, arr: 3400000, city: 'Boston, MA', health: 78, owner: 'r4', domain: 'kestrelhealth.com' },
  { id: 'c4', name: 'Orchid Finance', industry: 'Fintech', color: '#f0a92e', employees: 160, arr: 980000, city: 'Miami, FL', health: 71, owner: 'r1', domain: 'orchid.finance' },
  { id: 'c5', name: 'Polar Freight', industry: 'Logistics', color: '#4a8af4', employees: 640, arr: 2100000, city: 'Seattle, WA', health: 58, owner: 'r5', domain: 'polarfreight.com' },
  { id: 'c6', name: 'Halcyon Studio', industry: 'Design', color: '#2fb7bf', employees: 32, arr: 160000, city: 'Portland, OR', health: 92, owner: 'r6', domain: 'halcyon.studio' },
  { id: 'c7', name: 'Vantage Retail', industry: 'Retail', color: '#e8546a', employees: 2300, arr: 5200000, city: 'Chicago, IL', health: 39, owner: 'r3', domain: 'vantageretail.com' },
  { id: 'c8', name: 'Cobalt Energy', industry: 'Energy', color: '#3d5af1', employees: 870, arr: 4100000, city: 'Denver, CO', health: 74, owner: 'me', domain: 'cobaltenergy.com' },
  { id: 'c9', name: 'Juniper Bank', industry: 'Banking', color: '#12a39b', employees: 3100, arr: 8800000, city: 'Charlotte, NC', health: 88, owner: 'r4', domain: 'juniperbank.com' },
  { id: 'c10', name: 'Atlas Robotics', industry: 'Manufacturing', color: '#8b5cf6', employees: 410, arr: 1600000, city: 'Pittsburgh, PA', health: 67, owner: 'r5', domain: 'atlasrobotics.ai' },
  { id: 'c11', name: 'Meridian Hotels', industry: 'Hospitality', color: '#f0743a', employees: 1900, arr: 2900000, city: 'San Diego, CA', health: 55, owner: 'r2', domain: 'meridianhotels.com' },
  { id: 'c12', name: 'Sable & Co', industry: 'Consulting', color: '#3a3d5c', employees: 58, arr: 310000, city: 'New York, NY', health: 81, owner: 'me', domain: 'sableco.com' },
]

/* ---------------- contacts ---------------- */
const PEOPLE = [
  ['Ava Thompson', 'CEO', 'c1', 'customer', ['Decision maker', 'VIP']],
  ['Noah Patel', 'VP Sales', 'c1', 'customer', ['Champion']],
  ['Olivia Chen', 'Head of Marketing', 'c2', 'prospect', ['Inbound']],
  ['Ethan Brooks', 'CTO', 'c3', 'customer', ['Technical']],
  ['Sophia Garcia', 'Procurement Lead', 'c4', 'lead', ['Pricing']],
  ['Lucas Martin', 'Operations Manager', 'c5', 'prospect', ['Pilot']],
  ['Isabella Rossi', 'Creative Director', 'c6', 'customer', ['Champion']],
  ['Mason Wright', 'COO', 'c7', 'lead', ['Decision maker']],
  ['Mia Johnson', 'Finance Director', 'c8', 'prospect', ['Budget']],
  ['Logan Kim', 'IT Manager', 'c9', 'customer', ['Technical']],
  ['Charlotte Davis', 'Product Manager', 'c10', 'lead', ['Inbound']],
  ['Elijah Nguyen', 'General Manager', 'c11', 'prospect', ['Referral']],
  ['Amelia Clark', 'Partner', 'c12', 'customer', ['VIP']],
  ['Henry Walker', 'Founder', 'c2', 'lead', ['Event']],
  ['Harper Lewis', 'Marketing Manager', 'c3', 'churned', ['At risk']],
  ['Benjamin Scott', 'Head of Growth', 'c4', 'prospect', ['Inbound']],
  ['Evelyn Young', 'HR Director', 'c5', 'customer', ['Renewal']],
  ['Jack Hill', 'Engineering Lead', 'c10', 'prospect', ['Technical']],
  ['Ella Adams', 'Buyer', 'c7', 'lead', ['Pricing']],
  ['Daniel Baker', 'CFO', 'c9', 'customer', ['Decision maker']],
  ['Grace Nelson', 'Office Manager', 'c11', 'churned', ['At risk']],
  ['Samuel Reed', 'Sales Manager', 'c8', 'lead', ['Event']],
  ['Chloe Turner', 'Brand Lead', 'c6', 'prospect', ['Referral']],
  ['Leo Phillips', 'VP Engineering', 'c1', 'prospect', ['Technical']],
  ['Zoe Campbell', 'Head of Operations', 'c12', 'lead', ['Inbound']],
  ['Ryan Mitchell', 'Director', 'c4', 'customer', ['Champion']],
  ['Nora Evans', 'Analyst', 'c3', 'lead', ['Webinar']],
  ['Owen Parker', 'Store Manager', 'c7', 'churned', ['At risk']],
]

const OWNERS = ['me', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6']
const r = rng(7)
export const CONTACTS = PEOPLE.map(([name, role, company, status, tags], i) => {
  const co = COMPANIES.find((c) => c.id === company)
  const [first, last] = name.toLowerCase().split(' ')
  return {
    id: `ct${i + 1}`,
    name,
    role,
    company,
    status,
    tags,
    email: `${first}.${last}@${co.domain}`,
    phone: `+1 (${200 + Math.floor(r() * 700)}) 555-${String(1000 + Math.floor(r() * 8999)).slice(0, 4)}`,
    owner: OWNERS[i % OWNERS.length],
    value: Math.round((4 + r() * 90) * 1000),
    score: Math.round(28 + r() * 70),
    last: minsAgo(Math.round(30 + r() * 60 * 24 * 21)),
    created: at(-Math.round(20 + r() * 400)),
    city: co.city,
    hue: hueOf(name),
  }
})

/* ---------------- deals ---------------- */
const DEAL_ROWS = [
  ['Annual platform license', 'c1', 'ct1', 48000, 'negotiation', 'r1', 6, 'Referral'],
  ['Analytics add-on', 'c1', 'ct2', 12500, 'won', 'me', -3, 'Upsell'],
  ['Brand campaign suite', 'c2', 'ct3', 27000, 'proposal', 'r2', 12, 'Website'],
  ['Patient portal rollout', 'c3', 'ct4', 64000, 'qualified', 'r4', 24, 'Event'],
  ['Treasury automation', 'c4', 'ct5', 38000, 'lead', 'r3', 35, 'Website'],
  ['Fleet tracking pilot', 'c5', 'ct6', 19000, 'proposal', 'r1', 9, 'Outbound'],
  ['Studio seats expansion', 'c6', 'ct7', 8600, 'won', 'r6', -8, 'Upsell'],
  ['POS integration', 'c7', 'ct8', 22000, 'lead', 'r3', 40, 'Outbound'],
  ['Grid monitoring', 'c8', 'ct9', 91000, 'negotiation', 'me', 3, 'Referral'],
  ['Core banking upgrade', 'c9', 'ct10', 120000, 'qualified', 'r4', 30, 'Event'],
  ['Robotics fleet CRM', 'c10', 'ct11', 33000, 'lead', 'r5', 45, 'Website'],
  ['Guest experience suite', 'c11', 'ct12', 41000, 'proposal', 'r2', 15, 'Social'],
  ['Advisory retainer', 'c12', 'ct13', 15000, 'won', 'me', -12, 'Referral'],
  ['Content studio', 'c2', 'ct14', 9800, 'lost', 'r1', -5, 'Social'],
  ['Wellness program', 'c3', 'ct15', 7200, 'lost', 'r6', -20, 'Website'],
  ['Payments gateway', 'c4', 'ct16', 56000, 'negotiation', 'r1', 2, 'Outbound'],
  ['Warehouse analytics', 'c5', 'ct17', 24500, 'qualified', 'r5', 18, 'Webinar'],
  ['Robot arm service plan', 'c10', 'ct18', 17800, 'proposal', 'r4', 11, 'Upsell'],
  ['Loyalty program', 'c7', 'ct19', 13400, 'qualified', 'r3', 21, 'Social'],
  ['Risk dashboards', 'c9', 'ct20', 72000, 'won', 'me', -1, 'Referral'],
  ['Energy forecasting', 'c8', 'ct22', 29000, 'lead', 'r2', 50, 'Webinar'],
  ['Enterprise SSO', 'c1', 'ct24', 18000, 'qualified', 'r5', 26, 'Website'],
]

export const DEALS = DEAL_ROWS.map(([name, company, contact, value, stage, owner, closeIn, source], i) => ({
  id: `D-${1040 + i}`,
  name,
  company,
  contact,
  value,
  stage,
  owner,
  source,
  close: at(closeIn, '17:00'),
  created: at(closeIn - 30 - (i % 5) * 9),
  at: minsAgo(20 + i * 173),
  notes: [],
}))

/* ---------------- tasks ---------------- */
export const TASKS = [
  { id: 't1', title: 'Conduct research', created: at(-5, '09:20'), mins: 165, progress: 90, comments: 4, files: 16, status: 'progress', priority: 'medium', tag: 'Research', assignees: ['me', 'r1'], due: at(0, '18:00'), today: true },
  { id: 't2', title: 'Schedule a meeting', created: at(0, '00:45'), mins: 415, progress: 50, comments: 4, files: 0, status: 'progress', priority: 'high', tag: 'Meetings', assignees: ['me', 'r2', 'r4'], due: at(6, '17:00'), today: true },
  { id: 't3', title: 'Send out reminders', created: at(-2, '10:30'), mins: 90, progress: 10, comments: 16, files: 0, status: 'todo', priority: 'low', tag: 'Follow-up', assignees: ['r3'], due: at(6, '12:00'), today: true },
  { id: 't4', title: 'Follow up with Lumen Labs', created: at(-1, '14:10'), mins: 45, progress: 0, comments: 2, files: 1, status: 'todo', priority: 'high', tag: 'Follow-up', assignees: ['r1'], due: at(0, '16:00'), today: true },
  { id: 't5', title: 'Update Q4 forecast', created: at(-6, '11:00'), mins: 120, progress: 75, comments: 6, files: 3, status: 'review', priority: 'medium', tag: 'Reporting', assignees: ['me'], due: at(1, '10:00') },
  { id: 't6', title: 'Prepare demo for Kestrel Health', created: at(-8, '09:00'), mins: 180, progress: 100, comments: 9, files: 5, status: 'done', priority: 'high', tag: 'Demo', assignees: ['r5', 'r4'], due: at(-1, '15:00') },
  { id: 't7', title: 'Clean up stale leads', created: at(-3, '16:40'), mins: 60, progress: 30, comments: 1, files: 0, status: 'progress', priority: 'low', tag: 'Hygiene', assignees: ['r3'], due: at(3, '17:00') },
  { id: 't8', title: 'Draft renewal terms for Juniper', created: at(-1, '09:30'), mins: 95, progress: 0, comments: 3, files: 2, status: 'todo', priority: 'medium', tag: 'Contracts', assignees: ['r4', 'me'], due: at(4, '12:00') },
  { id: 't9', title: 'Review onboarding emails', created: at(-4, '13:15'), mins: 50, progress: 85, comments: 5, files: 4, status: 'review', priority: 'low', tag: 'Success', assignees: ['r6'], due: at(2, '11:00') },
  { id: 't10', title: 'Call back Meridian Hotels', created: at(0, '08:05'), mins: 30, progress: 0, comments: 0, files: 0, status: 'todo', priority: 'high', tag: 'Calls', assignees: ['r2'], due: at(0, '15:30') },
  { id: 't11', title: 'Record product walkthrough', created: at(-9, '10:00'), mins: 140, progress: 100, comments: 7, files: 2, status: 'done', priority: 'medium', tag: 'Content', assignees: ['r5'], due: at(-2, '17:00') },
  { id: 't12', title: 'Sync with marketing on webinar', created: at(-2, '15:00'), mins: 60, progress: 40, comments: 8, files: 1, status: 'progress', priority: 'medium', tag: 'Marketing', assignees: ['me', 'r2'], due: at(2, '14:00') },
]

export const TASK_STATUSES = [
  { id: 'todo', label: 'To do', color: 'var(--muted)' },
  { id: 'progress', label: 'In progress', color: 'var(--accent)' },
  { id: 'review', label: 'In review', color: 'var(--amber)' },
  { id: 'done', label: 'Done', color: 'var(--green)' },
]

/* ---------------- assignments (dashboard card) ---------------- */
export const ASSIGNMENTS = [
  { id: 'a1', tags: ['Proposal', 'Enterprise'], title: 'Prepare a pricing proposal for Lumen Labs', priority: 'High', label: 'Contract review', tone: 'green', assignee: 'r1', done: false },
  { id: 'a2', tags: ['Onboarding', 'Kestrel'], title: 'Plan the kickoff call and training schedule', priority: 'Medium', label: 'Customer success', tone: 'blue', assignee: 'r6', done: false },
  { id: 'a3', tags: ['Renewal', 'Juniper'], title: 'Negotiate a two-year renewal with volume pricing', priority: 'Low', label: 'Finance', tone: 'amber', assignee: 'r4', done: false },
]

/* ---------------- calendar ---------------- */
export const EVENT_TYPES = [
  { id: 'internal', label: 'Internal', color: 'var(--accent)', icon: 'users' },
  { id: 'client', label: 'Client', color: 'var(--red)', icon: 'briefcase' },
  { id: 'demo', label: 'Demo', color: 'var(--green)', icon: 'monitor' },
  { id: 'call', label: 'Call', color: 'var(--amber)', icon: 'phone' },
]

export const EVENTS = [
  { id: 'e1', title: 'Team meeting', date: day(0), start: '12:00', end: '12:30', type: 'internal', tag: 'Weekly sync', location: 'Room 2B', attendees: ['me', 'r1', 'r2', 'r4'] },
  { id: 'e2', title: 'Meeting with new client', date: day(0), start: '12:30', end: '13:30', type: 'client', tag: 'Discovery call', location: 'Video call', attendees: ['me', 'r1'] },
  { id: 'e3', title: 'Product demo — Kestrel', date: day(0), start: '16:30', end: '17:00', type: 'demo', tag: 'Healthcare', location: 'Video call', attendees: ['r5', 'r4'] },
  { id: 'e4', title: 'Pipeline review', date: day(1), start: '10:00', end: '11:00', type: 'internal', tag: 'Forecast', location: 'Room 4A', attendees: ['me', 'r1', 'r2', 'r3', 'r4'] },
  { id: 'e5', title: 'Lunch with Orchid Finance', date: day(2), start: '13:00', end: '14:00', type: 'client', tag: 'Relationship', location: 'Harbor Grill', attendees: ['me', 'r1'] },
  { id: 'e6', title: 'Call — Polar Freight', date: day(2), start: '15:30', end: '16:00', type: 'call', tag: 'Pilot check-in', location: 'Phone', attendees: ['r5'] },
  { id: 'e7', title: 'Board meeting', date: day(3), start: '16:00', end: '17:00', type: 'client', tag: 'Quarterly review', location: '4th floor, room 159', attendees: ['me', 'r2'] },
  { id: 'e8', title: 'Contract signing — Juniper', date: day(-1), start: '11:00', end: '11:30', type: 'client', tag: 'Closing', location: 'Juniper HQ', attendees: ['me', 'r4'] },
  { id: 'e9', title: 'Product webinar', date: day(5), start: '17:00', end: '18:00', type: 'demo', tag: 'Marketing', location: 'Live stream', attendees: ['r2', 'r5'] },
  { id: 'e10', title: 'Onboarding — Halcyon', date: day(-3), start: '09:30', end: '10:30', type: 'demo', tag: 'Success', location: 'Video call', attendees: ['r6'] },
  { id: 'e11', title: 'Renewal call — Kestrel', date: day(8), start: '14:00', end: '14:45', type: 'call', tag: 'Renewal', location: 'Phone', attendees: ['r4'] },
  { id: 'e12', title: 'Hiring sync', date: day(10), start: '11:00', end: '11:30', type: 'internal', tag: 'People', location: 'Room 2B', attendees: ['me', 'r6'] },
  { id: 'e13', title: 'Sales kickoff', date: day(14), start: '09:00', end: '12:00', type: 'internal', tag: 'All hands', location: 'Main hall', attendees: ['me', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6'] },
  { id: 'e14', title: 'Board prep', date: day(-6), start: '15:00', end: '16:00', type: 'internal', tag: 'Planning', location: 'Room 4A', attendees: ['me', 'r2'] },
  { id: 'e15', title: 'Call — Atlas Robotics', date: day(1), start: '15:00', end: '15:30', type: 'call', tag: 'Qualification', location: 'Phone', attendees: ['r5'] },
  { id: 'e16', title: 'Demo — Brightwave', date: day(4), start: '11:00', end: '12:00', type: 'demo', tag: 'Media', location: 'Video call', attendees: ['r2'] },
]

/* the "Board meeting" card on the dashboard */
export const MEETING = {
  event: 'e7',
  title: 'Board meeting',
  with: 'Ava Thompson',
  where: '4th floor, room 159',
  status: 'pending',
}

/* ---------------- notifications ---------------- */
export const NOTIFICATIONS = [
  { id: 'n1', kind: 'event', title: 'Upcoming event', sub: 'Discovery call with Lumen Labs', meta: 'Time: 45 min', when: at(1, '11:00'), end: '11:45', time: minsAgo(4), unread: true },
  { id: 'n2', kind: 'message', title: 'Message', topic: 'Pricing proposal', from: 'Ken Smith', preview: 'Hey team, just wanted to check in and see how the Lumen proposal is coming along…', time: minsAgo(26), unread: true },
  { id: 'n3', kind: 'deal', title: 'Deal won', sub: 'Risk dashboards · Juniper Bank', amount: 72000, time: minsAgo(60 * 20), unread: false },
  { id: 'n4', kind: 'mention', title: 'Mention', sub: 'Rachel mentioned you in Lumen Labs notes', time: minsAgo(60 * 26), unread: false },
  { id: 'n5', kind: 'task', title: 'Task due today', sub: 'Follow up with Lumen Labs at 4:00 PM', time: minsAgo(60 * 30), unread: false },
]

/* ---------------- activity feed ---------------- */
export const ACTIVITY = [
  { id: 'v1', type: 'deal', icon: 'trophy', tone: 'green', title: 'Deal won', body: 'Risk dashboards with Juniper Bank closed at $72,000', who: 'me', time: minsAgo(60 * 20) },
  { id: 'v2', type: 'contact', icon: 'user', tone: 'accent', title: 'New contact', body: 'Nora Evans from Kestrel Health signed up for the webinar', who: 'r3', time: minsAgo(45) },
  { id: 'v3', type: 'email', icon: 'mail', tone: 'blue', title: 'Email opened', body: 'Ava Thompson opened “Lumen Labs — renewal proposal” 3 times', who: 'r1', time: minsAgo(12) },
  { id: 'v4', type: 'task', icon: 'check', tone: 'green', title: 'Task completed', body: 'Prepare demo for Kestrel Health', who: 'r5', time: minsAgo(60 * 3) },
  { id: 'v5', type: 'deal', icon: 'arrowUpRight', tone: 'amber', title: 'Stage changed', body: 'Payments gateway moved to Negotiation', who: 'r1', time: minsAgo(60 * 5) },
  { id: 'v6', type: 'system', icon: 'bolt', tone: 'accent', title: 'Workflow ran', body: '“New lead → Welcome email” sent 14 emails', who: null, time: minsAgo(60 * 6) },
  { id: 'v7', type: 'contact', icon: 'phone', tone: 'blue', title: 'Call logged', body: '18 min call with Lucas Martin (Polar Freight)', who: 'r5', time: minsAgo(60 * 8) },
  { id: 'v8', type: 'deal', icon: 'plus', tone: 'accent', title: 'Deal created', body: 'Energy forecasting · Cobalt Energy · $29,000', who: 'r2', time: minsAgo(60 * 27) },
  { id: 'v9', type: 'deal', icon: 'close', tone: 'red', title: 'Deal lost', body: 'Content studio with Brightwave Media — budget frozen', who: 'r1', time: minsAgo(60 * 30) },
  { id: 'v10', type: 'task', icon: 'calendar', tone: 'amber', title: 'Meeting booked', body: 'Lunch with Orchid Finance', who: 'me', time: minsAgo(60 * 34) },
  { id: 'v11', type: 'system', icon: 'plug', tone: 'green', title: 'Integration connected', body: 'Calsync is now syncing 3 calendars', who: 'me', time: minsAgo(60 * 50) },
  { id: 'v12', type: 'contact', icon: 'star', tone: 'amber', title: 'Lead score jumped', body: 'Mason Wright (Vantage Retail) is now 82 / 100', who: null, time: minsAgo(60 * 52) },
  { id: 'v13', type: 'email', icon: 'send', tone: 'blue', title: 'Sequence finished', body: 'Q4 outbound sequence reached 120 contacts', who: 'r3', time: minsAgo(60 * 75) },
  { id: 'v14', type: 'deal', icon: 'trophy', tone: 'green', title: 'Deal won', body: 'Analytics add-on with Lumen Labs closed at $12,500', who: 'me', time: minsAgo(60 * 76) },
]

/* things that "arrive" while the dashboard is open (live mode) */
export const LIVE_EVENTS = [
  { type: 'email', icon: 'mail', tone: 'blue', title: 'Email opened', body: 'Mia Johnson opened “Cobalt — grid monitoring scope”' },
  { type: 'contact', icon: 'user', tone: 'accent', title: 'New lead', body: 'A visitor from Atlas Robotics booked a demo' },
  { type: 'deal', icon: 'arrowUpRight', tone: 'amber', title: 'Stage changed', body: 'Warehouse analytics moved to Proposal' },
  { type: 'task', icon: 'check', tone: 'green', title: 'Task completed', body: 'Review onboarding emails' },
  { type: 'contact', icon: 'phone', tone: 'blue', title: 'Call logged', body: '9 min call with Elijah Nguyen (Meridian Hotels)' },
  { type: 'system', icon: 'bolt', tone: 'accent', title: 'Workflow ran', body: '“Stale deal reminder” created 3 follow-up tasks' },
  { type: 'email', icon: 'chat', tone: 'pink', title: 'Reply received', body: 'Olivia Chen replied to “Brightwave proposal”' },
]

/* ---------------- inbox ---------------- */
export const EMAILS = [
  {
    id: 'm1', folder: 'inbox', from: 'Ava Thompson', email: 'ava.thompson@lumenlabs.io', company: 'c1', subject: 'Re: Annual platform license', unread: true, starred: true, labels: ['Deal'], time: minsAgo(18),
    body: ['Hi James,', 'Thanks for sending the updated proposal. The team is happy with the scope — we only have one question on the onboarding timeline.', 'Could we start the rollout in two phases, with the sales team going live first? If that works, I think we can sign by Friday.', 'Best,\nAva'],
  },
  {
    id: 'm2', folder: 'inbox', from: 'Ken Smith', email: 'ken@planora.app', company: null, subject: 'Pricing proposal — quick check-in', unread: true, starred: false, labels: ['Internal'], time: minsAgo(26),
    body: ['Hey team,', 'Just wanted to check in and see how the Lumen proposal is coming along. Product can join the call on Thursday if they want a roadmap walkthrough.', 'Ken'],
  },
  {
    id: 'm3', folder: 'inbox', from: 'Mia Johnson', email: 'mia.johnson@cobaltenergy.com', company: 'c8', subject: 'Grid monitoring — security questionnaire', unread: true, starred: false, labels: ['Deal', 'Urgent'], time: minsAgo(60 * 2),
    body: ['Hello,', 'Our security team needs the completed questionnaire before legal review. Could you send it over by Wednesday?', 'Thank you,\nMia'],
  },
  {
    id: 'm4', folder: 'inbox', from: 'Lucas Martin', email: 'lucas.martin@polarfreight.com', company: 'c5', subject: 'Pilot results are in', unread: false, starred: true, labels: ['Customer'], time: minsAgo(60 * 5),
    body: ['Hi James,', 'The fleet tracking pilot cut our dispatch time by 18%. Leadership would like to talk about rolling it out across all regions.', 'Can we set up a call next week?', 'Lucas'],
  },
  {
    id: 'm5', folder: 'inbox', from: 'Olivia Chen', email: 'olivia.chen@brightwave.co', company: 'c2', subject: 'Brand campaign suite — next steps', unread: false, starred: false, labels: ['Deal'], time: minsAgo(60 * 9),
    body: ['Hi there,', 'We reviewed the proposal internally. Could you include a case study from another media company?', 'Thanks,\nOlivia'],
  },
  {
    id: 'm6', folder: 'inbox', from: 'Planora Billing', email: 'billing@planora.app', company: null, subject: 'Your November invoice is ready', unread: false, starred: false, labels: ['Billing'], time: minsAgo(60 * 22),
    body: ['Hi James,', 'Your invoice for November is ready. The total of $588.00 will be charged to the card ending 4242 on the 15th.', '— Planora Billing'],
  },
  {
    id: 'm7', folder: 'inbox', from: 'Daniel Baker', email: 'daniel.baker@juniperbank.com', company: 'c9', subject: 'Signed contract attached', unread: false, starred: true, labels: ['Customer'], time: minsAgo(60 * 28),
    body: ['James,', 'Please find the countersigned contract attached. Looking forward to getting started.', 'Daniel'],
  },
  {
    id: 'm8', folder: 'inbox', from: 'Elijah Nguyen', email: 'elijah.nguyen@meridianhotels.com', company: 'c11', subject: 'Question about guest experience suite', unread: false, starred: false, labels: ['Lead'], time: minsAgo(60 * 50),
    body: ['Hello,', 'Does the guest experience suite integrate with our booking engine? We use a custom system.', 'Elijah'],
  },
  {
    id: 'm9', folder: 'sent', from: 'James Carter', to: 'Ava Thompson', email: 'ava.thompson@lumenlabs.io', company: 'c1', subject: 'Annual platform license — updated proposal', unread: false, starred: false, labels: ['Deal'], time: minsAgo(60 * 24),
    body: ['Hi Ava,', 'As promised, here is the updated proposal with the multi-year discount.', 'James'],
  },
  {
    id: 'm10', folder: 'archive', from: 'Isabella Rossi', email: 'isabella.rossi@halcyon.studio', company: 'c6', subject: 'Thank you!', unread: false, starred: false, labels: ['Customer'], time: minsAgo(60 * 24 * 6),
    body: ['Just wanted to say the onboarding was great. The team loves it.', 'Isabella'],
  },
]

/* ---------------- team chat ---------------- */
export const CHATS = [
  {
    id: 'ch1', with: 'r1', unread: 2,
    messages: [
      { id: 'x1', from: 'r1', text: 'Ava just opened the proposal again 👀', time: minsAgo(40) },
      { id: 'x2', from: 'me', text: 'Nice! Did she ask about the phased rollout?', time: minsAgo(38) },
      { id: 'x3', from: 'r1', text: 'Yes — sales team first, then support in January.', time: minsAgo(35) },
      { id: 'x4', from: 'r1', text: 'I think we can close this week.', time: minsAgo(34) },
    ],
  },
  {
    id: 'ch2', with: 'r2', unread: 0,
    messages: [
      { id: 'x5', from: 'r2', text: 'Roadmap deck is in the shared folder.', time: minsAgo(60 * 3) },
      { id: 'x6', from: 'me', text: 'Thanks Ken, I’ll use it for Thursday.', time: minsAgo(60 * 3 - 4) },
    ],
  },
  {
    id: 'ch3', with: 'r4', unread: 1,
    messages: [
      { id: 'x7', from: 'r4', text: 'Juniper signed! 🎉 Sending the kickoff invite now.', time: minsAgo(60 * 20) },
    ],
  },
  {
    id: 'ch4', with: 'r5', unread: 0,
    messages: [
      { id: 'x8', from: 'me', text: 'Can you join the Atlas call tomorrow at 3?', time: minsAgo(60 * 26) },
      { id: 'x9', from: 'r5', text: 'Sure, I’ll prep the integration questions.', time: minsAgo(60 * 25) },
    ],
  },
  {
    id: 'ch5', with: 'r6', unread: 0,
    messages: [{ id: 'x10', from: 'r6', text: 'Halcyon gave us a 10/10 NPS score.', time: minsAgo(60 * 48) }],
  },
  {
    id: 'ch6', with: 'r3', unread: 0,
    messages: [{ id: 'x11', from: 'r3', text: 'Q4 outbound sequence is done — 120 contacts reached.', time: minsAgo(60 * 75) }],
  },
]

export const AUTO_REPLIES = [
  'Sounds good, I’m on it.',
  'Great — let me check and get back to you in a few minutes.',
  'Thanks! I’ll update the deal notes.',
  'Perfect, adding it to my calendar 📅',
  'Can you share the doc link?',
  'Love it 🙌',
]

/* ---------------- workflows ---------------- */
export const WORKFLOWS = [
  { id: 'w1', name: 'New lead → Welcome email', category: 'Leads', trigger: { icon: 'user', label: 'Lead created' }, steps: [{ icon: 'clock', label: 'Wait 10 min' }, { icon: 'mail', label: 'Send welcome email' }, { icon: 'users', label: 'Assign to SDR' }], enabled: true, runs: 1284, success: 99, last: minsAgo(6) },
  { id: 'w2', name: 'Deal won → Onboarding', category: 'Deals', trigger: { icon: 'trophy', label: 'Deal moved to Won' }, steps: [{ icon: 'check', label: 'Create onboarding tasks' }, { icon: 'chat', label: 'Notify #success' }, { icon: 'receipt', label: 'Send first invoice' }], enabled: true, runs: 86, success: 100, last: minsAgo(60 * 20) },
  { id: 'w3', name: 'Stale deal reminder', category: 'Deals', trigger: { icon: 'clock', label: 'No activity for 14 days' }, steps: [{ icon: 'bell', label: 'Notify owner' }, { icon: 'edit', label: 'Create follow-up task' }], enabled: true, runs: 342, success: 97, last: minsAgo(60 * 6) },
  { id: 'w4', name: 'Meeting booked → Prep brief', category: 'Meetings', trigger: { icon: 'calendar', label: 'Meeting booked' }, steps: [{ icon: 'sparkle', label: 'Enrich contact' }, { icon: 'mail', label: 'Email prep brief' }], enabled: false, runs: 158, success: 94, last: minsAgo(60 * 50) },
  { id: 'w5', name: 'Churn risk alert', category: 'Customers', trigger: { icon: 'heart', label: 'Health score below 40' }, steps: [{ icon: 'bell', label: 'Alert CSM' }, { icon: 'edit', label: 'Create rescue plan task' }, { icon: 'calendar', label: 'Book check-in call' }], enabled: true, runs: 23, success: 100, last: minsAgo(60 * 70) },
  { id: 'w6', name: 'Invoice overdue', category: 'Billing', trigger: { icon: 'receipt', label: 'Invoice 7 days overdue' }, steps: [{ icon: 'send', label: 'Send reminder' }, { icon: 'chat', label: 'Notify finance' }], enabled: false, runs: 41, success: 92, last: minsAgo(60 * 24 * 4) },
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

/* ---------------- integrations ---------------- */
export const INTEGRATIONS = [
  { id: 'i1', name: 'Mailbridge', category: 'Communication', desc: 'Two-way email sync with tracking for opens and replies.', color: '#4a8af4', glyph: 'M', connected: true, popular: true },
  { id: 'i2', name: 'Chatterly', category: 'Communication', desc: 'Post deal updates and alerts to your team channels.', color: '#ec6fae', glyph: 'C', connected: true, popular: true },
  { id: 'i3', name: 'Calsync', category: 'Productivity', desc: 'Sync meetings both ways and share booking links.', color: '#45b88f', glyph: 'C', connected: true, popular: false },
  { id: 'i4', name: 'Payloop', category: 'Finance', desc: 'Send invoices and track payments on every deal.', color: '#6c63f0', glyph: 'P', connected: false, popular: true },
  { id: 'i5', name: 'Meetroom', category: 'Communication', desc: 'One-click video calls with automatic notes.', color: '#2fb7bf', glyph: 'M', connected: false, popular: false },
  { id: 'i6', name: 'Cloudvault', category: 'Productivity', desc: 'Attach files from cloud storage to contacts and deals.', color: '#f0a92e', glyph: 'C', connected: false, popular: false },
  { id: 'i7', name: 'Formcraft', category: 'Marketing', desc: 'Turn website form submissions into new leads.', color: '#e8546a', glyph: 'F', connected: true, popular: true },
  { id: 'i8', name: 'Dialwave', category: 'Communication', desc: 'Call from the browser, record and log every call.', color: '#8b5cf6', glyph: 'D', connected: false, popular: false },
  { id: 'i9', name: 'Hookline', category: 'Developer', desc: 'Send CRM events to any URL with signed webhooks.', color: '#3a3d5c', glyph: 'H', connected: false, popular: false },
  { id: 'i10', name: 'Sheetsy', category: 'Productivity', desc: 'Keep a spreadsheet in sync with your pipeline.', color: '#12a39b', glyph: 'S', connected: false, popular: false },
  { id: 'i11', name: 'Ledgerly', category: 'Finance', desc: 'Push won deals into your accounting books.', color: '#f0743a', glyph: 'L', connected: false, popular: false },
  { id: 'i12', name: 'Inkpad', category: 'Finance', desc: 'Send contracts for e-signature from any deal.', color: '#3d7bf5', glyph: 'I', connected: true, popular: true },
]

/* ---------------- dashboard boards (hero cards) ---------------- */
export const BOARDS = [
  { id: 'b1', title: 'Stay organized', sub: 'A clear structure for your pipeline', art: 'planner', to: 'deals' },
  { id: 'b2', title: 'Sync your contacts', sub: 'Every contact, always in sync', art: 'cards', to: 'contacts' },
  { id: 'b3', title: 'Collaborate and share', sub: 'Share notes with colleagues', art: 'windows', to: 'messages' },
  { id: 'b4', title: 'Automate follow-ups', sub: 'Workflows that never forget', art: 'rocket', to: 'workflows' },
]

/* ---------------- charts ---------------- */
export const KPIS = [
  { id: 'revenue', label: 'Total revenue', value: 284520, delta: 12.4, icon: 'dollar', kind: 'usd', spark: [18, 22, 20, 27, 25, 31, 29, 36, 34, 41, 39, 46] },
  { id: 'leads', label: 'New leads', value: 1284, delta: 8.1, icon: 'users', kind: 'num', spark: [42, 38, 51, 47, 58, 54, 61, 57, 66, 72, 69, 78] },
  { id: 'won', label: 'Deals won', value: 86, delta: 4.2, icon: 'trophy', kind: 'num', spark: [6, 8, 7, 9, 8, 11, 10, 9, 12, 11, 13, 14] },
  { id: 'rate', label: 'Win rate', value: 64.2, delta: -1.3, icon: 'target', kind: 'pct', spark: [68, 66, 67, 65, 66, 64, 65, 63, 65, 64, 63, 64] },
]

export const REVENUE = {
  week: {
    labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    revenue: [9.2, 11.8, 10.4, 14.6, 13.1, 7.4, 8.9],
    target: [10, 10, 11, 11, 12, 8, 8],
  },
  month: {
    labels: Array.from({ length: 30 }, (_, i) => `${i + 1}`),
    revenue: [8, 9.5, 8.6, 10.4, 12.2, 11.1, 9.8, 10.9, 13.5, 12.8, 11.6, 14.2, 15.1, 13.4, 12.7, 14.8, 16.2, 15.3, 13.9, 15.7, 17.4, 16.1, 15.4, 17.9, 18.6, 17.2, 16.4, 18.8, 19.7, 21.2],
    target: Array.from({ length: 30 }, (_, i) => 10 + i * 0.32),
  },
  year: {
    labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
    revenue: [182, 196, 174, 214, 232, 208, 248, 262, 241, 271, 284, 298],
    target: [180, 185, 190, 200, 210, 215, 225, 235, 245, 255, 265, 280],
  },
}

export const LEAD_SOURCES = [
  { name: 'Website', v: 436 },
  { name: 'Referrals', v: 282 },
  { name: 'Social', v: 231 },
  { name: 'Email', v: 180 },
  { name: 'Events', v: 103 },
  { name: 'Other', v: 52 },
]

/* won (up) vs lost (down) revenue per month, in $k */
export const WIN_LOSS = [
  { m: 'Apr', won: 42, lost: 14 },
  { m: 'May', won: 51, lost: 9 },
  { m: 'Jun', won: 38, lost: 18 },
  { m: 'Jul', won: 57, lost: 11 },
  { m: 'Aug', won: 63, lost: 16 },
  { m: 'Sep', won: 49, lost: 21 },
  { m: 'Oct', won: 71, lost: 12 },
  { m: 'Nov', won: 66, lost: 8 },
]

export const TEAM_GOALS = [
  { id: 'calls', label: 'Calls made', value: 312, goal: 400, color: 'var(--accent)' },
  { id: 'meetings', label: 'Meetings held', value: 46, goal: 60, color: 'var(--green)' },
  { id: 'deals', label: 'Deals closed', value: 28, goal: 32, color: 'var(--amber)' },
]

export const CSAT = {
  score: 4.6,
  nps: 62,
  responses: 1284,
  split: [
    { label: 'Promoters', v: 71, color: 'var(--green)' },
    { label: 'Passives', v: 20, color: 'var(--amber)' },
    { label: 'Detractors', v: 9, color: 'var(--red)' },
  ],
}

export const GOAL_CARDS = [
  { id: 'g1', pct: 90, eyebrow: 'Sales target', title: 'Quarterly quota', line1: 'You closed $450k of $500k', line2: 'Almost there — keep going!', tone: 'green' },
  { id: 'g2', pct: 65, eyebrow: 'Follow-ups', title: 'Lead follow-ups', line1: 'You marked 13 of 20', line2: '7 follow-ups left', tone: 'red', action: 'Check' },
]

/* analytics page */
export const FUNNEL = [
  { label: 'Website visitors', v: 12400 },
  { label: 'Leads', v: 3480 },
  { label: 'Qualified', v: 1284 },
  { label: 'Proposals', v: 412 },
  { label: 'Won', v: 86 },
]

const hr = rng(42)
export const HEATMAP = Array.from({ length: 7 }, (_, d) =>
  Array.from({ length: 12 }, (_, h) => {
    const work = d < 5 ? 1 : 0.35
    const peak = 1 - Math.abs(h - 5) / 7
    return Math.round((hr() * 0.5 + peak * 0.7) * work * 40)
  }),
)

export const PLANS = [
  { id: 'starter', name: 'Starter', monthly: 0, yearly: 0, blurb: 'For solo sellers getting organized.', features: ['1 pipeline', '500 contacts', 'Email sync', 'Basic reports'] },
  { id: 'pro', name: 'Pro', monthly: 29, yearly: 24, blurb: 'For growing teams that live in their CRM.', features: ['Unlimited pipelines', '25,000 contacts', 'Workflows & automations', 'Advanced analytics', 'Forecasting'], best: true },
  { id: 'business', name: 'Business', monthly: 59, yearly: 49, blurb: 'For sales orgs that need control and scale.', features: ['Everything in Pro', 'Unlimited contacts', 'Roles & permissions', 'Audit log', 'Priority support'] },
]

export const BILLING_HISTORY = [
  { id: 'INV-2611', date: at(-6), amount: 588, status: 'paid' },
  { id: 'INV-2610', date: at(-36), amount: 588, status: 'paid' },
  { id: 'INV-2609', date: at(-67), amount: 552, status: 'paid' },
  { id: 'INV-2608', date: at(-97), amount: 552, status: 'paid' },
]

export const SEARCH_PROMPTS = [
  'Search or type command',
  'Find “Lumen Labs”…',
  'Create a new deal…',
  'Open overdue tasks…',
  'Show this month’s revenue…',
  'Email Ava Thompson…',
]
