import { useEffect, useMemo, useRef, useState } from 'react'
import Icon from '../components/Icon'
import { Avatar, Card, Chip, Empty, Logo, Menu, PageHead, Progress, SearchInput, Select } from '../components/ui'
import { useApp } from '../app/store'
import { DAYS, MONTHS, ago, ampm, cx, hhmm, hueOf, uid } from '../lib/format'
import { useMedia, useNow } from '../lib/hooks'
import '../styles/pages/inbox.css'

const FOLDERS = [
  { id: 'inbox', label: 'Inbox', icon: 'inbox' },
  { id: 'starred', label: 'Starred', icon: 'star' },
  { id: 'sent', label: 'Sent', icon: 'send' },
  { id: 'archive', label: 'Archive', icon: 'archive' },
]
const LABEL_TONE = { Deal: 'accent', Customer: 'green', Urgent: 'red', Internal: 'blue', Lead: 'amber', Billing: 'pink' }
const QUICK = ['Thanks, sounds great!', 'Let’s set up a call this week.', 'I’ll get back to you shortly.']
const AUTO = [
  'Thanks for the quick reply — that works for us.',
  'Perfect, I’ll share this with the team today.',
  'Great, talk soon! I’ll send over a few times that work.',
  'Appreciate it. Could you send the updated document as well?',
]

const inFolder = (e, f) => (f === 'starred' ? e.starred : e.folder === f)
const who = (e) => (e.folder === 'sent' ? e.to ?? e.from : e.from)
const lastAt = (e) => (e.thread?.length ? e.thread[e.thread.length - 1].time : e.time)
const preview = (e) => {
  const last = e.thread?.[e.thread.length - 1]
  if (last) return `${last.from === 'me' ? 'You: ' : ''}${last.text}`
  return (e.body[1] ?? e.body[0] ?? '').replace(/\n/g, ' ')
}
const stamp = (ts) => {
  const d = new Date(ts)
  return `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} · ${ampm(hhmm(d))}`
}

function Sender({ e, size = 42 }) {
  const { companyOf } = useApp()
  if (e.company && e.folder !== 'sent') return <Logo item={companyOf(e.company)} size={size} />
  const name = who(e)
  return <Avatar name={name} hue={hueOf(name)} size={size} />
}

/* ---------------- reading pane ---------------- */
function Reader({ e, typing, onBack, onReply, onArchive, onDelete, onUnread, onStar, narrow }) {
  const { user, openModal } = useApp()
  const now = useNow(30000)
  const [draft, setDraft] = useState('')
  const box = useRef(null)
  const scroller = useRef(null)
  const name = who(e)
  const first = name.split(' ')[0]
  const count = e.thread?.length ?? 0

  useEffect(() => {
    const el = scroller.current
    if (el && count) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [count, typing])

  const send = (text) => {
    const t = (text ?? draft).trim()
    if (!t) return
    onReply(t)
    setDraft('')
  }

  return (
    <div className="ib-reader" key={e.id}>
      <header className="ib-rhead">
        {narrow ? (
          <button type="button" className="icon-btn sm" onClick={onBack} aria-label="Back to list">
            <Icon name="arrowLeft" size={18} />
          </button>
        ) : null}
        <div className="ib-rtools">
          <button type="button" className="icon-btn sm" onClick={() => box.current?.focus()} aria-label="Reply" data-tip="Reply">
            <Icon name="reply" size={18} />
          </button>
          <button type="button" className={cx('icon-btn sm ib-star', e.starred && 'on')} onClick={onStar} aria-label={e.starred ? 'Unstar' : 'Star'} aria-pressed={e.starred} data-tip={e.starred ? 'Starred' : 'Star'}>
            <Icon name="star" size={18} />
          </button>
          {e.folder !== 'archive' ? (
            <button type="button" className="icon-btn sm" onClick={onArchive} aria-label="Archive" data-tip="Archive">
              <Icon name="archive" size={18} />
            </button>
          ) : null}
          <button type="button" className="icon-btn sm" onClick={onUnread} aria-label="Mark as unread" data-tip="Mark unread">
            <Icon name="mail" size={18} />
          </button>
          <button type="button" className="icon-btn sm danger" onClick={onDelete} aria-label="Delete" data-tip="Delete">
            <Icon name="trash" size={18} />
          </button>
        </div>
        <Menu
          items={[
            ...(e.company ? [{ label: 'Create deal', icon: 'board', run: () => openModal('deal', { company: e.company }) }] : []),
            { label: 'Forward', icon: 'send', run: () => openModal('compose', { subject: `Fwd: ${e.subject}` }) },
            { label: 'New email', icon: 'edit', run: () => openModal('compose') },
          ]}
        />
      </header>

      <div className="ib-rbody" ref={scroller}>
        <h2 className="ib-subject">{e.subject}</h2>
        {e.labels?.length ? (
          <div className="ib-rlabels">
            {e.labels.map((l) => (
              <Chip key={l} tone={LABEL_TONE[l] ?? 'muted'} className="sm" dot>
                {l}
              </Chip>
            ))}
          </div>
        ) : null}

        <article className="ib-msg">
          <div className="ib-from">
            <Sender e={e} size={44} />
            <div>
              <strong>{e.folder === 'sent' ? `You → ${name}` : name}</strong>
              <small>{e.email}</small>
            </div>
            <time>
              {stamp(e.time)}
              <em>{ago(e.time, now)}</em>
            </time>
          </div>
          <div className="ib-text">
            {e.body.map((p, i) => (
              <p key={i}>{p}</p>
            ))}
          </div>
          {e.company && e.folder !== 'sent' ? (
            <button type="button" className="ib-deal" onClick={() => openModal('deal', { company: e.company })}>
              <span>
                <Icon name="sparkle" size={16} />
              </span>
              <span>
                <strong>Turn this into a deal</strong>
                <small>Add an opportunity for this company in one click</small>
              </span>
              <Icon name="arrowRight" size={16} />
            </button>
          ) : null}
        </article>

        {(e.thread ?? []).map((m, i) => (
          <article key={m.id} className={cx('ib-msg reply', m.from === 'me' && 'mine')} style={{ '--i': i }}>
            <div className="ib-from">
              {m.from === 'me' ? <Avatar name={user.name} hue={user.hue} size={34} /> : <Sender e={e} size={34} />}
              <div>
                <strong>{m.from === 'me' ? 'You' : name}</strong>
                <small>{m.from === 'me' ? user.email : e.email}</small>
              </div>
              <time>{ago(m.time, now)}</time>
            </div>
            <div className="ib-text">
              <p>{m.text}</p>
            </div>
          </article>
        ))}

        {typing ? (
          <div className="ib-typing">
            <Sender e={e} size={28} />
            <span className="ib-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <small>{first} is typing…</small>
          </div>
        ) : null}
      </div>

      <form
        className="ib-compose"
        onSubmit={(ev) => {
          ev.preventDefault()
          send()
        }}
      >
        <div className="ib-quick">
          {QUICK.map((q) => (
            <button key={q} type="button" onClick={() => send(q)}>
              {q}
            </button>
          ))}
        </div>
        <div className="ib-box">
          <textarea
            ref={box}
            rows={2}
            value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
                ev.preventDefault()
                send()
              }
            }}
            placeholder={`Reply to ${first}…`}
            aria-label={`Reply to ${name}`}
          />
          <div className="ib-box-foot">
            <span className="ib-box-tools">
              <button type="button" className="icon-btn sm" aria-label="Attach a file" data-tip="Attach">
                <Icon name="paperclip" size={17} />
              </button>
              <small>⌘ + Enter to send</small>
            </span>
            <button type="submit" className="btn accent sm" disabled={!draft.trim()}>
              <Icon name="send" size={15} /> Send
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}

/* ---------------- page ---------------- */
export default function Inbox({ param }) {
  const { emails, setEmails, openModal, toast, log } = useApp()
  const now = useNow(30000)
  const narrow = useMedia('(max-width: 860px)')
  const [folder, setFolder] = useState('inbox')
  const [label, setLabel] = useState(null)
  const [q, setQ] = useState('')
  const [openId, setOpenId] = useState(() => (emails.some((e) => e.id === param) ? param : null))
  const [typing, setTyping] = useState([])
  const [pop, setPop] = useState(null)
  const openRef = useRef(openId)
  useEffect(() => {
    openRef.current = openId
  }, [openId])

  const labels = useMemo(() => [...new Set(emails.flatMap((e) => e.labels ?? []))], [emails])
  const counts = {
    inbox: emails.filter((e) => e.folder === 'inbox' && e.unread).length,
    starred: emails.filter((e) => e.starred).length,
    sent: emails.filter((e) => e.folder === 'sent').length,
    archive: emails.filter((e) => e.folder === 'archive').length,
  }
  const inboxTotal = emails.filter((e) => e.folder === 'inbox').length
  const readPct = inboxTotal ? ((inboxTotal - counts.inbox) / inboxTotal) * 100 : 100

  const term = q.trim().toLowerCase()
  const list = emails
    .filter((e) => inFolder(e, folder))
    .filter((e) => !label || e.labels?.includes(label))
    .filter((e) => !term || [e.from, e.to, e.subject, e.email, ...e.body].some((s) => s && s.toLowerCase().includes(term)))
    .sort((a, b) => lastAt(b) - lastAt(a))
  const open = emails.find((e) => e.id === openId) ?? null

  /* ---------- actions ---------- */
  const patch = (id, p) => setEmails((l) => l.map((x) => (x.id === id ? { ...x, ...p } : x)))
  const openMail = (id) => {
    setOpenId(id)
    patch(id, { unread: false })
  }
  const star = (e) => {
    patch(e.id, { starred: !e.starred })
    setPop(e.id)
    window.setTimeout(() => setPop(null), 500)
  }
  const archive = (e) => {
    const prev = e.folder
    patch(e.id, { folder: 'archive', unread: false })
    if (openId === e.id) setOpenId(null)
    toast({ title: 'Archived', body: e.subject, icon: 'archive', action: { label: 'Undo', run: () => patch(e.id, { folder: prev }) } })
  }
  const remove = (e) => {
    const idx = emails.findIndex((x) => x.id === e.id)
    setEmails((l) => l.filter((x) => x.id !== e.id))
    if (openId === e.id) setOpenId(null)
    toast({
      title: 'Email deleted',
      body: e.subject,
      icon: 'trash',
      tone: 'danger',
      action: {
        label: 'Undo',
        run: () =>
          setEmails((l) => {
            const c = [...l]
            c.splice(Math.min(idx, c.length), 0, e)
            return c
          }),
      },
    })
  }
  const markUnread = (e) => {
    patch(e.id, { unread: true })
    setOpenId(null)
    toast({ title: 'Marked as unread', body: e.subject, icon: 'mail' })
  }
  const markAllRead = () => {
    setEmails((l) => l.map((x) => (x.folder === 'inbox' ? { ...x, unread: false } : x)))
    toast({ title: 'All caught up', body: 'Every inbox email is marked as read.', icon: 'checkCircle' })
  }
  const reply = (e, text) => {
    const at = Date.now()
    setEmails((l) => l.map((x) => (x.id === e.id ? { ...x, thread: [...(x.thread ?? []), { id: uid(), from: 'me', text, time: at }] } : x)))
    log({ type: 'email', icon: 'send', tone: 'blue', title: 'Reply sent', body: `Re: ${e.subject}` })
    toast({ title: 'Reply sent', body: `To ${who(e)}`, icon: 'send' })
    const answer = AUTO[Math.floor(Math.random() * AUTO.length)]
    window.setTimeout(() => setTyping((t) => [...t, e.id]), 1300)
    window.setTimeout(() => {
      setTyping((t) => t.filter((x) => x !== e.id))
      const here = openRef.current === e.id
      setEmails((l) =>
        l.map((x) =>
          x.id === e.id
            ? { ...x, thread: [...(x.thread ?? []), { id: uid(), from: 'them', text: answer, time: Date.now() }], unread: !here, folder: x.folder === 'archive' ? 'inbox' : x.folder }
            : x,
        ),
      )
      if (!here) toast({ title: `${who(e)} replied`, body: answer, icon: 'mail' })
    }, 4300)
  }

  const showList = !narrow || !open
  const showReader = !narrow || !!open
  const folderLabel = FOLDERS.find((f) => f.id === folder)?.label

  return (
    <div className="ib-page">
      <PageHead title="Inbox" sub={counts.inbox ? `${counts.inbox} unread email${counts.inbox === 1 ? '' : 's'} waiting for you` : 'Inbox zero — nicely done.'}>
        <button type="button" className="btn outline" onClick={markAllRead} disabled={!counts.inbox}>
          <Icon name="checkCircle" size={17} /> Mark all read
        </button>
        <button type="button" className="btn accent" onClick={() => openModal('compose')}>
          <Icon name="edit" size={17} /> Compose
        </button>
      </PageHead>

      <div className={cx('ib', narrow && open && 'reading')}>
        <Card className="ib-folders" d={0}>
          <button type="button" className="btn accent block rv" style={{ '--i': 0 }} onClick={() => openModal('compose')}>
            <Icon name="edit" size={17} /> New email
          </button>
          <nav className="ib-fnav" aria-label="Folders">
            {FOLDERS.map((f, i) => (
              <button
                key={f.id}
                type="button"
                className={cx('ib-folder rv', folder === f.id && 'on')}
                style={{ '--i': i + 1 }}
                onClick={() => {
                  setFolder(f.id)
                  setLabel(null)
                  setOpenId(null)
                }}
                aria-current={folder === f.id ? 'page' : undefined}
              >
                <Icon name={f.icon} size={18} />
                <span>{f.label}</span>
                {counts[f.id] ? <em className={cx(f.id === 'inbox' && 'hot')}>{counts[f.id]}</em> : null}
              </button>
            ))}
          </nav>
          <p className="ib-sec rv" style={{ '--i': 5 }}>
            Labels
          </p>
          <div className="ib-labels">
            {labels.map((l, i) => (
              <button key={l} type="button" className={cx('ib-label rv', label === l && 'on')} style={{ '--i': 6 + i, '--lt': `var(--${LABEL_TONE[l] === 'accent' ? 'accent' : LABEL_TONE[l] ?? 'muted'})` }} onClick={() => setLabel((x) => (x === l ? null : l))} aria-pressed={label === l}>
                <i />
                <span>{l}</span>
                <em>{emails.filter((e) => inFolder(e, folder) && e.labels?.includes(l)).length}</em>
              </button>
            ))}
          </div>
          <div className="ib-health rv" style={{ '--i': 14 }}>
            <div>
              <small>Inbox zero</small>
              <strong>{Math.round(readPct)}%</strong>
            </div>
            <Progress value={readPct} color="var(--green)" />
          </div>
        </Card>

        {showList ? (
          <Card className="ib-list" d={80}>
            <header className="ib-lhead rv" style={{ '--i': 0 }}>
              <div>
                <h3>{label ? `${folderLabel} · ${label}` : folderLabel}</h3>
                <small>
                  {list.length} conversation{list.length === 1 ? '' : 's'}
                </small>
              </div>
              <div className="ib-fsel">
                <Select
                  value={folder}
                  onChange={(v) => {
                    setFolder(v)
                    setLabel(null)
                    setOpenId(null)
                  }}
                  options={FOLDERS.map((f) => ({ value: f.id, label: `${f.label}${counts[f.id] ? ` (${counts[f.id]})` : ''}`, icon: f.icon }))}
                  align="end"
                />
              </div>
              <Menu
                items={[
                  { label: 'Mark all as read', icon: 'checkCircle', run: markAllRead },
                  { label: 'Compose', icon: 'edit', run: () => openModal('compose') },
                ]}
              />
            </header>
            <SearchInput value={q} onChange={setQ} placeholder="Search mail…" className="rv ib-search" />
            <ul className="ib-items">
              {list.map((e, i) => (
                <li key={e.id} style={{ '--i': i }}>
                  <div
                    role="button"
                    tabIndex={0}
                    className={cx('ib-item', e.unread && 'unread', openId === e.id && 'on')}
                    onClick={() => openMail(e.id)}
                    onKeyDown={(ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), openMail(e.id))}
                  >
                    <Sender e={e} size={40} />
                    <div className="ib-item-main">
                      <div className="ib-row1">
                        <strong>{e.folder === 'sent' ? `To: ${who(e)}` : who(e)}</strong>
                        <time>{ago(lastAt(e), now)}</time>
                      </div>
                      <p className="ib-subj">{e.subject}</p>
                      <p className="ib-prev">{preview(e)}</p>
                      <div className="ib-meta">
                        {(e.labels ?? []).slice(0, 2).map((l) => (
                          <Chip key={l} tone={LABEL_TONE[l] ?? 'muted'} className="sm">
                            {l}
                          </Chip>
                        ))}
                        {e.thread?.length ? (
                          <span className="ib-count">
                            <Icon name="comment" size={12} /> {e.thread.length + 1}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          className={cx('ib-star', e.starred && 'on', pop === e.id && 'pop')}
                          onClick={(ev) => {
                            ev.stopPropagation()
                            star(e)
                          }}
                          aria-label={e.starred ? 'Unstar' : 'Star'}
                          aria-pressed={e.starred}
                        >
                          <Icon name="star" size={16} />
                        </button>
                      </div>
                    </div>
                    <span className="ib-quick-acts">
                      {e.folder !== 'archive' ? (
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation()
                            archive(e)
                          }}
                          aria-label="Archive"
                          data-tip="Archive"
                        >
                          <Icon name="archive" size={15} />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          remove(e)
                        }}
                        aria-label="Delete"
                        data-tip="Delete"
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
            {!list.length ? <Empty icon={term ? 'search' : 'inbox'} title={term ? `No results for “${q}”` : 'Nothing here'} body={term ? 'Try a name, company or subject.' : 'Emails you file here will show up in this list.'} /> : null}
          </Card>
        ) : null}

        {showReader ? (
          <Card className="ib-read" d={160}>
            {open ? (
              <Reader
                key={open.id}
                e={open}
                narrow={narrow}
                typing={typing.includes(open.id)}
                onBack={() => setOpenId(null)}
                onReply={(text) => reply(open, text)}
                onArchive={() => archive(open)}
                onDelete={() => remove(open)}
                onUnread={() => markUnread(open)}
                onStar={() => star(open)}
              />
            ) : (
              <div className="ib-none">
                <span className="ib-none-art rv" style={{ '--i': 0 }}>
                  <Icon name="inbox" size={34} />
                  <i />
                </span>
                <h3 className="rv" style={{ '--i': 1 }}>
                  Select an email to read
                </h3>
                <p className="rv" style={{ '--i': 2 }}>
                  {counts.inbox ? `You have ${counts.inbox} unread email${counts.inbox === 1 ? '' : 's'} from customers and your team.` : 'You’re all caught up. New mail will land right here.'}
                </p>
                <div className="ib-none-btns rv" style={{ '--i': 3 }}>
                  {counts.inbox ? (
                    <button
                      type="button"
                      className="btn accent"
                      onClick={() => {
                        const next = emails.filter((e) => e.folder === 'inbox' && e.unread).sort((a, b) => lastAt(b) - lastAt(a))[0]
                        if (next) {
                          setFolder('inbox')
                          openMail(next.id)
                        }
                      }}
                    >
                      <Icon name="mail" size={17} /> Read latest unread
                    </button>
                  ) : null}
                  <button type="button" className="btn soft" onClick={() => openModal('compose')}>
                    <Icon name="edit" size={17} /> Compose
                  </button>
                </div>
              </div>
            )}
          </Card>
        ) : null}
      </div>
    </div>
  )
}
