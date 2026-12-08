import { useQuery } from '@tanstack/react-query'
import type { LeadStageView, LeadView } from '@salon/shared'
import { api } from '../../lib/api'
import { fetchAll, type Page } from '../../lib/paging'

/**
 * Leads (Phase 14; the theme's Deals page): what GET /leads and GET /lead-stages return, the query keys the realtime
 * events refetch (leads.changed → ['leads']), and the small pure helpers the board, list and drawer share.
 */
export type Lead = LeadView
export type Stage = LeadStageView
export interface LeadList {
  data: Lead[]
  total: number
  totalValue: string
  next: string | null
}

export const LEADS_KEY = ['leads'] as const
export const STAGES_KEY = ['leads', 'stages'] as const
export const PEOPLE_KEY = ['leads', 'people'] as const

/** The theme's lane colours, by position among the open stages, then won / lost. */
const OPEN_COLORS = ['var(--accent-2)', 'var(--blue)', 'var(--amber)', 'var(--pink)', 'var(--accent)']
export function stageColor(stages: Pick<Stage, 'id' | 'kind'>[], id: string | null): string {
  const s = stages.find((x) => x.id === id)
  if (!s) return 'var(--muted)'
  if (s.kind === 'won') return 'var(--green)'
  if (s.kind === 'lost') return 'var(--muted)'
  const i = stages.filter((x) => x.kind === 'open').findIndex((x) => x.id === id)
  return OPEN_COLORS[i % OPEN_COLORS.length]!
}
export const stageTone = (kind: string | undefined) => (kind === 'won' ? 'green' : kind === 'lost' ? 'muted' : 'accent')

/** GET /leads?… — only what is set. */
/** Every lead for a /leads path (its `next` cursor followed, up to LIST_CAP), with the first page's total and value. */
export async function fetchLeads(path: string): Promise<{ data: Lead[]; total: number; totalValue: string; capped: boolean }> {
  const r = await fetchAll<Lead, Page<Lead> & { total: number; totalValue: string }>((p) => api(p), path)
  return { data: r.data, total: r.first?.total ?? r.data.length, totalValue: r.first?.totalValue ?? '0', capped: r.capped }
}

export function leadQuery(f: { q?: string; owner?: string; sort?: string; stageId?: string; status?: string }): string {
  const p = new URLSearchParams({ limit: '200' })
  if (f.q?.trim()) p.set('q', f.q.trim())
  if (f.owner && f.owner !== 'all') p.set('owner', f.owner)
  if (f.sort) p.set('sort', f.sort)
  if (f.stageId) p.set('stageId', f.stageId)
  if (f.status) p.set('status', f.status)
  return `?${p.toString()}`
}

/** The KPI strip: open pipeline value, won value (this month in the browser's calendar), counts and the average. */
export function leadKpis(leads: Pick<Lead, 'value' | 'stage' | 'updatedAt'>[], now: number) {
  const n = (v: string) => Number(v) || 0
  const open = leads.filter((l) => !l.stage || l.stage.kind === 'open')
  const month = new Date(now)
  month.setDate(1)
  month.setHours(0, 0, 0, 0)
  const won = leads.filter((l) => l.stage?.kind === 'won')
  const wonMonth = won.filter((l) => Date.parse(l.updatedAt) >= month.getTime())
  const live = leads.filter((l) => l.stage?.kind !== 'lost')
  const sum = (xs: typeof leads) => xs.reduce((a, l) => a + n(l.value), 0)
  const closed = won.length + leads.filter((l) => l.stage?.kind === 'lost').length
  return {
    open: sum(open),
    openCount: open.length,
    wonMonth: sum(wonMonth),
    wonMonthCount: wonMonth.length,
    avg: live.length ? sum(live) / live.length : 0,
    winRate: closed ? won.length / closed : 0,
  }
}

export function useStages(enabled = true) {
  return useQuery({ queryKey: STAGES_KEY, queryFn: () => api<{ data: Stage[] }>('/lead-stages').then((r) => r.data), enabled })
}

/** The salon's active members (owner / assignee pickers): GET /chat/people, which every role can read. */
export interface Person {
  userId: string
  name: string
  role: string
  isYou: boolean
}
export function usePeople() {
  return useQuery({ queryKey: PEOPLE_KEY, queryFn: () => api<{ data: Person[] }>('/chat/people').then((r) => r.data), staleTime: 60_000 })
}
