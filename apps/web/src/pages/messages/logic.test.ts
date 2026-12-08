import { describe, expect, it } from 'vitest'
import { type Channel, filterChannels, groupMessages, type Message, mentionedIds, oldestFirst, unreadTotal } from './logic'

const msg = (id: string, userId: string, at: string, body = id): Message => ({ id, channelId: 'c', userId, body, at, editedAt: null, deleted: false })
const ch = (id: string, over: Partial<Channel> = {}): Channel => ({ id, kind: 'channel', name: id, withUserId: null, members: [], unread: 0, lastMessage: null, lastReadAt: null, ...over })

describe('oldestFirst', () => {
  it('turns newest-first pages into one oldest-first list without repeats', () => {
    const pages = [
      { data: [msg('d', 'u', '2026-12-08T10:03:00Z'), msg('c', 'u', '2026-12-08T10:02:00Z')], next: 'x' },
      { data: [msg('c', 'u', '2026-12-08T10:02:00Z'), msg('b', 'u', '2026-12-08T10:01:00Z'), msg('a', 'u', '2026-12-08T10:00:00Z')], next: null },
    ]
    expect(oldestFirst(pages).map((m) => m.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(oldestFirst(undefined)).toEqual([])
  })
})

describe('groupMessages', () => {
  it('a day separator per day; runs by the same person under 5 minutes apart', () => {
    const blocks = groupMessages([
      msg('1', 'ana', '2026-12-07T10:00:00'),
      msg('2', 'ana', '2026-12-07T10:04:00'),
      msg('3', 'ana', '2026-12-07T10:10:00'),
      msg('4', 'ben', '2026-12-07T10:11:00'),
      msg('5', 'ben', '2026-12-08T09:00:00'),
    ])
    expect(blocks.map((b) => (b.type === 'day' ? 'day' : `${b.from}:${b.items.map((m) => m.id).join('')}`))).toEqual(['day', 'ana:12', 'ana:3', 'ben:4', 'day', 'ben:5'])
  })
})

describe('mentionedIds', () => {
  const people = [
    { userId: 'me', name: 'Maya Shah' },
    { userId: 'a', name: 'Asha Rao' },
    { userId: 'b', name: 'Bela' },
    { userId: 'c', name: 'Asha Kumar' },
  ]
  it('finds @First and @Full Name in any case, not inside words or e-mails, never me', () => {
    expect(mentionedIds('@bela can you cover?', people, 'me')).toEqual(['b'])
    expect(mentionedIds('thanks @Asha Rao!', people, 'me').sort()).toEqual(['a', 'c'])
    expect(mentionedIds('mail bela@example.com or @Belinda', people, 'me')).toEqual([])
    expect(mentionedIds('@Maya note to self', people, 'me')).toEqual([])
    expect(mentionedIds('no mentions here', people, 'me')).toEqual([])
  })
})

describe('the channel list', () => {
  const list = [
    ch('g', { kind: 'general', name: 'General', unread: 2 }),
    ch('d', { kind: 'dm', name: 'Asha Rao', unread: 3, members: [{ userId: 'a', name: 'Asha Rao' }] }),
    ch('o', { name: 'Ops', lastMessage: { id: 'm', userId: 'a', body: 'Stock count tonight', at: '2026-12-08T10:00:00Z' } }),
  ]
  it('search by name, a person in it, or the last message', () => {
    expect(filterChannels(list, 'asha').map((c) => c.id)).toEqual(['d'])
    expect(filterChannels(list, 'STOCK').map((c) => c.id)).toEqual(['o'])
    expect(filterChannels(list, '  ').map((c) => c.id)).toEqual(['g', 'd', 'o'])
  })
  it('unread counts every channel but the open one', () => {
    expect(unreadTotal(list, null)).toBe(5)
    expect(unreadTotal(list, 'd')).toBe(2)
  })
})
