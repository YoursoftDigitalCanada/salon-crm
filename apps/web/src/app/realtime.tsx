/* eslint-disable react-refresh/only-export-components */
import { useQueryClient } from '@tanstack/react-query'
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'
import { io, type Socket } from 'socket.io-client'
import { adoptSession, API_ORIGIN, endImpersonation, getAccessToken, isImpersonating } from '../lib/api'
import { useAuth } from './auth'

const SocketContext = createContext<Socket | null>(null)

/** The live socket for this salon (null while signed out or connecting). */
export const useSocket = () => useContext(SocketContext)

/**
 * One Socket.IO connection per signed-in session and salon (PLAN.md §3 realtime). The server puts it in the salon's,
 * the person's and the session's rooms; a new token or salon means a new connection.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { session, reload } = useAuth()
  const qc = useQueryClient()
  const [socket, setSocket] = useState<Socket | null>(null)
  const tenantId = session?.tenant?.id
  const userId = session?.user.id

  useEffect(() => {
    if (!userId || !tenantId) return
    const s = io(API_ORIGIN, {
      path: '/socket.io',
      withCredentials: true,
      transports: ['websocket', 'polling'],
      // Read the token on every (re)connect so a refreshed token is used.
      auth: (cb) => cb({ token: getAccessToken() }),
    })
    const refresh = () => {
      void qc.invalidateQueries()
      // While impersonating, reload() keeps the impersonated session (lib/api refreshSession): never the admin's.
      void reload().catch(() => undefined)
    }
    s.on('tenant.updated', refresh)
    // Setup changes (branches, services, staff…): their panels refetch.
    s.on('settings.changed', () => void qc.invalidateQueries({ queryKey: ['settings'] }))
    s.on('team.changed', () => void qc.invalidateQueries({ queryKey: ['team'] }))
    // Clients, imports and exports: lists, counts, profiles and job progress refetch.
    for (const ev of ['clients.changed', 'imports.changed', 'exports.changed']) s.on(ev, () => void qc.invalidateQueries({ queryKey: ['clients'] }))
    // Appointments booked or moved along anywhere: the calendar, open details and free times refetch.
    s.on('appointments.changed', () => void qc.invalidateQueries({ queryKey: ['calendar'] }))
    // A sale at another till changes the sales list and what should be in the drawer.
    s.on('sales.changed', () => {
      void qc.invalidateQueries({ queryKey: ['sales'] })
      void qc.invalidateQueries({ queryKey: ['register'] })
      void qc.invalidateQueries({ queryKey: ['inventory'] })
      void qc.invalidateQueries({ queryKey: ['commissions'] })
      // A client's visits, spend and loyalty points move with their sales.
      void qc.invalidateQueries({ queryKey: ['clients'] })
    })
    s.on('commissions.changed', () => void qc.invalidateQueries({ queryKey: ['commissions'] }))
    s.on('register.changed', () => void qc.invalidateQueries({ queryKey: ['register'] }))
    // Stock: changed by hand, and by sales (products off the shelf, back on a refund or void).
    s.on('inventory.changed', () => void qc.invalidateQueries({ queryKey: ['inventory'] }))
    // The bell: something new for me (Phase 14: the notifier tells each person's own room once it commits).
    s.on('notifications.changed', () => void qc.invalidateQueries({ queryKey: ['notifications'] }))
    // Team chat: a message posted, edited or deleted; a channel made or its people changed; read on another tab.
    s.on('chat.message', (p: { channelId?: string }) => {
      void qc.invalidateQueries({ queryKey: ['chat', 'channels'] })
      void qc.invalidateQueries({ queryKey: ['chat', 'messages', p?.channelId ?? ''] })
    })
    s.on('chat.changed', () => void qc.invalidateQueries({ queryKey: ['chat'] }))
    s.on('chat.read', () => void qc.invalidateQueries({ queryKey: ['chat', 'channels'] }))
    // Leads, tasks and the activity feed (Phase 14).
    s.on('leads.changed', () => void qc.invalidateQueries({ queryKey: ['leads'] }))
    s.on('tasks.changed', () => void qc.invalidateQueries({ queryKey: ['tasks'] }))
    s.on('activity.changed', () => void qc.invalidateQueries({ queryKey: ['activity'] }))
    // A team member linked or unlinked their phone from WhatsApp itself (review log #69).
    s.on('team_whatsapp.changed', () => void qc.invalidateQueries({ queryKey: ['me', 'whatsapp-alerts'] }))
    // A team member linked their own Telegram chat from Telegram itself (Phase 17, acceptance #8).
    s.on('team_telegram.changed', () => void qc.invalidateQueries({ queryKey: ['me', 'telegram-alerts'] }))
    // The message log: a message sent, failed or tried again.
    s.on('notifications.log', () => void qc.invalidateQueries({ queryKey: ['messaging'] }))
    // Workflows changed or one ran: the list, its counts and the open run log refetch.
    for (const ev of ['workflows.changed', 'workflows.run']) s.on(ev, () => void qc.invalidateQueries({ queryKey: ['workflows'] }))
    s.on('campaigns.changed', () => void qc.invalidateQueries({ queryKey: ['campaigns'] }))
    // The Inbox: a message in or out (and its delivery), a conversation read, given, snoozed or closed; quick replies.
    for (const ev of ['inbox.message', 'inbox.changed', 'inbox.read', 'inbox.quick']) s.on(ev, () => void qc.invalidateQueries({ queryKey: ['inbox'] }))
    // The waitlist: an offer made, taken, passed on or run out.
    s.on('waitlist.changed', () => void qc.invalidateQueries({ queryKey: ['calendar', 'waitlist'] }))
    s.on('walk_ins.changed', () => void qc.invalidateQueries({ queryKey: ['calendar', 'walk-ins'] }))
    s.on('membership.changed', refresh)
    // An impersonation's session ended (stopped from the panel, or expired): the admin's own session comes back.
    s.on('session.ended', () => (isImpersonating() ? void endImpersonation().catch(() => undefined) : adoptSession(null, 'expired')))
    s.on('connect_error', (err: Error & { data?: { code?: string } }) => {
      const code = err.data?.code
      if ((code === 'SESSION_EXPIRED' || code === 'UNAUTHENTICATED') && isImpersonating()) void endImpersonation().catch(() => undefined)
      else if (code === 'SESSION_EXPIRED' || code === 'UNAUTHENTICATED') void reload().catch(() => undefined)
      else if (code === 'NO_ACCESS' || code === 'TENANT_SUSPENDED') s.disconnect()
    })
    // Published once connected, so consumers only see a live socket.
    s.on('connect', () => setSocket(s))
    return () => {
      s.removeAllListeners()
      s.disconnect()
      setSocket(null)
    }
    // reload changes with the salon id, which is already a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, tenantId, qc])

  return <SocketContext.Provider value={socket}>{children}</SocketContext.Provider>
}
