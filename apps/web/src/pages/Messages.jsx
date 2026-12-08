// Team chat (Phase 14; PLAN.md §2J "Messages: internal team chat, channels + DMs, realtime"): the theme's Messages page
// (conversation list, chat pane, details pane, composer with emoji) on the API. The salon's General channel, named
// channels and one DM per person; live through the chat.* socket events (app/realtime.tsx). Replies, attachments,
// reactions and typing indicators are not built yet (to be confirmed), so the theme's reaction bar and typing dots are
// gone and its paperclip says files are coming.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import Icon from '../components/Icon'
import { Avatar, Card, Checkbox, Empty, Field, Menu, Modal, PageHead, Popover, SearchInput } from '../components/ui'
import { useApp } from '../app/store'
import { useAuth } from '../app/auth'
import { Alert, useErrorText } from '../auth/kit'
import { api } from '../lib/api'
import { cx } from '../lib/format'
import { useMedia, useNow } from '../lib/hooks'
import { CHAT_KEY, filterChannels, groupMessages, mentionedIds, oldestFirst, unreadTotal, useChannels, useMessages, usePeople } from './messages/chat'
import { hueOf } from './clients/data'
import '../styles/pages/messages.css'
import './messages/messages.css'

const EMOJIS = ['😀', '😂', '😍', '🙌', '👍', '🎉', '🔥', '👀', '🚀', '💯', '🙏', '✅']
const MAX = 4000

function useDates() {
  const { i18n } = useTranslation()
  return useMemo(() => {
    const lang = i18n.language
    return {
      time: new Intl.DateTimeFormat(lang, { timeStyle: 'short' }),
      day: new Intl.DateTimeFormat(lang, { weekday: 'short', day: 'numeric', month: 'short' }),
      rel: new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'short' }),
    }
  }, [i18n.language])
}

/** "5 min ago" in the reader's language (the theme's `ago`, translated). */
function useAgo() {
  const f = useDates()
  return (at, now) => {
    const s = Math.round((Date.parse(at) - now) / 1000)
    const a = Math.abs(s)
    if (a < 45) return f.rel.format(0, 'second')
    if (a < 3600) return f.rel.format(Math.round(s / 60), 'minute')
    if (a < 86400) return f.rel.format(Math.round(s / 3600), 'hour')
    return f.rel.format(Math.round(s / 86400), 'day')
  }
}

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

function ChannelAvatar({ channel, size }) {
  if (channel.kind === 'dm') return <Avatar name={channel.name} hue={hueOf(channel.withUserId ?? channel.id)} size={size} />
  return (
    <span className="ms-ch-av" style={{ width: size, height: size, '--h': hueOf(channel.id) }} aria-hidden="true">
      <Icon name={channel.kind === 'general' ? 'users' : 'chat'} size={Math.round(size * 0.45)} />
    </span>
  )
}

function NewChat({ people, onPick }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  const others = people.filter((p) => !p.isYou)
  return (
    <>
      <button ref={anchor} type="button" className="btn accent" onClick={() => setOpen((o) => !o)} aria-haspopup="menu">
        <Icon name="plus" size={17} stroke={2.4} /> {t('chat.newMessage')}
      </button>
      <Popover open={open} onClose={close} anchor={anchor} width={270} className="ms-new-pop">
        <p className="pop-label">{t('chat.messageTeammate')}</p>
        {others.length ? (
          others.map((p) => (
            <button
              key={p.userId}
              type="button"
              className="ms-pick"
              onClick={() => {
                close()
                onPick(p.userId)
              }}
            >
              <Avatar name={p.name} hue={hueOf(p.userId)} size={34} />
              <span>
                <strong>{p.name}</strong>
                <small>{t(`roles.${p.role}`, { defaultValue: p.role })}</small>
              </span>
            </button>
          ))
        ) : (
          <p className="ms-pop-empty">{t('chat.noTeammates')}</p>
        )}
      </Popover>
    </>
  )
}

/** Pick people (a new channel's, or more for one). */
function PeopleModal({ open, onClose, title, sub, people, withName, busy, error, onSave, saveLabel }) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [picked, setPicked] = useState([])
  const toggle = (id) => setPicked((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]))
  const ready = withName ? name.trim().length > 0 : picked.length > 0
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      sub={sub}
      icon="chat"
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('chat.cancel')}
          </button>
          <button type="button" className="btn accent" disabled={!ready || busy} onClick={() => onSave({ name: name.trim(), userIds: picked })}>
            {saveLabel}
          </button>
        </>
      }
    >
      <form
        className="ms-people-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (ready && !busy) onSave({ name: name.trim(), userIds: picked })
        }}
      >
        {error ? <Alert tone="error">{error}</Alert> : null}
        {withName ? (
          <Field label={t('chat.channelName')}>
            <input className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={t('chat.channelNamePlaceholder')} aria-label={t('chat.channelName')} autoFocus />
          </Field>
        ) : null}
        <p className="ms-people-label">{t('chat.addPeople')}</p>
        {people.length ? (
          <ul className="ms-people">
            {people.map((p) => (
              <li key={p.userId}>
                <Checkbox checked={picked.includes(p.userId)} onChange={() => toggle(p.userId)} label={p.name} />
                <Avatar name={p.name} hue={hueOf(p.userId)} size={28} />
                <span>{p.name}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ms-pop-empty">{t('chat.noOneToAdd')}</p>
        )}
      </form>
    </Modal>
  )
}

function EmojiPicker({ onPick }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button ref={anchor} type="button" className={cx('icon-btn sm', open && 'on')} onClick={() => setOpen((o) => !o)} aria-label={t('chat.insertEmoji')} aria-haspopup="menu">
        <Icon name="smile" size={19} />
      </button>
      <Popover open={open} onClose={close} anchor={anchor} align="start" className="ms-emoji-pop">
        <div className="ms-emojis">
          {EMOJIS.map((e, i) => (
            <button
              key={e}
              type="button"
              style={{ '--i': i }}
              onClick={() => {
                onPick(e)
                close()
              }}
              aria-label={t('chat.insert', { emoji: e })}
            >
              {e}
            </button>
          ))}
        </div>
      </Popover>
    </>
  )
}

/** One message: its text (or "deleted"), and for my own, edit and delete. */
function Bubble({ m, mine, onEdit, onDelete }) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(m.body)
  if (m.deleted)
    return (
      <div className="ms-bwrap">
        <div className="ms-b ms-deleted">{t('chat.deleted')}</div>
      </div>
    )
  if (editing)
    return (
      <form
        className="ms-bwrap ms-editing"
        onSubmit={(e) => {
          e.preventDefault()
          const v = text.trim()
          if (v && v !== m.body) onEdit(m.id, v)
          setEditing(false)
        }}
      >
        <textarea
          value={text}
          maxLength={MAX}
          rows={Math.min(4, Math.max(1, text.split('\n').length))}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setEditing(false)
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              e.currentTarget.form?.requestSubmit()
            }
          }}
          aria-label={t('chat.editLabel')}
          autoFocus
        />
        <div className="ms-edit-acts">
          <button type="button" className="btn ghost sm" onClick={() => setEditing(false)}>
            {t('chat.cancel')}
          </button>
          <button type="submit" className="btn accent sm" disabled={!text.trim()}>
            {t('chat.save')}
          </button>
        </div>
      </form>
    )
  return (
    <div className="ms-bwrap">
      <div className="ms-b">
        {m.body}
        {m.editedAt ? <small className="ms-edited"> {t('chat.edited')}</small> : null}
        {mine ? (
          <span className="ms-rbar" role="group" aria-label={t('chat.messageActions')}>
            <button
              type="button"
              onClick={() => {
                setText(m.body)
                setEditing(true)
              }}
              aria-label={t('chat.edit')}
            >
              <Icon name="edit" size={14} />
            </button>
            <button type="button" onClick={() => onDelete(m.id)} aria-label={t('chat.delete')}>
              <Icon name="trash" size={14} />
            </button>
          </span>
        ) : null}
      </div>
    </div>
  )
}

export default function Messages({ param }) {
  const { t } = useTranslation()
  const { toast, go } = useApp()
  const { session } = useAuth()
  const me = session?.user.id ?? ''
  const qc = useQueryClient()
  const errorText = useErrorText()
  const now = useNow(30000)
  const dates = useDates()
  const ago = useAgo()
  const narrow = useMedia('(max-width: 860px)')
  const wide = useMedia('(min-width: 1181px)')

  const channelsQ = useChannels()
  const peopleQ = usePeople()
  const channels = useMemo(() => channelsQ.data ?? [], [channelsQ.data])
  const people = useMemo(() => peopleQ.data ?? [], [peopleQ.data])

  // The open chat: the link's (/messages/<id>, e.g. from the bell), else the one picked, else the first.
  const [picked, setPicked] = useState(null)
  const [showChatState, setShowChat] = useState(false)
  const active = param || picked || channels[0]?.id || null
  const showChat = showChatState || Boolean(param)
  const [q, setQ] = useState('')
  const [drafts, setDrafts] = useState({})
  const [info, setInfo] = useState(true)
  const [modal, setModalState] = useState(null)
  const [modalKey, setModalKey] = useState(0)
  /* each opening starts empty (a new key remounts the form) */
  const setModal = (m) => {
    if (m) setModalKey((k) => k + 1)
    setModalState(m)
  }
  const [modalError, setModalError] = useState('')
  const body = useRef(null)
  const input = useRef(null)

  const chat = channels.find((c) => c.id === active) ?? null
  const messagesQ = useMessages(chat?.id ?? null)
  const msgs = useMemo(() => oldestFirst(messagesQ.data?.pages), [messagesQ.data])
  const newest = msgs[msgs.length - 1]?.id
  const draft = (chat && drafts[chat.id]) ?? ''
  const peopleOf = (id) => people.find((p) => p.userId === id)
  const nameOf = (id) => (id === me ? (session?.user.name ?? '') : (chat?.members.find((m) => m.userId === id)?.name ?? peopleOf(id)?.name ?? t('chat.someone')))

  /* keep the newest message in view */
  useEffect(() => {
    const el = body.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'auto' })
  }, [active, newest])

  /* what is open has been read (on opening it, and when something new arrives while it is open) */
  const readMut = useMutation({
    mutationFn: (id) => api(`/chat/channels/${id}/read`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: [...CHAT_KEY, 'channels'] }),
  })
  const readRef = useRef(readMut.mutate)
  useEffect(() => {
    readRef.current = readMut.mutate
  })
  useEffect(() => {
    if (chat?.id && (!narrow || showChat) && document.visibilityState !== 'hidden') readRef.current(chat.id)
  }, [chat?.id, newest, narrow, showChat])

  const refresh = (id) => {
    void qc.invalidateQueries({ queryKey: [...CHAT_KEY, 'messages', id] })
    void qc.invalidateQueries({ queryKey: [...CHAT_KEY, 'channels'] })
  }
  const failed = (err) => toast({ title: t('chat.failed'), body: errorText(err), icon: 'info', tone: 'danger' })

  const sendMut = useMutation({
    mutationFn: ({ id, text }) => api(`/chat/channels/${id}/messages`, { method: 'POST', body: { body: text, mentions: mentionedIds(text, chat?.members ?? [], me) } }),
    onSuccess: (_r, v) => refresh(v.id),
    onError: (err, v) => {
      setDrafts((d) => ({ ...d, [v.id]: d[v.id] || v.text }))
      failed(err)
    },
  })
  const editMut = useMutation({
    mutationFn: ({ id, mid, text }) => api(`/chat/channels/${id}/messages/${mid}`, { method: 'PATCH', body: { body: text } }),
    onSuccess: (_r, v) => refresh(v.id),
    onError: failed,
  })
  const delMut = useMutation({
    mutationFn: ({ id, mid }) => api(`/chat/channels/${id}/messages/${mid}`, { method: 'DELETE' }),
    onSuccess: (_r, v) => {
      refresh(v.id)
      toast({ title: t('chat.messageDeleted'), icon: 'trash', tone: 'danger' })
    },
    onError: failed,
  })
  const open = (id) => {
    setPicked(id)
    setShowChat(true)
    if (param && param !== id) go('messages', id)
    if (!narrow) window.setTimeout(() => input.current?.focus(), 60)
  }
  const dmMut = useMutation({
    mutationFn: (userId) => api('/chat/channels', { method: 'POST', body: { kind: 'dm', userId } }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: [...CHAT_KEY, 'channels'] })
      open(c.id)
    },
    onError: failed,
  })
  const channelMut = useMutation({
    mutationFn: ({ name, userIds }) => api('/chat/channels', { method: 'POST', body: { kind: 'channel', name, memberIds: userIds } }),
    onSuccess: (c) => {
      setModal(null)
      void qc.invalidateQueries({ queryKey: [...CHAT_KEY, 'channels'] })
      open(c.id)
    },
    onError: (err) => setModalError(errorText(err)),
  })
  const addMut = useMutation({
    mutationFn: ({ userIds }) => api(`/chat/channels/${chat.id}/members`, { method: 'POST', body: { userIds } }),
    onSuccess: () => {
      setModal(null)
      void qc.invalidateQueries({ queryKey: [...CHAT_KEY, 'channels'] })
    },
    onError: (err) => setModalError(errorText(err)),
  })
  const leaveMut = useMutation({
    mutationFn: (id) => api(`/chat/channels/${id}/members/${me}`, { method: 'DELETE' }),
    onSuccess: (_r, id) => {
      toast({ title: t('chat.left', { name: channels.find((c) => c.id === id)?.name ?? '' }), icon: 'logout' })
      setPicked(null)
      setShowChat(false)
      if (param) go('messages')
      void qc.invalidateQueries({ queryKey: CHAT_KEY })
    },
    onError: failed,
  })

  const setDraft = (text) => chat && setDrafts((d) => ({ ...d, [chat.id]: text }))
  const send = () => {
    const text = draft.trim()
    if (!text || !chat) return
    setDrafts((d) => ({ ...d, [chat.id]: '' }))
    sendMut.mutate({ id: chat.id, text })
  }

  const list = filterChannels(channels, q)
  const unread = unreadTotal(channels, chat?.id ?? null)
  const blocks = groupMessages(msgs)
  const showList = !narrow || !showChat
  const showPane = !narrow || showChat
  const others = people.filter((p) => !p.isYou)
  const firstName = (n) => n.split(/\s+/)[0] ?? n
  const dayLabel = (at) => {
    const d = new Date(at)
    const n = new Date(now)
    if (sameDay(d, n)) return t('chat.today')
    const y = new Date(n)
    y.setDate(n.getDate() - 1)
    if (sameDay(d, y)) return t('chat.yesterday')
    return dates.day.format(d)
  }
  const subOf = (c) => (c.kind === 'dm' ? t(`roles.${peopleOf(c.withUserId)?.role ?? ''}`, { defaultValue: '' }) : t('chat.memberCount', { count: c.members.length }))

  return (
    <div className="ms-page">
      <PageHead title={t('chat.title')} sub={unread ? t('chat.unreadSub', { count: unread }) : t('chat.sub')}>
        <button type="button" className="btn soft" onClick={() => (setModalError(''), setModal('channel'))}>
          <Icon name="chat" size={16} /> {t('chat.newChannel')}
        </button>
        <NewChat people={people} onPick={(id) => dmMut.mutate(id)} />
      </PageHead>

      <div className={cx('ms', wide && info && chat && 'with-info')}>
        {showList ? (
          <Card className="ms-list" d={0}>
            {others.length ? (
              <div className="ms-online rv" style={{ '--i': 0 }}>
                <small>{t('chat.yourTeam')}</small>
                <div className="ms-online-row">
                  {others.map((p, i) => (
                    <button key={p.userId} type="button" onClick={() => dmMut.mutate(p.userId)} style={{ '--i': i }} data-tip={p.name}>
                      <Avatar name={p.name} hue={hueOf(p.userId)} size={40} />
                      <span>{firstName(p.name)}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <SearchInput value={q} onChange={setQ} placeholder={t('chat.search')} className="rv ms-search" />
            {channelsQ.error ? <Alert tone="error">{errorText(channelsQ.error)}</Alert> : null}
            <ul className="ms-convs" aria-label={t('chat.conversations')}>
              {list.map((c, i) => {
                const last = c.lastMessage
                const n = c.id === chat?.id ? 0 : c.unread
                return (
                  <li key={c.id} style={{ '--i': i }}>
                    <button type="button" className={cx('ms-conv', c.id === chat?.id && 'on', n && 'unread')} onClick={() => open(c.id)} aria-current={c.id === chat?.id ? 'true' : undefined}>
                      <ChannelAvatar channel={c} size={44} />
                      <span className="ms-conv-main">
                        <span className="ms-conv-top">
                          <strong>{c.kind === 'dm' ? c.name : `# ${c.name}`}</strong>
                          <time>{last ? ago(last.at, now) : ''}</time>
                        </span>
                        <span className="ms-conv-bot">
                          <small>{last ? `${last.userId === me ? t('chat.you') : c.kind === 'dm' ? '' : `${firstName(nameOfIn(c, last.userId, t))}: `}${last.body}` : t('chat.sayHello')}</small>
                          {n ? <em aria-label={t('chat.unreadCount', { count: n })}>{n}</em> : null}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            {channelsQ.isPending ? <p className="ms-loading">{t('chat.loading')}</p> : null}
            {!channelsQ.isPending && !channelsQ.error && !list.length ? (
              q.trim() ? <Empty icon="search" title={t('chat.noMatch', { q })} body={t('chat.noMatchBody')} /> : <Empty icon="chat" title={t('chat.emptyTitle')} body={t('chat.emptyBody')} />
            ) : null}
          </Card>
        ) : null}

        {showPane ? (
          <Card className="ms-chat" d={80}>
            {chat ? (
              <>
                <header className="ms-head">
                  {narrow ? (
                    <button
                      type="button"
                      className="icon-btn sm"
                      onClick={() => {
                        setShowChat(false)
                        if (param) go('messages')
                      }}
                      aria-label={t('chat.back')}
                    >
                      <Icon name="arrowLeft" size={18} />
                    </button>
                  ) : null}
                  <ChannelAvatar channel={chat} size={44} />
                  <div className="ms-head-txt">
                    <strong>{chat.kind === 'dm' ? chat.name : `# ${chat.name}`}</strong>
                    <small>{subOf(chat)}</small>
                  </div>
                  <div className="ms-head-acts">
                    {wide ? (
                      <button type="button" className={cx('icon-btn sm', info && 'on')} onClick={() => setInfo((v) => !v)} aria-label={t('chat.details')} aria-pressed={info} data-tip={t('chat.details')}>
                        <Icon name="info" size={18} />
                      </button>
                    ) : null}
                    {chat.kind === 'channel' ? (
                      <Menu
                        icon="dotsV"
                        label={t('chat.more')}
                        items={[
                          { label: t('chat.addPeople'), icon: 'plus', run: () => (setModalError(''), setModal('add')) },
                          'divider',
                          { label: t('chat.leave'), icon: 'logout', tone: 'danger', run: () => leaveMut.mutate(chat.id) },
                        ]}
                      />
                    ) : null}
                  </div>
                </header>

                <div className="ms-body" ref={body} key={chat.id} aria-live="polite">
                  {messagesQ.hasNextPage ? (
                    <button type="button" className="btn ghost sm ms-older" disabled={messagesQ.isFetchingNextPage} onClick={() => void messagesQ.fetchNextPage()}>
                      {t('chat.older')}
                    </button>
                  ) : null}
                  {messagesQ.error ? <Alert tone="error">{errorText(messagesQ.error)}</Alert> : null}
                  {blocks.length ? (
                    blocks.map((b, bi) =>
                      b.type === 'day' ? (
                        <div key={b.key} className="ms-day">
                          <span>{dayLabel(b.at)}</span>
                        </div>
                      ) : (
                        <div key={b.key} className={cx('ms-group', b.from === me && 'mine')} style={{ '--i': Math.min(bi, 8) }}>
                          {b.from === me ? null : <Avatar name={nameOf(b.from)} hue={hueOf(b.from)} size={32} />}
                          <div className="ms-bubbles">
                            {b.from !== me && chat.kind !== 'dm' ? <small className="ms-author">{nameOf(b.from)}</small> : null}
                            {b.items.map((m) => (
                              <Bubble key={m.id} m={m} mine={b.from === me} onEdit={(mid, text) => editMut.mutate({ id: chat.id, mid, text })} onDelete={(mid) => delMut.mutate({ id: chat.id, mid })} />
                            ))}
                            <time>{dates.time.format(new Date(b.items[b.items.length - 1].at))}</time>
                          </div>
                        </div>
                      ),
                    )
                  ) : !messagesQ.isPending && !messagesQ.error ? (
                    <div className="ms-hello">
                      <ChannelAvatar channel={chat} size={64} />
                      <strong>{chat.kind === 'dm' ? t('chat.helloDm', { name: firstName(chat.name) }) : t('chat.helloChannel', { name: chat.name })}</strong>
                      <p>{chat.kind === 'dm' ? t('chat.privateDm') : chat.kind === 'general' ? t('chat.generalNote') : t('chat.channelNote')}</p>
                      <div className="ms-hello-btns">
                        {[t('chat.suggest1'), t('chat.suggest2'), t('chat.suggest3')].map((s) => (
                          <button key={s} type="button" onClick={() => setDraft(s)}>
                            {s}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                <form
                  className="ms-composer"
                  onSubmit={(e) => {
                    e.preventDefault()
                    send()
                  }}
                >
                  <EmojiPicker onPick={(e) => setDraft(`${draft}${e}`)} />
                  <button type="button" className="icon-btn sm" onClick={() => toast({ title: t('chat.filesTitle'), body: t('chat.filesBody'), icon: 'paperclip' })} aria-label={t('chat.attach')}>
                    <Icon name="paperclip" size={18} />
                  </button>
                  <textarea
                    ref={input}
                    rows={Math.min(4, Math.max(1, draft.split('\n').length))}
                    value={draft}
                    maxLength={MAX}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        send()
                      }
                    }}
                    placeholder={chat.kind === 'dm' ? t('chat.placeholderDm', { name: firstName(chat.name) }) : t('chat.placeholderChannel', { name: chat.name })}
                    aria-label={t('chat.messageLabel', { name: chat.name })}
                  />
                  <button type="submit" className="ms-send" disabled={!draft.trim() || sendMut.isPending} aria-label={t('chat.send')}>
                    <Icon name="send" size={18} />
                  </button>
                </form>
              </>
            ) : active && !channelsQ.isPending && !channelsQ.error ? (
              <Empty icon="search" title={t('chat.notFound')} body={t('chat.notFoundBody')} />
            ) : (
              <Empty icon="chat" title={t('chat.noneSelected')} body={t('chat.noneSelectedBody')} />
            )}
          </Card>
        ) : null}

        {wide && info && chat ? (
          <Card className="ms-info" d={160}>
            <div className="ms-info-top rv" style={{ '--i': 0 }}>
              <ChannelAvatar channel={chat} size={76} />
              <strong>{chat.kind === 'dm' ? chat.name : `# ${chat.name}`}</strong>
              <small>{subOf(chat)}</small>
            </div>
            {chat.kind === 'channel' ? (
              <div className="ms-info-acts rv" style={{ '--i': 1 }}>
                <button type="button" className="btn soft sm" onClick={() => (setModalError(''), setModal('add'))}>
                  <Icon name="plus" size={15} /> {t('chat.addPeople')}
                </button>
              </div>
            ) : null}
            <p className="ms-info-sec rv" style={{ '--i': 2 }}>
              {t('chat.people')}
            </p>
            <ul className="ms-members rv" style={{ '--i': 3 }}>
              {chat.members.map((m) => (
                <li key={m.userId}>
                  <Avatar name={m.name} hue={hueOf(m.userId)} size={32} />
                  <span>
                    <strong>{m.userId === me ? t('chat.youName', { name: m.name }) : m.name}</strong>
                    <small>{t(`roles.${peopleOf(m.userId)?.role ?? ''}`, { defaultValue: '' })}</small>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        ) : null}
      </div>

      <PeopleModal
        key={`c${modalKey}`}
        open={modal === 'channel'}
        onClose={() => setModal(null)}
        title={t('chat.newChannel')}
        sub={t('chat.newChannelSub')}
        people={others}
        withName
        busy={channelMut.isPending}
        error={modalError}
        saveLabel={t('chat.create')}
        onSave={(v) => channelMut.mutate(v)}
      />
      <PeopleModal
        key={`a${modalKey}`}
        open={modal === 'add' && Boolean(chat)}
        onClose={() => setModal(null)}
        title={t('chat.addPeople')}
        sub={chat ? `# ${chat.name}` : ''}
        people={others.filter((p) => !chat?.members.some((m) => m.userId === p.userId))}
        busy={addMut.isPending}
        error={modalError}
        saveLabel={t('chat.add')}
        onSave={(v) => addMut.mutate(v)}
      />
    </div>
  )
}

/** A person's name as the channel lists it. */
function nameOfIn(channel, userId, t) {
  return channel.members.find((m) => m.userId === userId)?.name ?? t('chat.someone')
}
