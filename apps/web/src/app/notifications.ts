import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from './auth'

/** GET /notifications: what the app told me in this salon (low stock since Phase 9). */
export interface ServerNotification {
  id: string
  type: string
  title: string
  body: string | null
  link: string | null
  read: boolean
  at: string
}
export const NOTIFICATIONS_KEY = ['notifications'] as const

/** The bell's notifications from the server, and marking them read (one, or all). */
export function useServerNotifications() {
  const { session } = useAuth()
  const qc = useQueryClient()
  const on = Boolean(session?.tenant?.id)
  const q = useQuery({
    queryKey: [...NOTIFICATIONS_KEY, session?.tenant?.id ?? ''],
    queryFn: () => api<{ unread: number; data: ServerNotification[] }>('/notifications'),
    enabled: on,
    refetchInterval: 120_000,
  })
  const read = useMutation({
    mutationFn: (ids?: string[]) => api('/notifications/read', { body: ids ? { ids } : {} }),
    onSettled: () => void qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
  })
  return { items: on ? (q.data?.data ?? []) : [], read: (ids?: string[]) => read.mutate(ids) }
}
