import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useAuth } from './auth'

/** GET /notifications: what the app told me in this salon (newest first, 50 at most). */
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

/**
 * The bell: my notifications in this salon from the server, and marking them read (one, or all). New ones arrive
 * through the `notifications.changed` socket event (app/realtime.tsx), which refetches this; a slow poll covers a
 * dropped connection.
 */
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
  return {
    items: on ? (q.data?.data ?? []) : [],
    unread: on ? (q.data?.unread ?? 0) : 0,
    loading: on && q.isPending,
    error: on ? q.error : null,
    retry: () => void q.refetch(),
    read: (ids?: string[]) => read.mutate(ids),
    /** Everything read; resolves once the API has done it (rejects if it couldn't). */
    readAll: () => read.mutateAsync(undefined),
  }
}
