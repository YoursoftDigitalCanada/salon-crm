import { useQuery } from '@tanstack/react-query'
import type { ClientFilter } from '@salon/shared'
import { useApp } from '../../app/store'
import { api } from '../../lib/api'

/** What the clients API returns (apps/api/src/modules/clients/clients.service.ts clientOut). */
export interface Tag {
  id: string
  name: string
  color: string | null
  clients?: number
}
export interface Client {
  id: string
  firstName: string
  lastName: string | null
  name: string
  phone: string | null
  email: string | null
  gender: 'female' | 'male' | 'other' | 'unspecified'
  birthday: string | null
  address: string | null
  source: string | null
  notes: string | null
  preferredStaffId: string | null
  optInMarketing: boolean
  optInWhatsapp: boolean
  optInSms: boolean
  optInEmail: boolean
  visitsCount: number
  totalSpent: string
  lastVisitAt: string | null
  noShowCount: number
  loyaltyPoints: number
  walletBalance: string
  tags: Tag[]
  createdAt: string
}
export interface Segment {
  id: string
  name: string
  filter: ClientFilter
  clients: number
  createdAt: string
}
export interface Page<T> {
  data: T[]
  total: number
  page: number
  limit: number
}

export type ListQuery = ClientFilter & {
  segmentId?: string
  sort?: string
  dir?: 'asc' | 'desc'
  page?: number
  limit?: number
}

/** ?a=1&tagIds=x,y — only the keys that are set. */
export function queryString(q: ListQuery): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') continue
    p.set(k, Array.isArray(v) ? v.join(',') : String(v))
  }
  const s = p.toString()
  return s ? `?${s}` : ''
}

export const clientKeys = {
  all: ['clients'] as const,
  list: (q: ListQuery) => ['clients', 'list', q] as const,
  count: (q: ListQuery) => ['clients', 'count', q] as const,
  one: (id: string) => ['clients', 'one', id] as const,
  tags: ['clients', 'tags'] as const,
  segments: ['clients', 'segments'] as const,
}

export const useTags = (enabled = true) =>
  useQuery({
    queryKey: clientKeys.tags,
    queryFn: () => api<{ data: Tag[] }>('/tags').then((r) => r.data),
    enabled,
  })
export const useSegments = (enabled = true) =>
  useQuery({
    queryKey: clientKeys.segments,
    queryFn: () => api<{ data: Segment[] }>('/segments').then((r) => r.data),
    enabled,
  })

/** How many clients match: one row asked for, the total read. */
export const useClientCount = (q: ListQuery) =>
  useQuery({
    queryKey: clientKeys.count(q),
    queryFn: () => api<Page<Client>>(`/clients${queryString({ ...q, limit: 1 })}`).then((r) => r.total),
  })

/** A date `days` ago, as YYYY-MM-DD in this browser's calendar. */
export function daysAgo(days: number, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Quick views: each is a filter, with a count shown on its tab. */
export const VIEWS = ['all', 'new', 'regulars', 'lapsed', 'birthdays'] as const
export type View = (typeof VIEWS)[number]
export function viewFilter(v: View, now = new Date()): ClientFilter {
  switch (v) {
    case 'new':
      return { createdFrom: daysAgo(30, now) }
    case 'regulars':
      return { minVisits: 5 }
    case 'lapsed':
      return { notSeenDays: 60 }
    case 'birthdays':
      return { birthdayMonth: now.getMonth() + 1 }
    default:
      return {}
  }
}

/** A stable hue per client for the avatar. */
export function hueOf(id: string): number {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360
  return h
}

export interface Toast {
  title: string
  body?: string
  icon?: string
  tone?: string
}
/** The app store (app/store.jsx is untyped): navigation and toasts. */
export const useNav = () => useApp() as unknown as { go: (view: string, param?: string) => void; toast: (t: Toast) => void }
