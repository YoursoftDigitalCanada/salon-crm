import { type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { localToInstant } from '@salon/domain'
import { Icon } from '../../components/typed'
import { type Appointment, blockColor, type ClassSession, canMove, canResize, clockAt, type ColorBy, dateOf, dayStart, hourRange, lanes, minuteOfDay, SNAP, snapMinute, type TimeOff } from './data'

const ROW = 80 // px per hour: a 30-minute appointment has room for its time
const DRAG_FROM = 5 // px the pointer must travel before a press becomes a drag (so a click still opens it)

export interface Column {
  key: string
  date: string
  label: string
  sub?: string
  /** A stylist's column shows only their parts of each appointment, and their time off. */
  staffId?: string
  color?: string | null
  today?: boolean
}

/** A drop: the appointment's new start (and end, when stretched), and whose services go to which stylist. */
export interface MoveRequest {
  appt: Appointment
  startsAt: string
  endsAt?: string
  staffId?: string
  fromStaffId?: string
}

interface Block {
  key: string
  start: number
  end: number
  /** The drawn part's real instants (a stylist's column draws only their services). */
  partStart: number
  partEnd: number
  /** The part ends with the appointment: its bottom edge can be stretched. */
  last: boolean
  appt: Appointment
  title: string
  detail: string
}

interface ClassBlock {
  kind: 'class'
  key: string
  start: number
  end: number
  cls: ClassSession
}

interface Drag {
  block: Block
  col: number
  mode: 'move' | 'resize'
  x0: number
  y0: number
  on: boolean
  target: number
  dy: number
}

const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

/**
 * Day, staff and week views: one column per day or per stylist, appointments placed by their local time in the
 * salon's zone (not the browser's), overlapping ones side by side. Clicking empty space starts a booking there.
 * Drag a block to another time, day or stylist; drag its bottom edge to change its length. From the keyboard:
 * Alt+↑/↓ moves 15 minutes, Alt+←/→ moves a column, Alt+Shift+↑/↓ changes the length.
 */
export function TimeGrid({
  columns,
  appointments,
  timeOff,
  tz,
  now,
  colorBy = 'status',
  onOpen,
  onNew,
  onMove,
  classes = [],
  onOpenClass,
}: {
  columns: Column[]
  appointments: Appointment[]
  timeOff: TimeOff[]
  tz: string
  now: number
  colorBy?: ColorBy
  onOpen: (a: Appointment) => void
  onNew: (date: string, time: string, staffId?: string) => void
  onMove?: (m: MoveRequest) => Promise<unknown>
  classes?: ClassSession[]
  onOpenClass?: (c: ClassSession) => void
}) {
  const { t } = useTranslation()
  const [h0, h1] = hourRange([...appointments, ...classes], tz)
  const hours = Array.from({ length: h1 - h0 + 1 }, (_, i) => h0 + i)
  const top = (min: number) => ((min - h0 * 60) / 60) * ROW
  const colRefs = useRef<(HTMLDivElement | null)[]>([])
  const drag = useRef<Drag | null>(null)
  const justDragged = useRef(false)
  const [ghost, setGhost] = useState<Drag | null>(null)
  const [saving, setSaving] = useState<Drag | null>(null)

  const blocksFor = (c: Column): Block[] => {
    const from = dayStart(c.date, tz)
    const to = from + 86_400_000 * 1.2 // a DST day can be 25 h; clipping below keeps it to the date
    const out: Block[] = []
    for (const a of appointments) {
      if (a.classId) continue // a place in a class: the class is drawn instead
      const mine = c.staffId ? a.items.filter((i) => i.staffId === c.staffId) : []
      const parts = c.staffId
        ? mine.length
          ? [{ id: c.staffId, startsAt: mine[0]!.startsAt, endsAt: mine[mine.length - 1]!.endsAt, serviceName: mine.map((i) => i.serviceName).join(' + ') }]
          : []
        : [{ id: a.id, startsAt: a.startsAt, endsAt: a.endsAt, serviceName: a.items.map((i) => i.serviceName).join(' + ') }]
      for (const p of parts) {
        const s = Date.parse(p.startsAt)
        const e = Date.parse(p.endsAt)
        if (e <= from || s >= to) continue
        const startMin = s < from ? 0 : minuteOfDay(s, tz)
        const endMin = Math.max(startMin + 10, minuteOfDay(e, tz) || 24 * 60)
        out.push({
          key: `${a.id}:${p.id}`,
          start: startMin,
          end: Math.min(endMin, h1 * 60),
          partStart: s,
          partEnd: e,
          last: e === Date.parse(a.endsAt),
          appt: a,
          title: a.client?.name ?? t('calendar.noClient'),
          detail: `${clockAt(p.startsAt, tz)}–${clockAt(p.endsAt, tz)} · ${p.serviceName}`,
        })
      }
    }
    return out.filter((b) => localDay(b.appt, c, tz))
  }

  /** A column's classes (a stylist's column: theirs), on the column's date. */
  const classesFor = (c: Column): ClassBlock[] =>
    classes
      .filter((k) => (!c.staffId || k.staffId === c.staffId) && dateOf(k.startsAt, tz) === c.date)
      .map((k) => {
        const start = minuteOfDay(Date.parse(k.startsAt), tz)
        return { kind: 'class', key: `class:${k.id}`, start, end: Math.min(Math.max(start + 10, minuteOfDay(Date.parse(k.endsAt), tz) || 24 * 60), h1 * 60), cls: k }
      })
  const itemsFor = (c: Column) => [...blocksFor(c).map((b) => ({ ...b, kind: 'appt' as const })), ...classesFor(c)]

  const classButton = ({ key, start, end, cls }: ClassBlock, lane: number, n: number, k: number) => {
    const time = `${clockAt(cls.startsAt, tz)}–${clockAt(cls.endsAt, tz)}`
    const places = t('calendar.classes.places', { booked: cls.booked, capacity: cls.capacity })
    return (
      <button
        key={key}
        type="button"
        className={`cl-wev cal-ev cal-class${end - start <= 20 ? ' short' : ''}${cls.spotsLeft ? '' : ' full'}`}
        style={
          {
            top: top(start),
            height: Math.max(22, ((end - start) / 60) * ROW - 4),
            left: `calc(${(lane / n) * 100}% + 3px)`,
            width: `calc(${100 / n}% - 6px)`,
            '--tc': (colorBy === 'staff' ? cls.staffColor : cls.color) || '#7c5cff',
            '--k': k,
          } as CSSProperties
        }
        onClick={() => onOpenClass?.(cls)}
        aria-label={`${cls.serviceName}, ${time} · ${places}, ${cls.staffName}`}
      >
        <strong>
          <Icon name="users" size={10} stroke={2.4} /> {cls.serviceName}
        </strong>
        <small>
          {time} · {places}
        </small>
      </button>
    )
  }

  const click = (c: Column) => (ev: MouseEvent<HTMLDivElement>) => {
    if (ev.target !== ev.currentTarget) return
    const y = ev.clientY - ev.currentTarget.getBoundingClientRect().top
    const min = Math.max(h0 * 60, Math.min(h1 * 60 - SNAP, Math.floor(((y / ROW) * 60) / SNAP) * SNAP + h0 * 60))
    onNew(c.date, hhmm(min), c.staffId)
  }

  /* ---------- where a drag lands ---------- */

  const len = (b: Block) => b.end - b.start
  /** The minutes [start, end) the dragged block would cover in its target column. */
  const landing = (d: Drag): [number, number] => {
    const b = d.block
    if (d.mode === 'resize') {
      // the last service keeps at least one snap of time
      const lastItem = b.appt.items[b.appt.items.length - 1]
      const floor = lastItem ? Math.max(b.start, minuteOfDay(Date.parse(lastItem.startsAt), tz)) + SNAP : b.start + SNAP
      return [b.start, snapMinute(b.end, d.dy, ROW, floor, h1 * 60)]
    }
    const s = snapMinute(b.start, d.dy, ROW, h0 * 60, h1 * 60 - len(b))
    return [s, s + len(b)]
  }

  /** The request a drop sends, or null when it lands where it was (or on a time the clocks skip). */
  const request = (d: Drag): MoveRequest | null => {
    const b = d.block
    const [s, e] = landing(d)
    const from = columns[d.col]!
    const to = columns[d.target]!
    const a = b.appt
    if (d.mode === 'resize') {
      if (e === b.end) return null
      const end = localToInstant(to.date, e, tz) ?? (e >= 24 * 60 ? dayStart(to.date, tz) + 86_400_000 : null)
      if (end === null) return null
      return { appt: a, startsAt: a.startsAt, endsAt: new Date(end).toISOString() }
    }
    const start = localToInstant(to.date, s, tz)
    if (start === null) return null
    const delta = start - b.partStart
    const reassign = to.staffId && from.staffId && to.staffId !== from.staffId
    if (!delta && !reassign) return null
    return {
      appt: a,
      startsAt: new Date(Date.parse(a.startsAt) + delta).toISOString(),
      ...(reassign ? { staffId: to.staffId, fromStaffId: from.staffId } : {}),
    }
  }

  const drop = (d: Drag) => {
    const m = request(d)
    if (!m || !onMove) return
    setSaving(d)
    void onMove(m).finally(() => setSaving(null))
  }

  /* ---------- pointer (mouse, pen and touch) ---------- */

  const press = (b: Block, col: number, mode: Drag['mode']) => (ev: PointerEvent<HTMLElement>) => {
    if (!onMove || ev.button !== 0 || saving) return
    if (mode === 'move' ? !canMove(b.appt.status) : !canResize(b.appt.status)) return
    if (mode === 'resize') ev.stopPropagation()
    drag.current = { block: b, col, mode, x0: ev.clientX, y0: ev.clientY, on: false, target: col, dy: 0 }
    ev.currentTarget.setPointerCapture?.(ev.pointerId)
  }
  const pointerMove = (ev: PointerEvent<HTMLElement>) => {
    const d = drag.current
    if (!d) return
    const dx = ev.clientX - d.x0
    const dy = ev.clientY - d.y0
    if (!d.on && Math.hypot(dx, dy) < DRAG_FROM) return
    d.on = true
    d.dy = dy
    if (d.mode === 'move') {
      const i = colRefs.current.findIndex((el) => {
        const r = el?.getBoundingClientRect()
        return r && ev.clientX >= r.left && ev.clientX < r.right
      })
      if (i >= 0) d.target = i
    }
    setGhost({ ...d })
  }
  const release = () => {
    const d = drag.current
    drag.current = null
    setGhost(null)
    if (!d?.on) return
    justDragged.current = true // the click that follows a drag must not open the appointment
    setTimeout(() => (justDragged.current = false), 0)
    drop(d)
  }

  /* ---------- keyboard ---------- */

  const key = (b: Block, col: number) => (ev: KeyboardEvent<HTMLButtonElement>) => {
    if (!onMove || !ev.altKey || saving) return
    const step = (ROW * SNAP) / 60
    const resize = ev.shiftKey
    let d: Drag | null = null
    const base = { block: b, col, x0: 0, y0: 0, on: true, target: col, dy: 0 }
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
      const dy = ev.key === 'ArrowUp' ? -step : step
      if (resize ? !canResize(b.appt.status) : !canMove(b.appt.status)) return
      d = { ...base, mode: resize ? 'resize' : 'move', dy }
    } else if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && !resize && canMove(b.appt.status)) {
      const target = col + (ev.key === 'ArrowLeft' ? -1 : 1)
      if (target < 0 || target >= columns.length) return
      d = { ...base, mode: 'move', target }
    }
    if (!d) return
    ev.preventDefault()
    drop(d)
  }

  const shown = ghost ?? saving
  const nowMin = minuteOfDay(now, tz)
  const cols = { '--cols': columns.length } as CSSProperties
  return (
    <div className="cal-grid-wrap">
      <p id="cal-drag-hint" className="sr-only">
        {t('calendar.move.hint')}
      </p>
      <div className="cal-grid" style={{ ...cols, minWidth: Math.max(640, 58 + columns.length * 140) }}>
        <div className="cal-ghead">
          <span />
          {columns.map((c) => (
            <div key={c.key} className={`cal-gh${c.today ? ' today' : ''}`} style={{ '--tc': c.color ?? 'var(--accent)' } as CSSProperties}>
              <strong>{c.label}</strong>
              {c.sub ? <small>{c.sub}</small> : null}
            </div>
          ))}
        </div>
        <div className={`cl-wbody cal-gbody${ghost ? ' dragging' : ''}`} style={{ '--rows': h1 - h0, '--row': `${ROW}px` } as CSSProperties}>
          <div className="cl-gutter" aria-hidden="true">
            {hours.map((h) => (
              <span key={h} style={{ top: (h - h0) * ROW }}>
                {String(h).padStart(2, '0')}:00
              </span>
            ))}
          </div>
          {columns.map((c, ci) => {
            const off = c.staffId ? timeOff.filter((o) => o.staffId === c.staffId) : []
            const from = dayStart(c.date, tz)
            const landingHere = shown && shown.target === ci ? landing(shown) : null
            return (
              <div
                key={c.key}
                ref={(el) => {
                  colRefs.current[ci] = el
                }}
                className={`cl-wcol${c.today ? ' today' : ''}${landingHere ? ' drop' : ''}`}
                onClick={click(c)}
                role="presentation"
                data-testid={`col-${c.key}`}
              >
                {off.map((o) => {
                  const s = Math.max(Date.parse(o.startsAt), from)
                  const e = Math.min(Date.parse(o.endsAt), from + 86_400_000)
                  if (e <= s) return null
                  const sm = Math.max(h0 * 60, s === from ? 0 : minuteOfDay(s, tz))
                  const em = Math.min(h1 * 60, minuteOfDay(e, tz) || 24 * 60)
                  if (em <= sm) return null
                  return (
                    <div key={o.id} className="cal-off" style={{ top: top(sm), height: top(em) - top(sm) }} title={o.reason ?? t('calendar.timeOff')}>
                      <small>{o.reason ?? t('calendar.timeOff')}</small>
                    </div>
                  )
                })}
                {lanes(itemsFor(c)).map(({ e: item, lane, lanes: n }, k) => {
                  if (item.kind === 'class') return classButton(item, lane, n, k)
                  const b = item
                  const movable = Boolean(onMove) && canMove(b.appt.status)
                  const stretchable = Boolean(onMove) && b.last && canResize(b.appt.status)
                  const lifted = shown?.block.key === b.key && shown.col === ci
                  return (
                    <button
                      key={b.key}
                      type="button"
                      className={`cl-wev cal-ev status-${b.appt.status}${b.end - b.start <= 20 ? ' short' : ''}${movable ? ' movable' : ''}${lifted ? ' lifted' : ''}`}
                      style={
                        {
                          top: top(b.start),
                          height: Math.max(22, ((b.end - b.start) / 60) * ROW - 4),
                          left: `calc(${(lane / n) * 100}% + 3px)`,
                          width: `calc(${100 / n}% - 6px)`,
                          '--tc': blockColor(b.appt, colorBy, c.staffId),
                          '--k': k,
                        } as CSSProperties
                      }
                      onClick={() => !justDragged.current && onOpen(b.appt)}
                      onPointerDown={press(b, ci, 'move')}
                      onPointerMove={pointerMove}
                      onPointerUp={release}
                      onPointerCancel={() => {
                        drag.current = null
                        setGhost(null)
                      }}
                      onKeyDown={key(b, ci)}
                      aria-label={`${b.title}, ${b.detail}, ${t(`calendar.status.${b.appt.status}`)}`}
                      aria-describedby={movable || stretchable ? 'cal-drag-hint' : undefined}
                      aria-keyshortcuts={movable ? 'Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Alt+Shift+ArrowUp Alt+Shift+ArrowDown' : undefined}
                    >
                      <strong>
                        {b.appt.recurrenceId ? <Icon name="refresh" size={10} stroke={2.4} /> : null} {b.title}
                      </strong>
                      <small>{b.detail}</small>
                      {stretchable ? <span className="cal-resize" aria-hidden="true" data-testid="resize" onPointerDown={press(b, ci, 'resize')} /> : null}
                    </button>
                  )
                })}
                {landingHere ? (
                  <div className={`cal-ghost${saving ? ' saving' : ''}`} style={{ top: top(landingHere[0]), height: Math.max(22, ((landingHere[1] - landingHere[0]) / 60) * ROW - 4) }} aria-hidden="true">
                    {hhmm(landingHere[0])}–{hhmm(landingHere[1])}
                  </div>
                ) : null}
                {c.today && nowMin > h0 * 60 && nowMin < h1 * 60 ? <i className="cl-now" style={{ top: top(nowMin) }} data-time={clockAt(now, tz)} /> : null}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/** An appointment belongs to the column's date if it starts that day (one that runs past midnight is drawn on its first day). */
const localDay = (a: Appointment, c: Column, tz: string) => dateOf(a.startsAt, tz) === c.date
