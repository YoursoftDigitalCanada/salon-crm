import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import { useAuth } from '../app/auth'
import Icon from '../components/Icon'
import { Avatar, MenuItem, Popover } from '../components/ui'
import { useApp } from '../app/store'
import { cx } from '../lib/format'
import { useDockMagnify } from '../lib/dock'
import { preloadPage } from '../pages'

/** The app mark. `bare` draws only the white "P." with no tile behind it (used by the intro). */
export function BrandMark({ size = 48, bare = false }) {
  const id = useId().replace(/:/g, '')
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className={bare ? 'brand-bare' : undefined}>
      {bare ? null : (
        <>
          <defs>
            <linearGradient id={id} x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="var(--accent-2)" />
              <stop offset="1" stopColor="var(--accent-deep)" />
            </linearGradient>
          </defs>
          <rect className="brand-bg" width="48" height="48" rx="15" fill={`url(#${id})`} />
        </>
      )}
      <path className="brand-stroke" d="M16 34V15h9.5a6.5 6.5 0 0 1 0 13H16" fill="none" stroke="#fff" strokeWidth="4.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle className="brand-dot" cx="33.5" cy="34" r="3" fill="#fff" />
    </svg>
  )
}

function UserMenu() {
  const { user, go, openModal, replayIntro } = useApp()
  const { session } = useAuth()
  const { t } = useTranslation()
  const navigate = useNavigate()
  /* Phase 16: the super-admin panel, for platform admins only (not while acting as someone) */
  const platformAdmin = !!session?.user.isPlatformAdmin && !session.impersonation
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button ref={anchor} type="button" className="band-user" onClick={() => setOpen((o) => !o)} aria-label="Account menu">
        <Avatar name={user.name} hue={user.hue} size={38} />
      </button>
      <Popover open={open} onClose={close} anchor={anchor} align="start" width={250}>
        <div className="user-card">
          <Avatar name={user.name} hue={user.hue} size={42} online />
          <div>
            <strong>{user.name}</strong>
            <small>{user.email}</small>
          </div>
        </div>
        <MenuItem icon="user" onClick={() => (close(), go('settings', 'profile'))}>
          My profile
        </MenuItem>
        <MenuItem icon="palette" onClick={() => (close(), go('settings', 'appearance'))}>
          Appearance
        </MenuItem>
        <MenuItem icon="keyboard" kbd="?" onClick={() => (close(), openModal('shortcuts'))}>
          Keyboard shortcuts
        </MenuItem>
        <MenuItem icon="replay" onClick={() => (close(), replayIntro())}>
          Replay intro
        </MenuItem>
        {platformAdmin ? (
          <MenuItem icon="shield" onClick={() => (close(), navigate('/admin'))}>
            {t('admin.open')}
          </MenuItem>
        ) : null}
        <hr />
        <MenuItem icon="logout" tone="danger" onClick={() => (close(), openModal('logout'))}>
          Log out
        </MenuItem>
      </Popover>
    </>
  )
}

export default function Sidebar() {
  const { view, go, emails, premium, nav } = useApp()
  const ITEMS = nav.filter((n) => n.rail)
  const body = useRef(null)
  const ind = useRef(null)
  const unread = emails.some((e) => e.folder === 'inbox' && e.unread)
  useDockMagnify(body)

  /* the white tile slides to the active item; written to the DOM so it never re-renders */
  useLayoutEffect(() => {
    const place = () => {
      const btn = body.current?.querySelector(`[data-id="${view}"]`)
      if (!ind.current) return
      if (!btn) {
        ind.current.style.opacity = '0'
        return
      }
      ind.current.style.opacity = '1'
      /* `translate` (not transform): the dock magnifier owns scale/transform on this tile */
      ind.current.style.translate = `${btn.offsetLeft}px ${btn.offsetTop}px`
    }
    place()
    const ro = new ResizeObserver(place)
    ro.observe(body.current)
    return () => ro.disconnect()
  }, [view, ITEMS.length])

  return (
    <aside className="rail">
      <button type="button" className="rail-logo" onClick={() => go('dashboard')} aria-label="Home">
        <BrandMark size={50} />
      </button>
      <nav className="band" aria-label="Main">
        <svg className="band-cap top" viewBox="0 0 124 80" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 0C0 44 124 26 124 80H0Z" />
        </svg>
        <div className="band-body" ref={body}>
          <span className="band-ind" ref={ind} />
          {ITEMS.map((n, i) => (
            <button
              key={n.id}
              type="button"
              data-id={n.id}
              className={cx('band-item', view === n.id && 'on')}
              onClick={() => go(n.id)}
              onPointerEnter={() => preloadPage(n.id)}
              aria-label={n.label}
              aria-current={view === n.id ? 'page' : undefined}
              style={{ '--i': i }}
            >
              <Icon name={n.icon} size={21} />
              {n.badge && !premium ? <em className="band-badge">{n.badge}</em> : null}
              {n.id === 'inbox' && unread ? <i className="band-dot" /> : null}
              <span className="band-tip">{n.label}</span>
            </button>
          ))}
          <i className="band-sep" />
          <UserMenu />
        </div>
        <svg className="band-cap bottom" viewBox="0 0 124 80" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 80C0 36 124 54 124 0H0Z" />
        </svg>
      </nav>
    </aside>
  )
}
