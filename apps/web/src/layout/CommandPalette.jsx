import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import Icon from '../components/Icon'
import { Avatar, Kbd, Logo } from '../components/ui'
import { useApp } from '../app/store'
import { NAV } from '../app/nav'
import { cx, usd } from '../lib/format'

export default function CommandPalette() {
  const { palette, setPalette } = useApp()
  /* stays mounted for a moment so the exit animation can play */
  const [leaving, setLeaving] = useState(false)
  const close = () => {
    setLeaving(true)
    window.setTimeout(() => {
      setPalette(false)
      setLeaving(false)
    }, 190)
  }
  if (!palette) return null
  return <Palette onClose={close} leaving={leaving} />
}

function Palette({ onClose, leaving }) {
  const app = useApp()
  const { go, deals, contacts, companies, tasks, openModal, companyOf, updatePrefs, theme, ownerOf } = app
  const [q, setQ] = useState('')
  const [cursor, setCursor] = useState(0)

  const results = useMemo(() => {
    const term = q.trim().toLowerCase()
    const match = (...xs) => xs.some((s) => s && String(s).toLowerCase().includes(term))
    const actions = [
      { title: 'New deal', icon: 'plus', meta: 'Add a deal to the pipeline', run: () => openModal('deal') },
      { title: 'New contact', icon: 'userPlus', meta: 'Add a person', run: () => openModal('contact') },
      { title: 'New task', icon: 'note', meta: 'Add a to-do', run: () => openModal('task') },
      { title: 'New event', icon: 'calendar', meta: 'Book a meeting', run: () => openModal('event') },
      { title: 'Compose email', icon: 'send', meta: 'Write to a contact', run: () => openModal('compose') },
      { title: 'Add new board', icon: 'grid', meta: 'Pin a board to your dashboard', run: () => openModal('board') },
      { title: `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`, icon: theme === 'dark' ? 'sun' : 'moon', meta: 'Appearance', run: () => updatePrefs({ theme: theme === 'dark' ? 'light' : 'dark' }) },
      { title: 'Keyboard shortcuts', icon: 'keyboard', meta: 'See every shortcut', run: () => openModal('shortcuts') },
    ]
      .filter((a) => !term || match(a.title, a.meta))
      .map((a) => ({ ...a, type: 'Actions', key: `a-${a.title}` }))
    const pages = NAV.filter((n) => !term || match(n.label, n.hint)).map((n) => ({
      type: 'Pages',
      key: `p-${n.id}`,
      icon: n.icon,
      title: n.label,
      meta: n.hint,
      run: () => go(n.id),
    }))
    if (!term) return [...actions.slice(0, 6), ...pages]
    const dealHits = deals
      .filter((d) => match(d.name, d.id, companyOf(d.company).name))
      .slice(0, 4)
      .map((d) => ({ type: 'Deals', key: `d-${d.id}`, logo: companyOf(d.company), title: d.name, meta: `${d.id} · ${companyOf(d.company).name} · ${usd(d.value)}`, run: () => openModal('dealDrawer', { id: d.id }) }))
    const people = contacts
      .filter((c) => match(c.name, c.email, c.role))
      .slice(0, 4)
      .map((c) => ({ type: 'Contacts', key: `c-${c.id}`, person: c, title: c.name, meta: `${c.role} · ${companyOf(c.company).name}`, run: () => openModal('contactDrawer', { id: c.id }) }))
    const cos = companies
      .filter((c) => match(c.name, c.industry, c.city))
      .slice(0, 3)
      .map((c) => ({ type: 'Companies', key: `co-${c.id}`, logo: c, title: c.name, meta: `${c.industry} · ${c.city}`, run: () => go('contacts', `company:${c.id}`) }))
    const todo = tasks
      .filter((t) => match(t.title, t.tag))
      .slice(0, 3)
      .map((t) => ({ type: 'Tasks', key: `t-${t.id}`, icon: 'note', title: t.title, meta: `${t.tag} · ${ownerOf(t.assignees[0]).name}`, run: () => go('tasks', t.id) }))
    return [...actions, ...pages, ...dealHits, ...people, ...cos, ...todo]
  }, [q, deals, contacts, companies, tasks, go, openModal, companyOf, updatePrefs, theme, ownerOf])

  const active = Math.min(cursor, Math.max(0, results.length - 1))
  const pick = (r) => {
    onClose()
    r.run()
  }
  const onKey = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCursor((c) => Math.min(results.length - 1, c + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCursor((c) => Math.max(0, c - 1))
    } else if (e.key === 'Enter' && results[active]) {
      pick(results[active])
    } else if (e.key === 'Escape') {
      onClose()
    }
  }

  useEffect(() => {
    document.querySelector('.palette-row.on')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  let lastType = null
  return createPortal(
    <div className={cx('veil palette-veil', leaving && 'out')} onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Search and commands">
        <label className="palette-input">
          <Icon name="search" size={21} />
          <input
            autoFocus
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setCursor(0)
            }}
            onKeyDown={onKey}
            placeholder="Search deals, contacts, pages or type a command…"
            aria-label="Search"
          />
          <Kbd>esc</Kbd>
        </label>
        <div className="palette-list">
          {results.length === 0 ? <p className="palette-empty">No results for “{q}”</p> : null}
          {results.map((r, i) => {
            const head = r.type !== lastType ? r.type : null
            lastType = r.type
            return (
              <div key={r.key}>
                {head ? <h6>{head}</h6> : null}
                <button type="button" className={cx('palette-row', i === active && 'on')} style={{ '--i': i }} onMouseMove={() => setCursor(i)} onClick={() => pick(r)}>
                  <span className="palette-ic">
                    {r.logo ? <Logo item={r.logo} size={30} /> : r.person ? <Avatar person={r.person} size={30} /> : <Icon name={r.icon} size={18} />}
                  </span>
                  <span className="palette-txt">
                    <strong>{r.title}</strong>
                    <small>{r.meta}</small>
                  </span>
                  <Icon name="arrowRight" size={16} className="palette-go" />
                </button>
              </div>
            )
          })}
        </div>
        <footer className="palette-foot">
          <span>
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> move
          </span>
          <span>
            <Kbd>↵</Kbd> open
          </span>
          <span>
            <Kbd>⌘</Kbd>
            <Kbd>K</Kbd> anywhere
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
