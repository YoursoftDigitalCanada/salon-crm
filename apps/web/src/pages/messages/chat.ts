// Team chat on the API (Phase 14; PLAN.md §2J "Messages: internal team chat, channels + DMs"): the queries the
// Messages page uses. The plain logic behind it is in logic.ts (tested without a browser).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useAuth } from '../../app/auth'
import { api } from '../../lib/api'
import type { Channel, Page } from './logic'

export * from './logic'
export interface Person {
  userId: string
  name: string
  role: string
  isYou: boolean
}

/** Everything chat: the realtime events (chat.message, chat.changed, chat.read) invalidate this key. */
export const CHAT_KEY = ['chat'] as const
const PAGE = 50

export function useChannels() {
  const { session } = useAuth()
  return useQuery({
    queryKey: [...CHAT_KEY, 'channels', session?.tenant?.id ?? ''],
    queryFn: () => api<{ data: Channel[] }>('/chat/channels').then((r) => r.data),
  })
}

export function usePeople() {
  const { session } = useAuth()
  return useQuery({
    queryKey: [...CHAT_KEY, 'people', session?.tenant?.id ?? ''],
    queryFn: () => api<{ data: Person[] }>('/chat/people').then((r) => r.data),
    staleTime: 60_000,
  })
}

/** A channel's messages, newest page first; `fetchNextPage` loads older ones. */
export function useMessages(channelId: string | null) {
  return useInfiniteQuery({
    queryKey: [...CHAT_KEY, 'messages', channelId ?? ''],
    enabled: Boolean(channelId),
    initialPageParam: '',
    queryFn: ({ pageParam }) => api<Page>(`/chat/channels/${channelId}/messages?limit=${PAGE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: (last) => last.next ?? undefined,
  })
}

