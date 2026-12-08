import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import Icon from '../components/Icon'
import { Kbd } from '../components/ui'
import { useApp } from '../app/store'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { cx } from '../lib/format'
import { SEARCH_MIN } from '@salon/shared'
import { searchHits } from './search'

/* ⌘K (PLAN.md §2K "Command palette: search clients/appointments/products, run actions"; Phase 14): the salon's
   actions and pages filtered as you type, and GET /search?q= (clients, appointments, leads, tasks, products — only
   what you may see) after a short pause; an answer to an older query is dropped. */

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

const DEBOUNCE_MS = 200

/** GET /search after a pause; only the answer to the latest query is kept. */
function useSearch(q) {
  const [state, setState] = useState({ q: '', data: null, error: null })
  const latest = useRef('')
  useEffect(() => {
    const term = q.trim()
    latest.current = term
    // The API needs 2 characters (SEARCH_MIN); a shorter query isn't sent (Phase 14 review).
    if (term.length < SEARCH_MIN) return undefined
    const ctrl = new AbortController()
    const id = window.setTimeout(() => {
      api(`/search?q=${encodeURIComponent(term.slice(0, 100))}&limit=5`, { signal: ctrl.signal })
        .then((data) => latest.current === term && setState({ q: term, data, error: null }))
        .catch((error) => latest.current === term && error?.name !== 'AbortError' && setState({ q: term, data: null, error }))
    }, DEBOUNCE_MS)
    return () => {
      window.clearTimeout(id)
      ctrl.abort()
    }
  }, [q])
  const term = q.trim()
  return { data: state.q === term ? state.data : null, error: state.q === term ? state.error : null, loading: term.length >= SEARCH_MIN && state.q !== term }
}

function Palette({ onClose, leaving }) {
  const { t } = useTranslation()
  const { go, openModal, updatePrefs, theme, nav } = useApp()
  const { can, hasModule } = useAuth()
  const [q, setQ] = useState('')
  const [cursor, setCursor] = useState(0)
  const search = useSearch(q)

  const results = useMemo(() => {
    const term = q.trim().toLowerCase()
    const match = (...xs) => xs.some((s) => s && String(s).toLowerCase().includes(term))
    const actions = [
      ...(hasModule('bookings') && (can('appointments.all') || can('appointments.own')) ? [{ title: t('search.action.booking'), icon: 'calendar', meta: t('search.action.bookingMeta'), run: () => go('calendar') }] : []),
      ...(can('clients.edit') ? [{ title: t('search.action.client'), icon: 'userPlus', meta: t('search.action.clientMeta'), run: () => go('contacts') }] : []),
      ...(hasModule('crm') && can('clients.edit') ? [{ title: t('search.action.lead'), icon: 'board', meta: t('search.action.leadMeta'), run: () => openModal('deal') }] : []),
      ...(can('tasks.use') ? [{ title: t('search.action.task'), icon: 'note', meta: t('search.action.taskMeta'), run: () => openModal('task') }] : []),
      ...(hasModule('pos') && can('pos.sell') ? [{ title: t('search.action.sale'), icon: 'receipt', meta: t('search.action.saleMeta'), run: () => go('pos') }] : []),
      { title: theme === 'dark' ? t('search.action.light') : t('search.action.dark'), icon: theme === 'dark' ? 'sun' : 'moon', meta: t('search.action.appearance'), run: () => updatePrefs({ theme: theme === 'dark' ? 'light' : 'dark' }) },
      { title: t('search.action.shortcuts'), icon: 'keyboard', meta: t('search.action.shortcutsMeta'), run: () => openModal('shortcuts') },
    ]
      .filter((a) => !term || match(a.title, a.meta))
      .map((a) => ({ ...a, type: t('search.group.actions'), key: `a-${a.title}` }))
    const pages = nav
      .filter((n) => !term || match(n.label, n.hint))
      .map((n) => ({ type: t('search.group.pages'), key: `p-${n.id}`, icon: n.icon, title: n.label, meta: n.hint, run: () => go(n.id) }))
    if (!term) return [...actions.slice(0, 6), ...pages]
    const hits = searchHits(search.data).map((h) => ({ ...h, type: t(`search.group.${h.group}`), run: () => go(h.view, h.param) }))
    return [...actions, ...pages, ...hits]
  }, [q, t, go, openModal, updatePrefs, theme, nav, can, hasModule, search.data])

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
      <div className="palette" role="dialog" aria-modal="true" aria-label={t('search.label')}>
        <label className="palette-input">
          <Icon name="search" size={21} />
          <input
            autoFocus
            value={q}
            maxLength={100}
            onChange={(e) => {
              setQ(e.target.value)
              setCursor(0)
            }}
            onKeyDown={onKey}
            placeholder={t('search.placeholder')}
            aria-label={t('search.inputLabel')}
          />
          <Kbd>esc</Kbd>
        </label>
        <div className="palette-list" aria-busy={search.loading}>
          {search.error ? <p className="palette-empty">{t('search.failed')}</p> : null}
          {results.length === 0 && !search.loading && !search.error ? <p className="palette-empty">{t('search.none', { q })}</p> : null}
          {results.map((r, i) => {
            const head = r.type !== lastType ? r.type : null
            lastType = r.type
            return (
              <div key={r.key}>
                {head ? <h6>{head}</h6> : null}
                <button type="button" className={cx('palette-row', i === active && 'on')} style={{ '--i': i }} onMouseMove={() => setCursor(i)} onClick={() => pick(r)}>
                  <span className="palette-ic">
                    <Icon name={r.icon} size={18} />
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
          {search.loading ? <p className="palette-empty">{t('search.searching')}</p> : null}
        </div>
        <footer className="palette-foot">
          <span>
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> {t('search.move')}
          </span>
          <span>
            <Kbd>↵</Kbd> {t('search.open')}
          </span>
          <span>
            <Kbd>⌘</Kbd>
            <Kbd>K</Kbd> {t('search.anywhere')}
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
