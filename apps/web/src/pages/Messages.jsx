import { useCallback, useEffect, useRef, useState } from 'react'
import Icon from '../components/Icon'
import { Avatar, Card, Empty, Menu, PageHead, Popover, Progress, SearchInput } from '../components/ui'
import { useApp } from '../app/store'
import { AUTO_REPLIES } from '../data/seed'
import { addDays, ago, ampm, cx, hhmm, isoDay, sameDay, uid, usd, weekdayDate } from '../lib/format'
import { useMedia, useNow } from '../lib/hooks'
import { copyText } from '../lib/files'
import '../styles/pages/messages.css'

const EMOJIS = ['😀', '😂', '😍', '🙌', '👍', '🎉', '🔥', '👀', '🚀', '💯', '🙏', '✅']
const REACTS = ['👍', '❤️', '😂', '🎉', '👀']
const GROUP_GAP = 5 * 60000

const lastOf = (c) => c.messages[c.messages.length - 1]
/* randomness lives outside the component so render stays pure */
const pickReply = () => AUTO_REPLIES[Math.floor(Math.random() * AUTO_REPLIES.length)]
const replyDelay = () => 1600 + Math.random() * 1000

/** Day separators + runs of messages from the same person. */
function groupMessages(msgs) {
  const blocks = []
  let day = null
  let group = null
  msgs.forEach((m) => {
    const d = isoDay(new Date(m.time))
    if (d !== day) {
      blocks.push({ type: 'day', key: `d-${d}`, time: m.time })
      day = d
      group = null
    }
    if (group && group.from === m.from && m.time - group.items[group.items.length - 1].time < GROUP_GAP) {
      group.items.push(m)
    } else {
      group = { type: 'group', key: `g-${m.id}`, from: m.from, items: [m] }
      blocks.push(group)
    }
  })
  return blocks
}

const dayLabel = (ts, now) => {
  const d = new Date(ts)
  const n = new Date(now)
  if (sameDay(d, n)) return 'Today'
  if (sameDay(d, addDays(n, -1))) return 'Yesterday'
  return weekdayDate(ts)
}

function NewChat({ onPick }) {
  const { team, chats } = useApp()
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button ref={anchor} type="button" className="btn accent" onClick={() => setOpen((o) => !o)} aria-haspopup="menu">
        <Icon name="plus" size={17} stroke={2.4} /> New message
      </button>
      <Popover open={open} onClose={close} anchor={anchor} width={270} className="ms-new-pop">
        <p className="pop-label">Message a teammate</p>
        {team
          .filter((t) => t.id !== 'me')
          .map((t) => (
            <button
              key={t.id}
              type="button"
              className="ms-pick"
              onClick={() => {
                close()
                onPick(t.id)
              }}
            >
              <Avatar name={t.name} hue={t.hue} size={34} online={t.online} />
              <span>
                <strong>{t.name}</strong>
                <small>{t.role}</small>
              </span>
              {chats.some((c) => c.with === t.id) ? null : <em>New</em>}
            </button>
          ))}
      </Popover>
    </>
  )
}

function EmojiPicker({ onPick }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button ref={anchor} type="button" className={cx('icon-btn sm', open && 'on')} onClick={() => setOpen((o) => !o)} aria-label="Insert emoji" aria-haspopup="menu">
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
              aria-label={`Insert ${e}`}
            >
              {e}
            </button>
          ))}
        </div>
      </Popover>
    </>
  )
}

export default function Messages({ param }) {
  const { chats, setChats, team, ownerOf, deals, toast, go } = useApp()
  const now = useNow(30000)
  const narrow = useMedia('(max-width: 860px)')
  const wide = useMedia('(min-width: 1181px)')
  const linked = chats.find((c) => c.id === param || c.with === param)
  const [active, setActive] = useState(() => linked?.id ?? chats[0]?.id ?? null)
  const [showChat, setShowChat] = useState(() => !!linked)
  const [q, setQ] = useState('')
  const [typing, setTyping] = useState([])
  const [drafts, setDrafts] = useState({})
  const [info, setInfo] = useState(true)
  const activeRef = useRef(active)
  const body = useRef(null)
  const input = useRef(null)
  useEffect(() => {
    activeRef.current = active
  }, [active])

  const chat = chats.find((c) => c.id === active) ?? null
  const person = chat ? ownerOf(chat.with) : null
  const draft = (chat && drafts[chat.id]) ?? ''
  const isTyping = chat ? typing.includes(chat.id) : false
  const msgCount = chat?.messages.length ?? 0

  /* keep the newest message in view */
  useEffect(() => {
    const el = body.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: msgCount > 0 ? 'smooth' : 'auto' })
  }, [active, msgCount, isTyping])

  const term = q.trim().toLowerCase()
  const list = chats
    .filter((c) => {
      if (!term) return true
      const p = ownerOf(c.with)
      return p.name.toLowerCase().includes(term) || c.messages.some((m) => m.text.toLowerCase().includes(term))
    })
    .sort((a, b) => (lastOf(b)?.time ?? 0) - (lastOf(a)?.time ?? 0))
  const online = team.filter((t) => t.id !== 'me' && t.online)

  /* ---------- actions ---------- */
  const select = (id) => {
    setChats((l) => l.map((c) => (c.id === id || c.id === active ? { ...c, unread: 0 } : c)))
    setActive(id)
    setShowChat(true)
    if (!narrow) window.setTimeout(() => input.current?.focus(), 60)
  }
  const startWith = (memberId) => {
    const found = chats.find((c) => c.with === memberId)
    if (found) return select(found.id)
    const id = `ch${uid()}`
    setChats((l) => [{ id, with: memberId, unread: 0, messages: [] }, ...l])
    setActive(id)
    setShowChat(true)
  }
  const setDraft = (text) => chat && setDrafts((d) => ({ ...d, [chat.id]: text }))

  const send = () => {
    const t = draft.trim()
    if (!t || !chat) return
    const id = chat.id
    const them = chat.with
    const p = ownerOf(them)
    setChats((l) => l.map((c) => (c.id === id ? { ...c, messages: [...c.messages, { id: uid(), from: 'me', text: t, time: Date.now() }] } : c)))
    setDrafts((d) => ({ ...d, [id]: '' }))
    const answer = pickReply()
    const wait = replyDelay()
    window.setTimeout(() => setTyping((x) => [...x, id]), 700)
    window.setTimeout(() => {
      setTyping((x) => x.filter((v) => v !== id))
      const here = activeRef.current === id
      setChats((l) => l.map((c) => (c.id === id ? { ...c, messages: [...c.messages, { id: uid(), from: them, text: answer, time: Date.now() }], unread: here ? 0 : (c.unread ?? 0) + 1 } : c)))
      if (!here) toast({ title: p.name, body: answer, icon: 'chat' })
    }, 700 + wait)
  }

  const react = (msgId, emoji) => {
    if (!chat) return
    setChats((l) =>
      l.map((c) =>
        c.id === chat.id
          ? {
              ...c,
              messages: c.messages.map((m) => {
                if (m.id !== msgId) return m
                const r = { ...(m.reactions ?? {}) }
                if (r[emoji]) delete r[emoji]
                else r[emoji] = true
                return { ...m, reactions: r }
              }),
            }
          : c,
      ),
    )
  }

  const clearChat = () => {
    if (!chat) return
    const saved = chat.messages
    const id = chat.id
    setChats((l) => l.map((c) => (c.id === id ? { ...c, messages: [] } : c)))
    toast({ title: 'Chat cleared', body: person.name, icon: 'trash', tone: 'danger', action: { label: 'Undo', run: () => setChats((l) => l.map((c) => (c.id === id ? { ...c, messages: saved } : c))) } })
  }

  const blocks = chat ? groupMessages(chat.messages) : []
  const theirDeals = person ? deals.filter((d) => d.owner === person.id) : []
  const pipe = theirDeals.filter((d) => !['won', 'lost'].includes(d.stage)).reduce((s, d) => s + d.value, 0)
  const showList = !narrow || !showChat
  const showPane = !narrow || showChat
  const unreadTotal = chats.reduce((s, c) => s + (c.id === active ? 0 : c.unread ?? 0), 0)

  return (
    <div className="ms-page">
      <PageHead title="Messages" sub={unreadTotal ? `${unreadTotal} unread message${unreadTotal === 1 ? '' : 's'} from your team` : `${online.length} teammates online right now`}>
        <NewChat onPick={startWith} />
      </PageHead>

      <div className={cx('ms', wide && info && chat && 'with-info')}>
        {showList ? (
          <Card className="ms-list" d={0}>
            <div className="ms-online rv" style={{ '--i': 0 }}>
              <small>Online now</small>
              <div className="ms-online-row">
                {online.map((t, i) => (
                  <button key={t.id} type="button" onClick={() => startWith(t.id)} style={{ '--i': i }} data-tip={t.name}>
                    <Avatar name={t.name} hue={t.hue} size={40} online />
                    <span>{t.name.split(' ')[0]}</span>
                  </button>
                ))}
              </div>
            </div>
            <SearchInput value={q} onChange={setQ} placeholder="Search people or messages…" className="rv ms-search" />
            <ul className="ms-convs">
              {list.map((c, i) => {
                const p = ownerOf(c.with)
                const last = lastOf(c)
                const unread = c.id === active ? 0 : c.unread ?? 0
                const busy = typing.includes(c.id)
                return (
                  <li key={c.id} style={{ '--i': i }}>
                    <button type="button" className={cx('ms-conv', c.id === active && 'on', unread && 'unread')} onClick={() => select(c.id)} aria-current={c.id === active ? 'true' : undefined}>
                      <Avatar name={p.name} hue={p.hue} size={44} online={p.online} />
                      <span className="ms-conv-main">
                        <span className="ms-conv-top">
                          <strong>{p.name}</strong>
                          <time>{last ? ago(last.time, now) : ''}</time>
                        </span>
                        <span className="ms-conv-bot">
                          <small className={cx(busy && 'typing')}>{busy ? 'typing…' : last ? `${last.from === 'me' ? 'You: ' : ''}${last.text}` : 'Say hello 👋'}</small>
                          {unread ? <em>{unread}</em> : null}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            {!list.length ? <Empty icon="search" title={`No chats match “${q}”`} body="Try a teammate’s name." /> : null}
          </Card>
        ) : null}

        {showPane ? (
          <Card className="ms-chat" d={80}>
            {chat && person ? (
              <>
                <header className="ms-head">
                  {narrow ? (
                    <button type="button" className="icon-btn sm" onClick={() => setShowChat(false)} aria-label="Back to conversations">
                      <Icon name="arrowLeft" size={18} />
                    </button>
                  ) : null}
                  <Avatar name={person.name} hue={person.hue} size={44} online={person.online} />
                  <div className="ms-head-txt">
                    <strong>{person.name}</strong>
                    <small className={cx(isTyping && 'typing', person.online && 'on')}>{isTyping ? 'typing…' : `${person.role} · ${person.online ? 'Online' : 'Away'}`}</small>
                  </div>
                  <div className="ms-head-acts">
                    <button type="button" className="icon-btn sm" onClick={() => toast({ title: `Calling ${person.name}…`, body: 'Voice call started', icon: 'phone' })} aria-label="Voice call" data-tip="Call">
                      <Icon name="phone" size={18} />
                    </button>
                    <button type="button" className="icon-btn sm" onClick={() => toast({ title: `Video call with ${person.name.split(' ')[0]}`, body: 'Opening your camera…', icon: 'video' })} aria-label="Video call" data-tip="Video">
                      <Icon name="video" size={18} />
                    </button>
                    {wide ? (
                      <button type="button" className={cx('icon-btn sm', info && 'on')} onClick={() => setInfo((v) => !v)} aria-label="Toggle details" aria-pressed={info} data-tip="Details">
                        <Icon name="info" size={18} />
                      </button>
                    ) : null}
                    <Menu
                      icon="dotsV"
                      items={[
                        { label: 'View their deals', icon: 'board', run: () => go('deals', person.id) },
                        { label: 'Mute notifications', icon: 'bell', run: () => toast({ title: 'Muted for 8 hours', body: person.name, icon: 'bell' }) },
                        'divider',
                        { label: 'Clear chat', icon: 'trash', tone: 'danger', run: clearChat },
                      ]}
                    />
                  </div>
                </header>

                <div className="ms-body" ref={body} key={chat.id}>
                  {blocks.length ? (
                    blocks.map((b, bi) =>
                      b.type === 'day' ? (
                        <div key={b.key} className="ms-day">
                          <span>{dayLabel(b.time, now)}</span>
                        </div>
                      ) : (
                        <div key={b.key} className={cx('ms-group', b.from === 'me' && 'mine')} style={{ '--i': Math.min(bi, 8) }}>
                          {b.from === 'me' ? null : <Avatar name={person.name} hue={person.hue} size={32} />}
                          <div className="ms-bubbles">
                            {b.items.map((m) => {
                              const rx = Object.keys(m.reactions ?? {})
                              return (
                                <div key={m.id} className="ms-bwrap">
                                  <div className="ms-b">
                                    {m.text}
                                    <span className="ms-rbar" role="group" aria-label="React">
                                      {REACTS.map((e) => (
                                        <button key={e} type="button" className={cx(m.reactions?.[e] && 'on')} onClick={() => react(m.id, e)} aria-label={`React ${e}`}>
                                          {e}
                                        </button>
                                      ))}
                                    </span>
                                  </div>
                                  {rx.length ? (
                                    <div className="ms-rx">
                                      {rx.map((e) => (
                                        <button key={e} type="button" onClick={() => react(m.id, e)} aria-label={`Remove ${e}`}>
                                          {e} <b>1</b>
                                        </button>
                                      ))}
                                    </div>
                                  ) : null}
                                </div>
                              )
                            })}
                            <time>{ampm(hhmm(new Date(b.items[b.items.length - 1].time)))}</time>
                          </div>
                        </div>
                      ),
                    )
                  ) : (
                    <div className="ms-hello">
                      <Avatar name={person.name} hue={person.hue} size={64} online={person.online} />
                      <strong>Start a conversation with {person.name.split(' ')[0]}</strong>
                      <p>Messages are private to the two of you.</p>
                      <div className="ms-hello-btns">
                        {['Hey! Got a minute? 👋', 'Can you review the proposal?', 'Great work today 🙌'].map((s) => (
                          <button key={s} type="button" onClick={() => setDraft(s)}>
                            {s}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {isTyping ? (
                    <div className="ms-group typing">
                      <Avatar name={person.name} hue={person.hue} size={32} />
                      <div className="ms-b ms-dots" aria-label={`${person.name} is typing`}>
                        <i />
                        <i />
                        <i />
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
                  <button type="button" className="icon-btn sm" onClick={() => toast({ title: 'Attachments', body: 'File sharing is part of the full version.', icon: 'paperclip' })} aria-label="Attach a file">
                    <Icon name="paperclip" size={18} />
                  </button>
                  <textarea
                    ref={input}
                    rows={Math.min(4, Math.max(1, draft.split('\n').length))}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        send()
                      }
                    }}
                    placeholder={`Message ${person.name.split(' ')[0]}…`}
                    aria-label={`Message ${person.name}`}
                  />
                  <button type="submit" className="ms-send" disabled={!draft.trim()} aria-label="Send message">
                    <Icon name="send" size={18} />
                  </button>
                </form>
              </>
            ) : (
              <Empty icon="chat" title="No conversation selected" body="Pick a teammate on the left to start chatting." />
            )}
          </Card>
        ) : null}

        {wide && info && chat && person ? (
          <Card className="ms-info" d={160}>
            <div className="ms-info-top rv" style={{ '--i': 0 }}>
              <Avatar name={person.name} hue={person.hue} size={76} online={person.online} />
              <strong>{person.name}</strong>
              <small>{person.role}</small>
            </div>
            <div className="ms-info-acts rv" style={{ '--i': 1 }}>
              <button
                type="button"
                className="btn soft sm"
                onClick={async () => {
                  const ok = await copyText(person.email)
                  toast({ title: ok ? 'Email copied' : 'Copy blocked by the browser', body: person.email, icon: 'copy' })
                }}
              >
                <Icon name="copy" size={15} /> Email
              </button>
              <button type="button" className="btn soft sm" onClick={() => go('deals', person.id)}>
                <Icon name="board" size={15} /> Deals
              </button>
            </div>
            <dl className="ms-info-list rv" style={{ '--i': 2 }}>
              <div>
                <dt>Email</dt>
                <dd>{person.email}</dd>
              </div>
              <div>
                <dt>Open pipeline</dt>
                <dd>{usd(pipe)}</dd>
              </div>
              <div>
                <dt>Deals owned</dt>
                <dd>{theirDeals.length}</dd>
              </div>
            </dl>
            {person.quota ? (
              <div className="ms-quota rv" style={{ '--i': 3 }}>
                <div>
                  <small>Quota this quarter</small>
                  <strong>{Math.round((person.won / person.quota) * 100)}%</strong>
                </div>
                <Progress value={(person.won / person.quota) * 100} />
                <small>
                  {usd(person.won)} of {usd(person.quota)}
                </small>
              </div>
            ) : null}
            <p className="ms-info-sec rv" style={{ '--i': 4 }}>
              Shared files
            </p>
            <ul className="ms-files rv" style={{ '--i': 5 }}>
              {[
                ['Q4 pricing proposal.pdf', '2.4 MB', 'file'],
                ['Pipeline review.png', '840 KB', 'image'],
                ['Kickoff notes.docx', '120 KB', 'note'],
              ].map(([n, s, ic]) => (
                <li key={n}>
                  <span>
                    <Icon name={ic} size={16} />
                  </span>
                  <span>
                    <strong>{n}</strong>
                    <small>{s}</small>
                  </span>
                  <button type="button" className="icon-btn sm" onClick={() => toast({ title: 'Download started', body: n, icon: 'download' })} aria-label={`Download ${n}`}>
                    <Icon name="download" size={16} />
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        ) : null}
      </div>
      <span className="sr-only" aria-live="polite">
        {isTyping && person ? `${person.name} is typing` : ''}
      </span>
    </div>
  )
}
