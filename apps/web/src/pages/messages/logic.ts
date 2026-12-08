// Team chat's plain logic (no React, no API): grouping, mentions, search, unread. Tested in logic.test.ts.
import type { ChatChannelView, ChatMessageView } from '@salon/shared'

export type Channel = ChatChannelView
export type Message = ChatMessageView
export interface Page {
  data: Message[]
  next: string | null
}

/** The pages (newest first, each newest first) as one list, oldest first, with no message twice. */
export function oldestFirst(pages: Page[] | undefined): Message[] {
  const seen = new Set<string>()
  const out: Message[] = []
  for (const p of pages ?? [])
    for (const m of p.data)
      if (!seen.has(m.id)) {
        seen.add(m.id)
        out.push(m)
      }
  return out.reverse()
}

export type Block = { type: 'day'; key: string; at: number } | { type: 'group'; key: string; from: string; items: Message[] }

const dayOf = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** Day separators, then runs of messages from the same person less than `gap` apart (the theme's grouping). */
export function groupMessages(msgs: Message[], gap = 5 * 60_000): Block[] {
  const blocks: Block[] = []
  let day: string | null = null
  let group: Extract<Block, { type: 'group' }> | null = null
  for (const m of msgs) {
    const at = Date.parse(m.at)
    const d = dayOf(at)
    if (d !== day) {
      blocks.push({ type: 'day', key: `d-${d}`, at })
      day = d
      group = null
    }
    const prev = group?.items[group.items.length - 1]
    if (group && prev && group.from === m.userId && at - Date.parse(prev.at) < gap) group.items.push(m)
    else {
      group = { type: 'group', key: `g-${m.id}`, from: m.userId, items: [m] }
      blocks.push(group)
    }
  }
  return blocks
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Who a message @-mentions among the channel's people: "@Full Name" or "@First" (any case), at the start or after a
 * space, and not followed by a letter. Never me.
 */
export function mentionedIds(body: string, people: { userId: string; name: string }[], me: string): string[] {
  const out = new Set<string>()
  for (const p of people) {
    if (p.userId === me || !p.name.trim()) continue
    const first = p.name.trim().split(/\s+/)[0]!
    for (const n of new Set([p.name.trim(), first])) {
      if (new RegExp(`(^|\\s)@${escape(n)}(?![\\p{L}\\p{N}])`, 'iu').test(body)) out.add(p.userId)
    }
  }
  return [...out]
}

/** The list filtered by a search: a channel's name, a person in it, or its last message. */
export function filterChannels(list: Channel[], term: string): Channel[] {
  const q = term.trim().toLowerCase()
  if (!q) return list
  return list.filter((c) => c.name.toLowerCase().includes(q) || c.members.some((m) => m.name.toLowerCase().includes(q)) || (c.lastMessage?.body.toLowerCase().includes(q) ?? false))
}

/** Unread messages in every channel except the one open (it is being read). */
export function unreadTotal(list: Channel[], openId: string | null): number {
  return list.reduce((s, c) => s + (c.id === openId ? 0 : c.unread), 0)
}
