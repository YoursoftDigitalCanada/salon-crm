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

/**
 * The app mark: the Zodo logo (our tech company's; brand/zodo-logo.svg is the source). `bare` marks the intro's copy
 * (it glows and pops in on its dark backdrop).
 */
export function BrandMark({ size = 48, bare = false }) {
  const id = useId().replace(/:/g, '')
  return (
    <svg width={size} height={size} viewBox="16 14 115 115" fill="none" aria-hidden="true" className={bare ? 'brand-bare' : 'brand-zodo'}>
      <defs>
        <clipPath id={`${id}-c`}>
          <path d="M16 38.707C16 25.0617 27.0617 14 40.707 14H106.293C119.938 14 131 25.0617 131 38.707V104.293C131 117.938 119.938 129 106.293 129H40.707C27.0617 129 16 117.938 16 104.293V38.707Z" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${id}-c)`}>
        <path className="brand-bg" d="M16 38.707C16 25.0617 27.0617 14 40.707 14H106.293C119.938 14 131 25.0617 131 38.707V104.293C131 117.938 119.938 129 106.293 129H40.707C27.0617 129 16 117.938 16 104.293V38.707Z" fill="#fff" />
        <path d="M71.1426 14C81.4872 18.8569 84.9147 22.9866 88.4375 31.8564C70.5516 31.7859 56.7128 30.8133 44.751 32.1934C40.2357 34.0938 38.5861 35.7199 37.6758 41.0654C38.2743 46.8918 40.1164 48.5757 44.751 50.1621H78.5547L40.7801 89.5806C37.9941 93.5171 38.3839 95.6219 38.2373 97.7984C30.4475 102.843 23.115 107.887 18.6963 115.636C16.9262 111.499 16.2283 109.016 16.1133 103.956V38.5947C16.505 30.109 18.6299 26.4637 23.75 20.7383C29.7322 15.7403 33.8764 14.2121 41.9434 14H71.1426Z" fill="#67B52F" />
        <path d="M71.2539 14C81.8301 19.1815 85.046 23.3444 88.4365 31.8564H101.576C108.129 32.281 109.749 34.1011 111.459 38.2578C112.289 42.8708 111.725 45.3245 108.202 49.376L75.5215 82.8428C102.39 84.2666 114.413 80.2427 131.112 65.5479V39.3809L130.214 31.8564C125.242 19.4266 120.283 15.3124 106.854 14H71.2539Z" fill="#01ACE2" />
        <path d="M70.2422 88.1211L75.9697 82.2812C101.688 83.3246 113.908 80.5619 130.999 65.0986V102.496L130.774 107.55C130.288 110.906 129.761 112.692 128.191 115.636C126.504 118.83 125.307 120.41 122.688 122.823C119.906 124.979 118.187 126.055 114.603 127.54C111.304 128.46 109.398 128.865 105.73 129H80.3496C71.951 123.825 69.4347 115.214 63.5039 106.314H101.463L105.73 105.836C109.977 105.185 111.633 101.004 111.907 97.2178L111.896 96.7686C111.405 94.4039 111.153 93.2058 109.437 90.9287C107.332 89.0427 105.929 88.3859 102.923 88.1211H70.2422Z" fill="#F87B01" />
        <path d="M80.4629 129C72.2887 123.875 69.5666 115.513 63.5049 106.314H46.7524C42.505 106.12 40.7791 103.868 40.7791 103.868C40.7791 103.868 38.0414 101.419 38.2363 97.7983C30.4575 103.096 23.0269 108.095 18.6953 115.748C21.6315 120.793 23.7672 123.039 28.5781 125.855C32.4252 127.996 35.0599 128.5 40.0332 129H80.4629Z" fill="#FDBF02" />
      </g>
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
