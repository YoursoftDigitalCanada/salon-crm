import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Icon from '../components/Icon'
import { Kbd, MenuItem, Popover, Segmented } from '../components/ui'
import { useApp } from '../app/store'
import { useServerNotifications } from '../app/notifications'
import { SEARCH_PROMPTS } from '../data/config'
import { ago, cx, dateLong, usd } from '../lib/format'
import { useNow } from '../lib/hooks'
import { preloadPage } from '../pages'
import { downloadCsv, downloadJson } from '../lib/files'

/** Types each prompt out, holds it, then deletes it — written into the DOM so the bar never re-renders. */
function useTypewriter(ref) {
  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    el.textContent = SEARCH_PROMPTS[0]
    let p = 0
    let n = SEARCH_PROMPTS[0].length
    let dir = -1
    let t = 0
    const tick = () => {
      const text = SEARCH_PROMPTS[p]
      n += dir
      el.textContent = text.slice(0, Math.max(0, n))
      let wait = dir > 0 ? 50 + Math.random() * 55 : 24
      if (dir > 0 && n >= text.length) {
        dir = -1
        wait = p === 0 ? 4200 : 2200
      } else if (dir < 0 && n <= 0) {
        dir = 1
        p = (p + 1) % SEARCH_PROMPTS.length
        wait = 380
      }
      t = window.setTimeout(tick, wait)
    }
    t = window.setTimeout(tick, 5200)
    return () => window.clearTimeout(t)
  }, [ref])
}

const KIND_ICON = { stock: ['archive', 'amber'], event: ['calendar', 'accent'], message: ['chat', 'blue'], deal: ['trophy', 'green'], mention: ['sparkle', 'accent'], task: ['clock', 'amber'], review: ['star', 'red'] }

function Bell() {
  const { notifications: local, setNotifications, go } = useApp()
  const server = useServerNotifications()
  const now = useNow(30000)
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  // The server's (low stock…) and this tab's own, newest first.
  const notifications = [
    ...server.items.map((n) => ({ id: n.id, kind: n.type === 'low_stock' ? 'stock' : n.type === 'review_unhappy' ? 'review' : n.type === 'staff_late' ? 'task' : 'server', server: true, title: n.title, sub: n.body ?? '', link: n.link, time: Date.parse(n.at), unread: !n.read })),
    ...local,
  ].sort((a, b) => b.time - a.time)
  const unread = notifications.filter((n) => n.unread).length
  /** "/inventory/<id>" → the page and its param. */
  const follow = (link) => {
    const [, page, ...rest] = link.split('/')
    if (page) go(page, rest.join('/'))
  }
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={cx('icon-btn ring-bell', open && 'on')}
        onClick={() => setOpen((o) => !o)}
        aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}
        style={{ '--i': 1 }}
      >
        <Icon name="bell" size={22} />
        {unread ? <i className="bell-dot" /> : null}
      </button>
      <Popover open={open} onClose={close} anchor={anchor} width={360}>
        <div className="pop-head">
          <strong>Notifications</strong>
          <button type="button" className="link-btn" disabled={!unread} onClick={() => (server.read(), setNotifications((l) => l.map((x) => ({ ...x, unread: false }))))}>
            Mark all as read
          </button>
        </div>
        <div className="notif-list">
          {notifications.slice(0, 7).map((n, i) => {
            const [icon, tone] = KIND_ICON[n.kind] ?? ['bell', 'accent']
            return (
              <button
                key={n.id}
                type="button"
                className={cx('notif', n.unread && 'unread')}
                style={{ '--i': i }}
                onClick={() => {
                  if (!n.server) return setNotifications((l) => l.map((x) => (x.id === n.id ? { ...x, unread: false } : x)))
                  if (n.unread) server.read([n.id])
                  if (n.link) (close(), follow(n.link))
                }}
              >
                <span className={cx('notif-ic', tone)}>
                  <Icon name={icon} size={17} />
                </span>
                <span className="notif-txt">
                  <strong>{n.kind === 'message' ? `${n.from} · ${n.topic}` : n.title}</strong>
                  <small>{n.kind === 'message' ? n.preview : n.kind === 'event' ? `${n.sub} · ${dateLong(n.when)}` : n.amount ? `${n.sub} · ${usd(n.amount)}` : n.sub}</small>
                  <em>{ago(n.time, now)}</em>
                </span>
              </button>
            )
          })}
        </div>
        <button type="button" className="pop-foot" onClick={() => (close(), go('activity'))}>
          View all activity <Icon name="arrowRight" size={15} />
        </button>
      </Popover>
    </>
  )
}

function Export() {
  const { deals, contacts, tasks, companyOf, contactOf, ownerOf, toast } = useApp()
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  const stamp = new Date().toISOString().slice(0, 10)

  const run = (kind) => {
    close()
    if (kind === 'deals') {
      downloadCsv(`salon-deals-${stamp}`, deals, [
        { label: 'ID', get: (d) => d.id },
        { label: 'Deal', get: (d) => d.name },
        { label: 'Company', get: (d) => companyOf(d.company).name },
        { label: 'Contact', get: (d) => contactOf(d.contact).name },
        { label: 'Stage', get: (d) => d.stage },
        { label: 'Value (USD)', get: (d) => d.value },
        { label: 'Owner', get: (d) => ownerOf(d.owner).name },
        { label: 'Close date', get: (d) => new Date(d.close).toISOString().slice(0, 10) },
      ])
      toast({ title: 'Deals exported', body: `${deals.length} rows saved as CSV`, icon: 'download' })
    } else if (kind === 'contacts') {
      downloadCsv(`salon-contacts-${stamp}`, contacts, [
        { label: 'Name', get: (c) => c.name },
        { label: 'Email', get: (c) => c.email },
        { label: 'Phone', get: (c) => c.phone },
        { label: 'Company', get: (c) => companyOf(c.company).name },
        { label: 'Role', get: (c) => c.role },
        { label: 'Status', get: (c) => c.status },
        { label: 'Lead score', get: (c) => c.score },
      ])
      toast({ title: 'Contacts exported', body: `${contacts.length} rows saved as CSV`, icon: 'download' })
    } else if (kind === 'tasks') {
      downloadCsv(`salon-tasks-${stamp}`, tasks, [
        { label: 'Task', get: (t) => t.title },
        { label: 'Status', get: (t) => t.status },
        { label: 'Priority', get: (t) => t.priority },
        { label: 'Progress %', get: (t) => t.progress },
        { label: 'Due', get: (t) => new Date(t.due).toISOString().slice(0, 10) },
      ])
      toast({ title: 'Tasks exported', body: `${tasks.length} rows saved as CSV`, icon: 'download' })
    } else {
      downloadJson(`salon-backup-${stamp}`, { exported: new Date().toISOString(), deals, contacts, tasks })
      toast({ title: 'Backup downloaded', body: 'Deals, contacts and tasks saved as JSON', icon: 'download' })
    }
  }

  return (
    <>
      <button ref={anchor} type="button" className={cx('btn outline export-btn', open && 'on')} onClick={() => setOpen((o) => !o)} style={{ '--i': 3 }} aria-haspopup="menu">
        <Icon name="download" size={17} />
        <span className="lbl">Export data</span>
        <span className="badge">csv</span>
      </button>
      <Popover open={open} onClose={close} anchor={anchor} width={240}>
        <p className="pop-label">Download as CSV</p>
        <MenuItem icon="board" onClick={() => run('deals')}>
          Deals
        </MenuItem>
        <MenuItem icon="users" onClick={() => run('contacts')}>
          Contacts
        </MenuItem>
        <MenuItem icon="note" onClick={() => run('tasks')}>
          Tasks
        </MenuItem>
        <hr />
        <MenuItem icon="layers" onClick={() => run('all')}>
          Full backup (JSON)
        </MenuItem>
      </Popover>
    </>
  )
}

export default function TopBar() {
  const { view, go, theme, updatePrefs, setPalette, openModal, nav } = useApp()
  const TABS = nav.filter((n) => n.top)
  const tabs = useRef(null)
  const ind = useRef(null)
  const typed = useRef(null)
  useTypewriter(typed)

  useLayoutEffect(() => {
    const place = () => {
      const btn = tabs.current?.querySelector(`[data-id="${view}"]`)
      if (!ind.current) return
      if (!btn) {
        ind.current.style.opacity = '0'
        return
      }
      const label = btn.querySelector('.lbl-txt') ?? btn
      ind.current.style.opacity = '1'
      ind.current.style.width = `${label.offsetWidth}px`
      ind.current.style.transform = `translateX(${btn.offsetLeft + label.offsetLeft}px)`
    }
    place()
    const ro = new ResizeObserver(place)
    ro.observe(tabs.current)
    document.fonts?.ready.then(place)
    return () => ro.disconnect()
  }, [view, TABS.length])

  return (
    <header className="topbar">
      <nav className="tabs" ref={tabs} aria-label="Sections">
        <span className="tabs-ind" ref={ind} />
        {TABS.map((t, i) => (
          <button key={t.id} type="button" data-id={t.id} className={cx('tab', view === t.id && 'on')} onClick={() => go(t.id)} onPointerEnter={() => preloadPage(t.id)} style={{ '--i': i }} aria-current={view === t.id ? 'page' : undefined}>
            <Icon name={t.id === 'dashboard' ? 'dots4' : t.icon} size={18} stroke={t.id === 'dashboard' ? 2 : 1.9} />
            <span className="lbl-txt">{t.label}</span>
          </button>
        ))}
      </nav>

      <button type="button" className="searchbar" onClick={() => setPalette(true)} aria-label="Search or type a command (⌘K)">
        <Icon name="search" size={18} />
        <span className="typed" ref={typed} />
        <Kbd>⌘K</Kbd>
      </button>

      <div className="top-actions">
        <Segmented
          className="theme-seg accent"
          size="sm"
          label="Colour theme"
          value={theme}
          onChange={(v) => updatePrefs({ theme: v })}
          items={[
            { value: 'light', label: 'Light', icon: 'sun' },
            { value: 'dark', label: 'Dark', icon: 'moon' },
          ]}
        />
        <Bell />
        <button type="button" className="icon-btn spin-gear" onClick={() => go('settings')} aria-label="Settings" style={{ '--i': 2 }}>
          <Icon name="gear" size={22} />
        </button>
        <Export />
        <button type="button" className="btn solid add-board" onClick={() => openModal('board')} style={{ '--i': 4 }} aria-label="Add new board">
          <Icon name="plus" size={18} stroke={2.4} className="ic" />
          <span className="lbl">Add new board</span>
        </button>
      </div>
    </header>
  )
}
