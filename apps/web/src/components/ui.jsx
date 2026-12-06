import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Icon from './Icon'
import { useApp } from '../app/store'
import { clamp, cx, initials } from '../lib/format'
import { uiZoom } from '../lib/hooks'

/* ============================================================
   CountUp — writes straight into the DOM on every frame so a
   counting number never re-renders its parent. Re-targets
   smoothly when `value` changes.
   ============================================================ */
const intFmt = (n) => Math.round(n).toLocaleString('en-US')

export function CountUp({ value, format = intFmt, duration = 1400, delay = 0, className }) {
  const ref = useRef(null)
  const shown = useRef(null)
  const fmt = useRef(format)
  useLayoutEffect(() => {
    fmt.current = format
  })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const from = shown.current ?? 0
    const to = value
    const reduced = document.documentElement.dataset.motion === 'reduced'
    if (reduced || from === to) {
      shown.current = to
      el.textContent = fmt.current(to)
      return undefined
    }
    let raf = 0
    let start = 0
    const ease = (t) => 1 - Math.pow(1 - t, 4)
    const tick = (now) => {
      if (!start) start = now
      const t = Math.min(1, (now - start - delay) / duration)
      if (t < 0) {
        raf = requestAnimationFrame(tick)
        return
      }
      const v = from + (to - from) * ease(t)
      shown.current = v
      el.textContent = fmt.current(v)
      if (t < 1) raf = requestAnimationFrame(tick)
    }
    el.textContent = fmt.current(from)
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [value, duration, delay])
  return <span ref={ref} className={cx('count', className)} />
}

/* ---------------- Delta chip (+12.4%) ---------------- */
export function Delta({ value, suffix = '%', className }) {
  const up = value >= 0
  return (
    <span className={cx('delta', up ? 'up' : 'down', className)}>
      <Icon name={up ? 'arrowUpRight' : 'arrowDownRight'} size={12} stroke={2.4} />
      {Math.abs(value)}
      {suffix}
    </span>
  )
}

/* ---------------- Chips ---------------- */
export function Chip({ tone = 'muted', dot = false, className, children, ...rest }) {
  return (
    <span className={cx('chip', tone, className)} {...rest}>
      {dot ? <i className="chip-dot" /> : null}
      {children}
    </span>
  )
}

const PRIORITY_TONE = { high: 'red', medium: 'amber', low: 'blue' }
export function Priority({ value }) {
  const v = String(value).toLowerCase()
  return (
    <Chip tone={PRIORITY_TONE[v] ?? 'muted'} className="priority">
      {v[0].toUpperCase() + v.slice(1)}
    </Chip>
  )
}

export function Kbd({ children }) {
  return <kbd className="kbd">{children}</kbd>
}

/* ---------------- Avatars ---------------- */
export function Avatar({ person, name, hue, size = 36, online, ring = false, className, style }) {
  const n = person?.name ?? name ?? '?'
  const h = person?.hue ?? hue ?? 240
  const on = online ?? person?.online
  return (
    <span
      className={cx('avatar', ring && 'ring', className)}
      style={{ width: size, height: size, '--h': h, fontSize: Math.max(10, size * 0.36), ...style }}
      title={n}
    >
      {initials(n)}
      {on != null ? <i className={cx('presence', on && 'on')} /> : null}
    </span>
  )
}

export function AvatarStack({ ids, max = 4, size = 30, onAdd, addLabel = 'Add member' }) {
  const { ownerOf } = useApp()
  const shown = ids.slice(0, max)
  const extra = ids.length - shown.length
  return (
    <span className="stack" style={{ '--s': `${size}px` }}>
      {shown.map((id, i) => {
        const p = ownerOf(id)
        return <Avatar key={id} name={p.name} hue={p.hue} size={size} ring className="stack-item" style={{ '--i': i }} />
      })}
      {extra > 0 ? (
        <span className="avatar ring more" style={{ width: size, height: size }}>
          +{extra}
        </span>
      ) : null}
      {onAdd ? (
        <button type="button" className="stack-add" style={{ width: size, height: size }} onClick={onAdd} aria-label={addLabel} data-tip={addLabel}>
          <Icon name="plus" size={size * 0.5} stroke={2.4} />
        </button>
      ) : null}
    </span>
  )
}

/** Company letter-mark. */
export function Logo({ item, size = 38, className }) {
  return (
    <span className={cx('logo', className)} style={{ width: size, height: size, '--lc': item?.color ?? 'var(--accent)', fontSize: size * 0.42 }} aria-hidden="true">
      {(item?.glyph ?? item?.name ?? '?')[0]}
    </span>
  )
}

/* ---------------- Inputs ---------------- */
export function Checkbox({ checked, mixed = false, onChange, label }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={mixed ? 'mixed' : checked}
      aria-label={label}
      className={cx('check', checked && 'on', mixed && 'mixed')}
      onClick={(e) => {
        e.stopPropagation()
        onChange(!checked)
      }}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {mixed ? <path d="M4 8h8" /> : <path d="m3.6 8.3 2.8 2.8 6-6.2" />}
      </svg>
    </button>
  )
}

export function Toggle({ on, onChange, label, size = 'md' }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={cx('toggle', size, on && 'on')}
      onClick={(e) => {
        e.stopPropagation()
        onChange(!on)
      }}
    >
      <i />
    </button>
  )
}

export function Field({ label, hint, children, className }) {
  return (
    <label className={cx('field', className)}>
      <span className="field-label">{label}</span>
      {children}
      {hint ? <small className="field-hint">{hint}</small> : null}
    </label>
  )
}

export function SearchInput({ value, onChange, placeholder = 'Search…', className, autoFocus }) {
  return (
    <label className={cx('search-input', className)}>
      <Icon name="search" size={17} />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoFocus={autoFocus} />
      {value ? (
        <button type="button" onClick={() => onChange('')} aria-label="Clear search">
          <Icon name="close" size={14} stroke={2.2} />
        </button>
      ) : null}
    </label>
  )
}

/* ============================================================
   Segmented control with a sliding thumb. The thumb is placed
   by writing styles directly, so moving it never re-renders.
   items: [{ value, label, icon, count }] or strings
   ============================================================ */
export function Segmented({ items, value, onChange, size = 'md', className, iconOnly = false, label }) {
  const wrap = useRef(null)
  const thumb = useRef(null)
  useLayoutEffect(() => {
    const place = () => {
      const btn = wrap.current?.querySelector(`[data-key="${CSS.escape(String(value))}"]`)
      if (!btn || !thumb.current) return
      thumb.current.style.width = `${btn.offsetWidth}px`
      thumb.current.style.transform = `translateX(${btn.offsetLeft}px)`
      thumb.current.style.opacity = '1'
    }
    place()
    const ro = new ResizeObserver(place)
    ro.observe(wrap.current)
    return () => ro.disconnect()
  }, [value, items])
  return (
    <div className={cx('seg', size, iconOnly && 'icons', className)} ref={wrap} role="tablist" aria-label={label}>
      <span className="seg-thumb" ref={thumb} />
      {items.map((it) => {
        const item = typeof it === 'string' ? { value: it, label: it } : it
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={value === item.value}
            aria-label={iconOnly ? item.label : undefined}
            data-key={item.value}
            data-tip={iconOnly ? item.label : undefined}
            className={value === item.value ? 'on' : ''}
            onClick={() => onChange(item.value)}
          >
            {item.icon ? <Icon name={item.icon} size={size === 'sm' ? 15 : 17} /> : null}
            {iconOnly ? null : <span>{item.label}</span>}
            {item.count != null ? <em>{item.count}</em> : null}
          </button>
        )
      })}
    </div>
  )
}

/* ============================================================
   Popover — rendered in a portal and positioned against its
   anchor, so it is never clipped by a scrolling card.
   ============================================================ */
export function Popover({ open, onClose, anchor, align = 'end', className, children, width }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    if (!open) return undefined
    const place = () => {
      const a = anchor.current?.getBoundingClientRect()
      const el = ref.current
      if (!a || !el) return
      /* measure in screen pixels, then write back in the popover's own (zoomed) pixels */
      const z = uiZoom()
      /* layout size (ignores the opening scale animation), converted to screen pixels */
      const w = el.offsetWidth * z
      const h = el.offsetHeight * z
      let left = align === 'end' ? a.right - w : align === 'center' ? a.left + a.width / 2 - w / 2 : a.left
      left = clamp(left, 10, window.innerWidth - w - 10)
      let top = a.bottom + 8
      const up = top + h > window.innerHeight - 10 && a.top - h - 8 > 10
      if (up) top = a.top - h - 8
      el.style.left = `${left / z}px`
      el.style.top = `${top / z}px`
      el.dataset.up = up ? '1' : '0'
      el.style.transformOrigin = `${align === 'end' ? 'right' : align === 'center' ? 'center' : 'left'} ${up ? 'bottom' : 'top'}`
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, anchor, align])

  useEffect(() => {
    if (!open) return undefined
    const down = (e) => {
      if (ref.current?.contains(e.target) || anchor.current?.contains(e.target)) return
      onClose()
    }
    const key = (e) => e.key === 'Escape' && onClose()
    document.addEventListener('pointerdown', down)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', down)
      document.removeEventListener('keydown', key)
    }
  }, [open, onClose, anchor])

  if (!open) return null
  return createPortal(
    <div ref={ref} className={cx('pop', className)} style={{ width }} role="menu">
      {children}
    </div>,
    document.body,
  )
}

export function MenuItem({ icon, children, onClick, tone, kbd, active }) {
  return (
    <button type="button" role="menuitem" className={cx('menu-item', tone, active && 'active')} onClick={onClick}>
      {icon ? <Icon name={icon} size={17} /> : null}
      <span>{children}</span>
      {kbd ? <Kbd>{kbd}</Kbd> : null}
      {active ? <Icon name="check" size={16} stroke={2.2} className="menu-check" /> : null}
    </button>
  )
}

/** "⋯" button with a menu. items: [{ label, icon, run, tone } | 'divider'] */
export function Menu({ items, icon = 'dotsH', label = 'More actions', align = 'end', className, size = 20 }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={cx('dots-btn', open && 'on', className)}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
      >
        <Icon name={icon} size={size} stroke={2.6} />
      </button>
      <Popover open={open} onClose={close} anchor={anchor} align={align}>
        {items.map((it, i) =>
          it === 'divider' ? (
            <hr key={`d${i}`} />
          ) : (
            <MenuItem
              key={it.label}
              icon={it.icon}
              tone={it.tone}
              onClick={(e) => {
                e.stopPropagation()
                close()
                it.run()
              }}
            >
              {it.label}
            </MenuItem>
          ),
        )}
      </Popover>
    </>
  )
}

/** Compact select built on Popover. options: [{ value, label, icon }] */
export function Select({ value, options, onChange, icon, label, className, align = 'start', block = false }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  const current = options.find((o) => o.value === value) ?? options[0]
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={cx('select', open && 'on', block && 'block', className)}
        onClick={() => setOpen((o) => !o)}
        aria-label={label}
        aria-haspopup="listbox"
      >
        {icon || current?.icon ? <Icon name={current?.icon ?? icon} size={16} /> : null}
        <span>{current?.label}</span>
        <Icon name="chevDown" size={15} stroke={2.2} className="select-chev" />
      </button>
      <Popover open={open} onClose={close} anchor={anchor} align={align} className="select-pop">
        {options.map((o) => (
          <MenuItem
            key={o.value}
            icon={o.icon}
            active={o.value === value}
            onClick={() => {
              onChange(o.value)
              close()
            }}
          >
            {o.label}
          </MenuItem>
        ))}
      </Popover>
    </>
  )
}

/* ============================================================
   Modal + Drawer. `open` false plays the exit animation; the
   store unmounts the content a moment later.
   ============================================================ */
function useEscape(open, onClose) {
  useEffect(() => {
    if (!open) return undefined
    const key = (e) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', key)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', key)
      document.body.style.overflow = prev
    }
  }, [open, onClose])
}

export function Modal({ open, onClose, title, sub, icon, width = 480, children, footer, className }) {
  useEscape(open, onClose)
  return createPortal(
    <div className={cx('veil', !open && 'out')} onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={cx('modal', className)} style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-head">
          {icon ? (
            <span className="modal-ic">
              <Icon name={icon} size={20} />
            </span>
          ) : null}
          <div>
            <h3>{title}</h3>
            {sub ? <p>{sub}</p> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="close" size={18} />
          </button>
        </header>
        {children ? <div className="modal-body">{children}</div> : <div className="modal-gap" />}
        {footer ? <footer className="modal-foot">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  )
}

export function Drawer({ open, onClose, title, children, footer, width = 460, head }) {
  useEscape(open, onClose)
  return createPortal(
    <div className={cx('veil drawer-veil', !open && 'out')} onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <header className="drawer-head">
          {head ?? <h3>{title}</h3>}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="close" size={18} />
          </button>
        </header>
        <div className="drawer-body">{children}</div>
        {footer ? <footer className="drawer-foot">{footer}</footer> : null}
      </aside>
    </div>,
    document.body,
  )
}

/* ---------------- Progress ring ---------------- */
export function Ring({ value, size = 96, stroke = 9, color = 'var(--accent)', track = 'var(--soft-2)', children, className, delay = 0 }) {
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const v = clamp(value, 0, 1)
  return (
    <div className={cx('ring', className)} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={track} strokeWidth={stroke} />
        <circle
          className="ring-arc"
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - v)}
          style={{ '--c': c, '--rd': `${delay}ms` }}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <div className="ring-body">{children}</div>
    </div>
  )
}

/* ---------------- Linear progress ---------------- */
export function Progress({ value, color, className, thin = false }) {
  return (
    <span className={cx('progress', thin && 'thin', className)}>
      <i style={{ transform: `scaleX(${clamp(value, 0, 100) / 100})`, background: color }} />
    </span>
  )
}

/* ---------------- Card ---------------- */
export function Card({ as: Tag = 'section', d = 0, k = 0, className, style, children, ...rest }) {
  return (
    <Tag className={cx('card', className)} style={{ '--d': `calc(${d}ms * var(--stagger, 1))`, '--k': k, ...style }} {...rest}>
      {children}
    </Tag>
  )
}

export function CardHead({ title, sub, children, i = 0 }) {
  return (
    <header className="card-head rv" style={{ '--i': i }}>
      <div>
        <h3>{title}</h3>
        {sub ? <p>{sub}</p> : null}
      </div>
      {children ? <div className="card-actions">{children}</div> : null}
    </header>
  )
}

/* ---------------- Page header with a word-by-word title ---------------- */
export function PageHead({ title, sub, eyebrow, children }) {
  const words = title.split(' ')
  return (
    <header className="page-head">
      <div>
        {eyebrow ? (
          <span className="page-eyebrow rv" style={{ '--i': 0 }}>
            {eyebrow}
          </span>
        ) : null}
        <h1 aria-label={title}>
          {words.map((w, i) => (
            <span key={`${w}-${i}`} className="word" style={{ '--i': i }} aria-hidden="true">
              {w}
              {i < words.length - 1 ? ' ' : ''}
            </span>
          ))}
        </h1>
        {sub ? (
          <p className="rv" style={{ '--i': words.length }}>
            {sub}
          </p>
        ) : null}
      </div>
      {children ? (
        <div className="page-actions rv" style={{ '--i': words.length + 1 }}>
          {children}
        </div>
      ) : null}
    </header>
  )
}

export function Empty({ icon = 'search', title, body, action }) {
  return (
    <div className="empty">
      <span className="empty-ic">
        <Icon name={icon} size={22} />
      </span>
      <strong>{title}</strong>
      {body ? <p>{body}</p> : null}
      {action}
    </div>
  )
}

/* ---------------- Toasts ---------------- */
export function Toasts() {
  const { toasts, dismissToast } = useApp()
  return createPortal(
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={cx('toast', t.tone, t.leaving && 'leaving')}>
          <span className="toast-ic">
            <Icon name={t.icon ?? 'check'} size={16} stroke={2.2} />
          </span>
          <div className="toast-txt">
            <strong>{t.title}</strong>
            {t.body ? <p>{t.body}</p> : null}
          </div>
          {t.action ? (
            <button
              type="button"
              className="toast-action"
              onClick={() => {
                t.action.run()
                dismissToast(t.id)
              }}
            >
              {t.action.label}
            </button>
          ) : null}
          <button type="button" className="toast-x" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  )
}
