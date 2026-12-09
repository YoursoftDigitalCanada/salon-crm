// The Inbox (PLAN.md §2J "unified two-way client conversations … with assign/close/snooze, quick replies", review log
// #49-50, #59): texts, WhatsApp, Telegram and Viber messages from clients, newest first, by status, channel and who has them; a
// conversation is read and answered here, given to someone, snoozed, closed, and linked to a client.
// Built on the theme's Inbox page (folders, list, reading pane, compose with quick replies).
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ConversationStatus, INBOX_CHANNELS, INBOX_REPLY_MAX, INBOX_START_CHANNELS, type InboxChannel, QUICK_REPLY_LIMITS, quickReplySaveSchema, SNOOZE_MAX_DAYS } from '@salon/shared'
import { useAuth } from '../../app/auth'
import { Alert, apiFields, useErrorText } from '../../auth/kit'
import { Avatar, Card, Chip, Empty, Icon, Menu, type MenuEntry, Modal, PageHead, SearchInput, Segmented, Select } from '../../components/typed'
import { api } from '../../lib/api'
import { cx } from '../../lib/format'
import { useMedia, useNow } from '../../lib/hooks'
import { type Client, hueOf, type Page, useNav } from '../clients/data'
import { Confirm } from '../settings/common'
import AutomationOffBanner from '../../components/AutomationOffBanner'
import '../../styles/pages/inbox.css'
import './inbox.css'

type Folder = ConversationStatus | 'all'
type Assigned = 'any' | 'me' | 'unassigned'
export interface Conversation {
  id: string
  channel: InboxChannel
  address: string | null
  name: string | null
  client: { id: string; name: string } | null
  contactName: string | null
  status: ConversationStatus
  snoozedUntil: string | null
  assignee: { id: string; name: string } | null
  unread: number
  lastMessageAt: string | null
  last: { body: string | null; direction: string; at: string } | null
  /** WhatsApp: the end of Meta's 24 hours for a free reply (null: the client hasn't written). */
  replyUntil: string | null
  /** WhatsApp with AI replies (review log #62): the bot stays quiet here until then (the team has the chat). */
  botPausedUntil: string | null
}
interface ListPage {
  data: Conversation[]
  next: string | null
  counts: Partial<Record<ConversationStatus, number>> & { unread: number }
}
interface Message {
  id: string
  direction: 'inbound' | 'outbound'
  type: string
  /** WhatsApp photos, voice notes, files, places: what they are (Meta's media isn't downloaded yet). */
  attachments: { kind: string; filename?: string | null; transcript?: string }[]
  body: string | null
  status: string
  error: string | null
  by: string | null
  /** Written by the WhatsApp bot (review log #62). */
  bot: boolean
  at: string
}
interface Quick {
  id: string
  title: string
  body: string
}
interface Member {
  id: string
  name: string
  isYou: boolean
}

const KEY = ['inbox'] as const
const FOLDERS: { id: Folder; icon: string }[] = [
  { id: 'open', icon: 'inbox' },
  { id: 'snoozed', icon: 'clock' },
  { id: 'closed', icon: 'checkCircle' },
  { id: 'all', icon: 'list' },
]
const CHANNEL_ICON: Record<InboxChannel, string> = { sms: 'chat', whatsapp: 'comment', telegram: 'send', viber: 'phone' }
/** The kinds of WhatsApp message the Inbox names (others read "Message"). */
const WA_KINDS = ['image', 'sticker', 'video', 'voice', 'audio', 'document', 'location', 'contacts', 'interactive', 'button', 'deleted'] as const
const HOUR = 3_600_000

/** "2026-12-08T14:30" (a datetime-local input's value) for a moment, in this browser's time. */
const localInput = (ms: number) => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}
/** Tomorrow (or in `days`) at 9 in the morning, this browser's time. */
const morning = (days: number) => {
  const d = new Date()
  d.setDate(d.getDate() + days)
  d.setHours(9, 0, 0, 0)
  return d.getTime()
}

function useTeam() {
  return useQuery({ queryKey: [...KEY, 'team'], queryFn: () => api<{ data: Member[] }>('/inbox/team').then((r) => r.data), staleTime: 60_000 })
}
function useQuickReplies() {
  return useQuery({ queryKey: [...KEY, 'quick'], queryFn: () => api<{ data: Quick[] }>('/inbox/quick-replies').then((r) => r.data) })
}

/** Today: the time; this year: day and month; before: the date. */
function useStamp() {
  const { i18n } = useTranslation()
  const lang = i18n.resolvedLanguage
  const time = new Intl.DateTimeFormat(lang, { timeStyle: 'short' })
  const day = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' })
  const full = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' })
  return {
    short: (iso: string) => {
      const d = new Date(iso)
      const now = new Date()
      return d.toDateString() === now.toDateString() ? time.format(d) : day.format(d)
    },
    full: (iso: string) => full.format(new Date(iso)),
  }
}

/* ---------------- page ---------------- */
export default function InboxPage({ param }: { param?: string }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const narrow = useMedia('(max-width: 860px)') as boolean
  const [folder, setFolder] = useState<Folder>('open')
  const [channel, setChannel] = useState<InboxChannel | null>(null)
  const [assigned, setAssigned] = useState<Assigned>('any')
  const [q, setQ] = useState('')
  const [term, setTerm] = useState('')
  const [openId, setOpenId] = useState<string | null>(param ?? null)
  const [starting, setStarting] = useState(false)
  const [managing, setManaging] = useState(false)

  // Search waits for a pause in typing.
  useEffect(() => {
    const id = window.setTimeout(() => setTerm(q.trim()), 250)
    return () => window.clearTimeout(id)
  }, [q])

  const params = new URLSearchParams({ status: folder, assigned })
  if (channel) params.set('channel', channel)
  if (term) params.set('q', term)
  const list = useInfiniteQuery({
    queryKey: [...KEY, 'list', params.toString()],
    queryFn: ({ pageParam }) => api<ListPage>(`/inbox?${params.toString()}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (p) => p.next ?? undefined,
    placeholderData: keepPreviousData,
  })
  const rows = list.data?.pages.flatMap((p) => p.data) ?? []
  const counts = list.data?.pages[0]?.counts ?? { unread: 0 }
  const countOf = (f: Folder) => (f === 'all' ? (counts.open ?? 0) + (counts.snoozed ?? 0) + (counts.closed ?? 0) : (counts[f] ?? 0))

  const showList = !narrow || !openId
  const showReader = !narrow || !!openId
  const pick = (f: Folder) => {
    setFolder(f)
    setOpenId(null)
  }

  return (
    <div className="ib-page">
      <PageHead title={t('inbox.title')} sub={counts.unread ? t('inbox.unreadSub', { count: counts.unread }) : t('inbox.zero')}>
        <button type="button" className="btn outline" onClick={() => setManaging(true)}>
          <Icon name="bolt" size={17} /> {t('inbox.quick.manage')}
        </button>
        <button type="button" className="btn accent" onClick={() => setStarting(true)}>
          <Icon name="edit" size={17} /> {t('inbox.new')}
        </button>
      </PageHead>
      <AutomationOffBanner />
      {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}

      <div className={cx('ib', narrow && openId && 'reading')}>
        <Card className="ib-folders" d={0}>
          <nav className="ib-fnav" aria-label={t('inbox.folders')}>
            {FOLDERS.map((f, i) => (
              <button key={f.id} type="button" className={cx('ib-folder rv', folder === f.id && 'on')} style={{ '--i': i } as React.CSSProperties} onClick={() => pick(f.id)} aria-current={folder === f.id ? 'page' : undefined}>
                <Icon name={f.icon} size={18} />
                <span>{t(`inbox.folder.${f.id}`)}</span>
                {f.id === 'open' && counts.unread ? <em className="hot">{counts.unread}</em> : f.id !== 'open' && countOf(f.id) ? <em>{countOf(f.id)}</em> : null}
              </button>
            ))}
          </nav>
          <p className="ib-sec rv" style={{ '--i': 5 } as React.CSSProperties}>
            {t('inbox.channel')}
          </p>
          <div className="ib-labels" role="group" aria-label={t('inbox.channel')}>
            {INBOX_CHANNELS.map((c, i) => (
              <button key={c} type="button" className={cx('ib-label rv', channel === c && 'on')} style={{ '--i': 6 + i, '--lt': 'var(--accent)' } as React.CSSProperties} onClick={() => setChannel((x) => (x === c ? null : c))} aria-pressed={channel === c}>
                <i />
                <span>{t(`messaging.channels.${c}`)}</span>
              </button>
            ))}
          </div>
          <p className="ib-sec rv" style={{ '--i': 9 } as React.CSSProperties}>
            {t('inbox.assigned')}
          </p>
          <div className="ib-labels" role="group" aria-label={t('inbox.assigned')}>
            {(['any', 'me', 'unassigned'] as const).map((v, i) => (
              <button key={v} type="button" className={cx('ib-label rv', assigned === v && 'on')} style={{ '--i': 10 + i, '--lt': 'var(--green)' } as React.CSSProperties} onClick={() => setAssigned(v)} aria-pressed={assigned === v}>
                <i />
                <span>{t(`inbox.assign.${v}`)}</span>
              </button>
            ))}
          </div>
        </Card>

        {showList ? (
          <Card className="ib-list" d={80}>
            <header className="ib-lhead rv" style={{ '--i': 0 } as React.CSSProperties}>
              <div>
                <h3>{t(`inbox.folder.${folder}`)}</h3>
                <small>{t('inbox.conversations', { count: rows.length })}</small>
              </div>
              <div className="ib-fsel">
                <Select label={t('inbox.folders')} value={folder} onChange={(v: Folder) => pick(v)} options={FOLDERS.map((f) => ({ value: f.id, label: t(`inbox.folder.${f.id}`), icon: f.icon }))} align="end" />
              </div>
            </header>
            <SearchInput value={q} onChange={setQ} placeholder={t('inbox.search')} className="rv ib-search" />
            <ul className="ib-items" aria-label={t('inbox.list')}>
              {rows.map((c, i) => (
                <li key={c.id} style={{ '--i': i } as React.CSSProperties}>
                  <ListItem c={c} on={openId === c.id} onOpen={() => setOpenId(c.id)} />
                </li>
              ))}
            </ul>
            {list.hasNextPage ? (
              <button type="button" className="btn sm ghost ib-more" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
                {t('inbox.loadMore')}
              </button>
            ) : null}
            {list.data && !rows.length ? <Empty icon={term ? 'search' : 'inbox'} title={term ? t('inbox.noResults', { q: term }) : t('inbox.empty')} body={term ? t('inbox.noResultsBody') : t('inbox.emptyBody')} /> : null}
          </Card>
        ) : null}

        {showReader ? (
          <Card className="ib-read" d={160}>
            {openId ? (
              <Reader key={openId} id={openId} narrow={narrow} onBack={() => setOpenId(null)} onGone={() => setOpenId(null)} />
            ) : (
              <div className="ib-none">
                <span className="ib-none-art rv" style={{ '--i': 0 } as React.CSSProperties}>
                  <Icon name="inbox" size={34} />
                  <i />
                </span>
                <h3 className="rv" style={{ '--i': 1 } as React.CSSProperties}>
                  {t('inbox.pick')}
                </h3>
                <p className="rv" style={{ '--i': 2 } as React.CSSProperties}>
                  {t('inbox.pickBody')}
                </p>
              </div>
            )}
          </Card>
        ) : null}
      </div>

      {starting ? (
        <StartDialog
          onClose={() => setStarting(false)}
          onStarted={(id) => {
            setStarting(false)
            setFolder('open')
            setOpenId(id)
          }}
        />
      ) : null}
      {managing ? <QuickReplies onClose={() => setManaging(false)} /> : null}
    </div>
  )
}

function ListItem({ c, on, onOpen }: { c: Conversation; on: boolean; onOpen: () => void }) {
  const { t } = useTranslation()
  const stamp = useStamp()
  const name = c.name ?? t('inbox.unknown')
  const prev = c.last ? `${c.last.direction === 'outbound' ? t('inbox.you') : ''}${c.last.body ?? t('inbox.wa.attachment')}` : t('inbox.noMessages')
  return (
    <div
      role="button"
      tabIndex={0}
      className={cx('ib-item', c.unread > 0 && 'unread', on && 'on')}
      onClick={onOpen}
      onKeyDown={(ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          onOpen()
        }
      }}
      aria-label={name}
      data-testid="ib-item"
    >
      <Avatar name={name} hue={hueOf(name)} size={40} />
      <div className="ib-item-main">
        <div className="ib-row1">
          <strong>{name}</strong>
          {c.lastMessageAt ? <time>{stamp.short(c.lastMessageAt)}</time> : null}
        </div>
        <p className="ib-prev">{prev}</p>
        <div className="ib-meta">
          <Chip tone="muted" className="sm">
            <Icon name={CHANNEL_ICON[c.channel]} size={11} /> {t(`messaging.channels.${c.channel}`)}
          </Chip>
          {c.status === 'snoozed' ? (
            <Chip tone="amber" className="sm">
              {t('inbox.folder.snoozed')}
            </Chip>
          ) : c.status === 'closed' ? (
            <Chip tone="green" className="sm">
              {t('inbox.folder.closed')}
            </Chip>
          ) : null}
          {c.assignee ? <span className="ib-count">{c.assignee.name}</span> : null}
          {c.unread ? (
            <span className="ib-count ib-unread" aria-label={t('inbox.unreadCount', { count: c.unread })}>
              {c.unread}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/* ---------------- reading pane ---------------- */
function Reader({ id, narrow, onBack, onGone }: { id: string; narrow: boolean; onBack: () => void; onGone: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const { toast, go } = useNav()
  const { session } = useAuth()
  const qc = useQueryClient()
  const stamp = useStamp()
  const team = useTeam()
  const quick = useQuickReplies()
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [linking, setLinking] = useState(false)
  const [snoozing, setSnoozing] = useState(false)
  const [unlinking, setUnlinking] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)

  const conv = useQuery({ queryKey: [...KEY, 'one', id], queryFn: () => api<Conversation>(`/inbox/${id}`), retry: false })
  const msgs = useInfiniteQuery({
    queryKey: [...KEY, 'one', id, 'messages'],
    queryFn: ({ pageParam }) => api<{ data: Message[]; more: boolean }>(`/inbox/${id}/messages${pageParam ? `?before=${pageParam}` : ''}`),
    initialPageParam: '',
    getNextPageParam: (p) => (p.more && p.data[0] ? p.data[0].id : undefined),
  })
  // Pages come newest first; each page is oldest to newest.
  const messages = [...(msgs.data?.pages ?? [])].reverse().flatMap((p) => p.data)
  const lastId = messages[messages.length - 1]?.id
  useEffect(() => {
    const el = scroller.current
    if (el && lastId) el.scrollTo({ top: el.scrollHeight })
  }, [lastId])

  const refresh = () => void qc.invalidateQueries({ queryKey: KEY })
  const change = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<Conversation>(`/inbox/${id}`, { method: 'PATCH', body }),
    onSuccess: (c, body) => {
      refresh()
      const what =
        'status' in body ? (body.status === 'closed' ? 'closed' : 'reopened') : 'snoozedUntil' in body ? 'snoozed' : 'assigneeUserId' in body ? 'assigned' : 'bot' in body ? (body.bot === 'pause' ? 'botPaused' : 'botResumed') : 'linked'
      toast({ title: t(`inbox.done.${what}`, { name: c.name ?? '', who: c.assignee?.name ?? t('inbox.nobody') }), icon: 'check' })
    },
    onError: (err) => toast({ title: Object.values(apiFields(err))[0] ?? errorText(err), icon: 'info', tone: 'danger' }),
  })
  const send = useMutation({
    mutationFn: (body: string) => api<{ id: string }>(`/inbox/${id}/messages`, { body: { body } }),
    onSuccess: () => {
      setDraft('')
      setError(null)
      refresh()
    },
    onError: (err) => setError(Object.values(apiFields(err))[0] ?? errorText(err)),
  })
  // WhatsApp takes a free reply only in the 24 hours after the client's last message (Meta's rule).
  const now = useNow(30_000)
  const waClosed = conv.data?.channel === 'whatsapp' && (!conv.data.replyUntil || Date.parse(conv.data.replyUntil) <= now)
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    const body = draft.trim()
    if (!body || send.isPending || waClosed) return
    if (body.length > INBOX_REPLY_MAX) return setError(t('inbox.tooLong', { max: INBOX_REPLY_MAX }))
    send.mutate(body)
  }

  if (conv.error) {
    return (
      <div className="ib-none">
        <Alert tone="error">{errorText(conv.error)}</Alert>
        <button type="button" className="btn soft" onClick={onGone}>
          {t('inbox.back')}
        </button>
      </div>
    )
  }
  const c = conv.data
  if (!c) return <div className="ib-reader" aria-busy="true" />
  const name = c.name ?? t('inbox.unknown')
  const first = name.split(' ')[0]
  const me = session?.user?.id

  const assignItems: MenuEntry[] = [
    ...(team.data ?? []).filter((m) => m.id !== c.assignee?.id).map((m) => ({ label: m.isYou ? t('inbox.assignMe') : m.name, icon: 'user', run: () => change.mutate({ assigneeUserId: m.id }) })),
    ...(c.assignee ? (['divider', { label: t('inbox.unassign'), icon: 'close', run: () => change.mutate({ assigneeUserId: null }) }] as const) : []),
  ]
  const snoozeItems: MenuEntry[] = [
    { label: t('inbox.snooze.hours', { count: 3 }), icon: 'clock', run: () => change.mutate({ snoozedUntil: new Date(Date.now() + 3 * HOUR).toISOString() }) },
    { label: t('inbox.snooze.tomorrow'), icon: 'clock', run: () => change.mutate({ snoozedUntil: new Date(morning(1)).toISOString() }) },
    { label: t('inbox.snooze.week'), icon: 'clock', run: () => change.mutate({ snoozedUntil: new Date(morning(7)).toISOString() }) },
    'divider',
    { label: t('inbox.snooze.pick'), icon: 'calendar', run: () => setSnoozing(true) },
  ]

  return (
    <div className="ib-reader">
      <header className="ib-rhead">
        {narrow ? (
          <button type="button" className="icon-btn sm" onClick={onBack} aria-label={t('inbox.back')}>
            <Icon name="arrowLeft" size={18} />
          </button>
        ) : null}
        <div className="ib-who">
          <Avatar name={name} hue={hueOf(name)} size={40} />
          <div>
            <strong data-testid="ib-name">{name}</strong>
            <small>
              <Icon name={CHANNEL_ICON[c.channel]} size={12} /> {t(`messaging.channels.${c.channel}`)}
              {c.address && (c.channel === 'sms' || (c.channel === 'whatsapp' && c.address.startsWith('+'))) ? ` · ${c.address}` : ''}
              {c.client ? (
                <>
                  {' · '}
                  <button type="button" className="ib-link" onClick={() => go('contacts', c.client!.id)}>
                    {t('inbox.profile')}
                  </button>
                </>
              ) : null}
            </small>
          </div>
        </div>
        <div className="ib-rtools">
          <Menu label={t('inbox.assignTo')} icon="user" align="end" items={assignItems} />
          {c.status !== 'closed' ? <Menu label={t('inbox.snoozeIt')} icon="clock" align="end" items={snoozeItems} /> : null}
          {c.status === 'closed' ? (
            <button type="button" className="btn sm outline" onClick={() => change.mutate({ status: 'open' })} disabled={change.isPending}>
              <Icon name="inbox" size={15} /> {t('inbox.reopen')}
            </button>
          ) : (
            <button type="button" className="btn sm outline" onClick={() => change.mutate({ status: 'closed' })} disabled={change.isPending}>
              <Icon name="checkCircle" size={15} /> {t('inbox.close')}
            </button>
          )}
          <Menu
            label={t('inbox.loadMore')}
            align="end"
            items={[
              c.client ? { label: t('inbox.unlink'), icon: 'close', run: () => setUnlinking(true) } : { label: t('inbox.link'), icon: 'link', run: () => setLinking(true) },
              ...(c.client ? [{ label: t('inbox.relink'), icon: 'link', run: () => setLinking(true) }] : []),
            ]}
          />
        </div>
      </header>

      <div className="ib-states">
        {c.assignee ? (
          <Chip tone="accent" className="sm" dot>
            {c.assignee.id === me ? t('inbox.yours') : t('inbox.withWho', { who: c.assignee.name })}
          </Chip>
        ) : (
          <Chip tone="muted" className="sm" dot>
            {t('inbox.assign.unassigned')}
          </Chip>
        )}
        {c.status === 'snoozed' && c.snoozedUntil ? (
          <Chip tone="amber" className="sm" dot>
            {t('inbox.snoozedTill', { when: stamp.full(c.snoozedUntil) })}
          </Chip>
        ) : null}
        {c.status === 'closed' ? (
          <Chip tone="green" className="sm" dot>
            {t('inbox.folder.closed')}
          </Chip>
        ) : null}
        {c.botPausedUntil ? (
          <span className="st-inline" data-testid="ib-bot">
            <Chip tone="amber" className="sm" dot>
              {t('inbox.bot.paused', { when: stamp.full(c.botPausedUntil) })}
            </Chip>
            <button type="button" className="btn sm ghost" onClick={() => change.mutate({ bot: 'resume' })} disabled={change.isPending}>
              <Icon name="sparkle" size={14} /> {t('inbox.bot.resume')}
            </button>
          </span>
        ) : c.channel === 'whatsapp' && messages.some((m) => m.bot) ? (
          <span className="st-inline" data-testid="ib-bot">
            <Chip tone="accent" className="sm" dot>
              {t('inbox.bot.on')}
            </Chip>
            <button type="button" className="btn sm ghost" onClick={() => change.mutate({ bot: 'pause' })} disabled={change.isPending}>
              <Icon name="pause" size={14} /> {t('inbox.bot.pause')}
            </button>
          </span>
        ) : null}
        {!c.client ? (
          <button type="button" className="btn sm soft" onClick={() => setLinking(true)}>
            <Icon name="link" size={14} /> {t('inbox.link')}
          </button>
        ) : null}
      </div>

      <div className="ib-rbody" ref={scroller} aria-label={t('inbox.thread')} role="log">
        {msgs.hasNextPage ? (
          <button type="button" className="btn sm ghost ib-more" onClick={() => void msgs.fetchNextPage()} disabled={msgs.isFetchingNextPage}>
            {t('inbox.older')}
          </button>
        ) : null}
        {msgs.data && !messages.length ? <p className="ib-quiet">{t('inbox.noMessages')}</p> : null}
        {messages.map((m, i) => {
          const mine = m.direction === 'outbound'
          return (
            <article key={m.id} className={cx('ib-msg reply', mine && 'mine')} style={{ '--i': Math.min(i, 8) } as React.CSSProperties} data-testid="ib-msg">
              <div className="ib-from">
                <Avatar name={mine ? (m.bot ? t('inbox.bot.name') : (m.by ?? t('inbox.salon'))) : name} hue={hueOf(mine ? (m.bot ? 'bot' : (m.by ?? '')) : name)} size={34} />
                <div>
                  <strong>{mine ? (m.bot ? t('inbox.bot.name') : (m.by ?? t('inbox.salon'))) : name}</strong>
                  {mine ? (
                    <small className={cx('ib-status', m.status === 'failed' && 'bad')} title={m.error ?? undefined}>
                      {t(`messaging.statuses.${m.status}`)}
                      {m.status === 'failed' && m.error ? ` · ${m.error}` : ''}
                    </small>
                  ) : null}
                </div>
                <time title={stamp.full(m.at)}>{stamp.short(m.at)}</time>
              </div>
              <div className="ib-text">
                {m.attachments?.map((a, j) => (
                  <p key={j} className="ib-attach" data-testid="ib-attach">
                    <Icon name={a.kind === 'location' ? 'pin' : a.kind === 'voice' || a.kind === 'audio' ? 'mic' : a.kind === 'image' || a.kind === 'sticker' ? 'image' : 'file'} size={14} />{' '}
                    {t(`inbox.wa.kind.${(WA_KINDS as readonly string[]).includes(a.kind) ? a.kind : 'other'}`)}
                    {a.filename ? ` · ${a.filename}` : ''}
                    {a.kind !== 'location' && a.kind !== 'deleted' ? <small> · {t('inbox.wa.notShown')}</small> : null}
                  </p>
                ))}
                {m.attachments?.[0]?.transcript ? (
                  <p className="ib-transcript" data-testid="ib-transcript">
                    <small>{t('inbox.wa.transcript')}</small> {m.attachments[0].transcript}
                  </p>
                ) : null}
                {m.body ? <p>{m.body}</p> : null}
              </div>
            </article>
          )
        })}
      </div>

      <form className="ib-compose" onSubmit={submit} aria-label={t('inbox.replyTo', { name })}>
        {quick.data?.length ? (
          <div className="ib-quick" role="group" aria-label={t('inbox.quick.title')}>
            {quick.data.map((r) => (
              <button
                key={r.id}
                type="button"
                title={r.body}
                onClick={() => {
                  setDraft((d) => (d.trim() ? `${d.trimEnd()} ${r.body}` : r.body))
                  box.current?.focus()
                }}
              >
                {r.title}
              </button>
            ))}
          </div>
        ) : null}
        {error ? <Alert tone="error">{error}</Alert> : null}
        {c.channel === 'whatsapp' ? (
          waClosed ? (
            <div data-testid="wa-window">
              <Alert tone="info">{t('inbox.wa.closed')}</Alert>
            </div>
          ) : (
            <small className="ib-window" data-testid="wa-window">
              <Icon name="clock" size={12} /> {t('inbox.wa.until', { when: stamp.full(c.replyUntil!) })}
            </small>
          )
        ) : null}
        <div className="ib-box">
          <textarea
            ref={box}
            rows={2}
            value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
                ev.preventDefault()
                submit()
              }
            }}
            placeholder={t('inbox.replyPlaceholder', { name: first })}
            disabled={waClosed}
            aria-label={t('inbox.replyTo', { name })}
          />
          <div className="ib-box-foot">
            <span className="ib-box-tools">
              <small className={cx(draft.length > INBOX_REPLY_MAX && 'over')}>
                {draft.length} / {INBOX_REPLY_MAX} · {t('inbox.sendHint')}
              </small>
            </span>
            <button type="submit" className="btn accent sm" disabled={!draft.trim() || send.isPending || waClosed}>
              <Icon name="send" size={15} /> {t('inbox.send')}
            </button>
          </div>
        </div>
      </form>

      {linking ? <LinkDialog c={c} onClose={() => setLinking(false)} onLink={(clientId) => change.mutateAsync({ clientId }).then(() => setLinking(false))} /> : null}
      {snoozing ? <SnoozeDialog onClose={() => setSnoozing(false)} onSnooze={(at) => change.mutateAsync({ snoozedUntil: at }).then(() => setSnoozing(false))} /> : null}
      {unlinking ? <Confirm title={t('inbox.unlinkTitle', { name })} body={t('inbox.unlinkBody')} action={t('inbox.unlink')} run={() => change.mutateAsync({ clientId: null })} onClose={() => setUnlinking(false)} /> : null}
    </div>
  )
}

/* ---------------- link to a client ---------------- */
function LinkDialog({ c, onClose, onLink }: { c: Conversation; onClose: () => void; onLink: (clientId: string) => Promise<unknown> }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [search, setSearch] = useState(c.contactName ?? '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const clients = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: search.trim().length > 1,
    placeholderData: keepPreviousData,
  })
  const pick = (id: string) => {
    setBusy(true)
    setError(null)
    onLink(id).catch((err: unknown) => {
      setBusy(false)
      setError(Object.values(apiFields(err))[0] ?? errorText(err))
    })
  }
  return (
    <Modal open onClose={onClose} title={t('inbox.linkTitle')} sub={t(c.channel === 'sms' || c.channel === 'whatsapp' ? 'inbox.linkSubSms' : 'inbox.linkSub', { channel: t(`messaging.channels.${c.channel}`) })} icon="link" width={480}>
      <div className="form">
        {error ? <Alert tone="error">{error}</Alert> : null}
        <SearchInput value={search} onChange={setSearch} placeholder={t('inbox.findClient')} autoFocus />
        <ul className="ib-picks" aria-label={t('inbox.clients')}>
          {(clients.data ?? []).map((x) => (
            <li key={x.id}>
              <button type="button" disabled={busy} onClick={() => pick(x.id)}>
                <Avatar name={x.name} hue={hueOf(x.name)} size={30} />
                <span>
                  <b>{x.name}</b>
                  <small>{x.phone ?? x.email ?? ''}</small>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {clients.data && !clients.data.length ? <p className="field-hint">{t('inbox.noClients')}</p> : null}
      </div>
    </Modal>
  )
}

/* ---------------- snooze until a time ---------------- */
function SnoozeDialog({ onClose, onSnooze }: { onClose: () => void; onSnooze: (at: string) => Promise<unknown> }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [at, setAt] = useState(() => localInput(morning(1)))
  const [bounds] = useState(() => ({ min: localInput(Date.now()), max: localInput(Date.now() + SNOOZE_MAX_DAYS * 24 * HOUR) }))
  const [error, setError] = useState<string | null>(null)
  const submit = () => {
    const ms = new Date(at).getTime()
    if (Number.isNaN(ms)) return setError(t('inbox.snooze.bad'))
    onSnooze(new Date(ms).toISOString()).catch((err: unknown) => setError(Object.values(apiFields(err))[0] ?? errorText(err)))
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={t('inbox.snooze.title')}
      icon="clock"
      width={420}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" onClick={submit}>
            <Icon name="clock" size={16} /> {t('inbox.snoozeIt')}
          </button>
        </>
      }
    >
      <div className="form">
        {error ? <Alert tone="error">{error}</Alert> : null}
        <div className="field">
          <label className="field-label" htmlFor="ib-snooze">
            {t('inbox.snooze.until')}
          </label>
          <input id="ib-snooze" type="datetime-local" className="input" value={at} min={bounds.min} max={bounds.max} onChange={(e) => setAt(e.target.value)} />
          <small className="field-hint">{t('inbox.snooze.hint', { days: SNOOZE_MAX_DAYS })}</small>
        </div>
      </div>
    </Modal>
  )
}

/* ---------------- a new conversation with a client ---------------- */
function StartDialog({ onClose, onStarted }: { onClose: () => void; onStarted: (id: string) => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const [search, setSearch] = useState('')
  const [client, setClient] = useState<Client | null>(null)
  const [channel, setChannel] = useState<(typeof INBOX_START_CHANNELS)[number]>('sms')
  const clients = useQuery({
    queryKey: ['clients', 'pick', search],
    queryFn: () => api<Page<Client>>(`/clients?q=${encodeURIComponent(search)}&limit=6`).then((r) => r.data),
    enabled: !client && search.trim().length > 1,
    placeholderData: keepPreviousData,
  })
  const start = useMutation({
    mutationFn: () => api<Conversation>('/inbox', { body: { clientId: client!.id, channel } }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: KEY })
      onStarted(c.id)
    },
  })
  const failure = start.error ? (Object.values(apiFields(start.error))[0] ?? errorText(start.error)) : null
  return (
    <Modal
      open
      onClose={onClose}
      title={t('inbox.new')}
      sub={t('inbox.newSub')}
      icon="edit"
      width={480}
      footer={
        <>
          <span className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={!client || start.isPending} onClick={() => start.mutate()}>
            <Icon name="chat" size={16} /> {t('inbox.open')}
          </button>
        </>
      }
    >
      <div className="form">
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        {client ? (
          <div className="ib-chosen">
            <Avatar name={client.name} hue={hueOf(client.name)} size={30} />
            <b>{client.name}</b>
            <button type="button" className="btn sm ghost" onClick={() => setClient(null)}>
              {t('inbox.change')}
            </button>
          </div>
        ) : (
          <>
            <SearchInput value={search} onChange={setSearch} placeholder={t('inbox.findClient')} autoFocus />
            <ul className="ib-picks" aria-label={t('inbox.clients')}>
              {(clients.data ?? []).map((x) => (
                <li key={x.id}>
                  <button type="button" onClick={() => setClient(x)}>
                    <Avatar name={x.name} hue={hueOf(x.name)} size={30} />
                    <span>
                      <b>{x.name}</b>
                      <small>{x.phone ?? x.email ?? ''}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="field">
          <span className="field-label">{t('inbox.channel')}</span>
          <Segmented label={t('inbox.channel')} value={channel} onChange={(v: (typeof INBOX_START_CHANNELS)[number]) => setChannel(v)} items={INBOX_START_CHANNELS.map((v) => ({ value: v, label: t(`messaging.channels.${v}`) }))} />
        </div>
      </div>
    </Modal>
  )
}

/* ---------------- quick replies ---------------- */
function QuickReplies({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const qc = useQueryClient()
  const list = useQuickReplies()
  const [editing, setEditing] = useState<Quick | null>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [deleting, setDeleting] = useState<Quick | null>(null)
  const reset = () => {
    setEditing(null)
    setTitle('')
    setBody('')
    setErrors({})
  }
  const save = useMutation({
    mutationFn: (b: { title: string; body: string }) => (editing ? api<Quick>(`/inbox/quick-replies/${editing.id}`, { method: 'PUT', body: b }) : api<Quick>('/inbox/quick-replies', { body: b })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [...KEY, 'quick'] })
      reset()
    },
    onError: (err) => setErrors(apiFields(err)),
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const p = quickReplySaveSchema.safeParse({ title, body })
    if (!p.success) {
      const out: Record<string, string> = {}
      for (const i of p.error.issues) out[i.path.join('.')] ??= i.message
      return setErrors(out)
    }
    setErrors({})
    save.mutate(p.data)
  }
  const failure = save.error && !Object.keys(apiFields(save.error)).length ? errorText(save.error) : null
  return (
    <Modal open onClose={onClose} title={t('inbox.quick.title')} sub={t('inbox.quick.sub')} icon="bolt" width={560}>
      <ul className="ib-qlist" aria-label={t('inbox.quick.title')}>
        {(list.data ?? []).map((r) => (
          <li key={r.id}>
            <div>
              <b>{r.title}</b>
              <p>{r.body}</p>
            </div>
            <button
              type="button"
              className="icon-btn sm"
              aria-label={t('inbox.quick.edit', { title: r.title })}
              onClick={() => {
                setEditing(r)
                setTitle(r.title)
                setBody(r.body)
                setErrors({})
              }}
            >
              <Icon name="edit" size={15} />
            </button>
            <button type="button" className="icon-btn sm danger" aria-label={t('inbox.quick.delete', { title: r.title })} onClick={() => setDeleting(r)}>
              <Icon name="trash" size={15} />
            </button>
          </li>
        ))}
      </ul>
      {list.data && !list.data.length ? <p className="field-hint">{t('inbox.quick.empty')}</p> : null}
      <form className="form" onSubmit={submit} noValidate aria-label={editing ? t('inbox.quick.editing') : t('inbox.quick.add')}>
        {failure ? <Alert tone="error">{failure}</Alert> : null}
        <div className="field">
          <label className="field-label" htmlFor="qr-title">
            {t('inbox.quick.name')}
          </label>
          <input id="qr-title" className={cx('input', errors.title && 'invalid')} value={title} maxLength={QUICK_REPLY_LIMITS.title} onChange={(e) => setTitle(e.target.value)} aria-invalid={errors.title ? true : undefined} />
          {errors.title ? <small className="field-error">{errors.title}</small> : null}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="qr-body">
            {t('inbox.quick.text')}
          </label>
          <textarea id="qr-body" className={cx('input', errors.body && 'invalid')} rows={3} value={body} onChange={(e) => setBody(e.target.value)} aria-invalid={errors.body ? true : undefined} />
          <small className={cx('field-hint', body.length > QUICK_REPLY_LIMITS.body && 'over')}>
            {body.length} / {QUICK_REPLY_LIMITS.body}
          </small>
          {errors.body ? <small className="field-error">{errors.body}</small> : null}
        </div>
        <div className="ib-qactions">
          {editing ? (
            <button type="button" className="btn ghost" onClick={reset}>
              {t('settings.cancel')}
            </button>
          ) : null}
          <button type="submit" className="btn accent" disabled={save.isPending}>
            <Icon name="check" size={16} /> {editing ? t('inbox.quick.save') : t('inbox.quick.add')}
          </button>
        </div>
      </form>
      {deleting ? (
        <Confirm
          title={t('inbox.quick.deleteTitle', { title: deleting.title })}
          body={t('inbox.quick.deleteBody')}
          action={t('inbox.quick.remove')}
          run={() => api(`/inbox/quick-replies/${deleting.id}`, { method: 'DELETE' }).then(() => qc.invalidateQueries({ queryKey: [...KEY, 'quick'] }))}
          onClose={() => setDeleting(null)}
        />
      ) : null}
    </Modal>
  )
}
