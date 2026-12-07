import type { CSSProperties, MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { type Appointment, clockAt, dateOf, dayStart, hourRange, lanes, minuteOfDay, STATUS_COLOR, type TimeOff } from './data'

const ROW = 80 // px per hour: a 30-minute appointment has room for its time
const SNAP = 15 // minutes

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

interface Block {
  key: string
  start: number
  end: number
  appt: Appointment
  title: string
  detail: string
}

/**
 * Day, staff and week views: one column per day or per stylist, appointments placed by their local time in the
 * salon's zone (not the browser's), overlapping ones side by side. Clicking empty space starts a booking there.
 */
export function TimeGrid({
  columns,
  appointments,
  timeOff,
  tz,
  now,
  onOpen,
  onNew,
}: {
  columns: Column[]
  appointments: Appointment[]
  timeOff: TimeOff[]
  tz: string
  now: number
  onOpen: (a: Appointment) => void
  onNew: (date: string, time: string, staffId?: string) => void
}) {
  const { t } = useTranslation()
  const [h0, h1] = hourRange(appointments, tz)
  const hours = Array.from({ length: h1 - h0 + 1 }, (_, i) => h0 + i)
  const top = (min: number) => ((min - h0 * 60) / 60) * ROW

  const blocksFor = (c: Column): Block[] => {
    const from = dayStart(c.date, tz)
    const to = from + 86_400_000 * 1.2 // a DST day can be 25 h; clipping below keeps it to the date
    const out: Block[] = []
    for (const a of appointments) {
      const parts = c.staffId ? a.items.filter((i) => i.staffId === c.staffId) : [{ startsAt: a.startsAt, endsAt: a.endsAt, serviceName: a.items.map((i) => i.serviceName).join(' + '), id: a.id }]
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
          appt: a,
          title: a.client?.name ?? t('calendar.noClient'),
          detail: `${clockAt(p.startsAt, tz)}–${clockAt(p.endsAt, tz)} · ${p.serviceName}`,
        })
      }
    }
    return out.filter((b) => localDay(b.appt, c, tz))
  }

  const click = (c: Column) => (ev: MouseEvent<HTMLDivElement>) => {
    if (ev.target !== ev.currentTarget) return
    const y = ev.clientY - ev.currentTarget.getBoundingClientRect().top
    const min = Math.max(h0 * 60, Math.min(h1 * 60 - SNAP, Math.floor(((y / ROW) * 60) / SNAP) * SNAP + h0 * 60))
    onNew(c.date, `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`, c.staffId)
  }

  const nowMin = minuteOfDay(now, tz)
  const cols = { '--cols': columns.length } as CSSProperties
  return (
    <div className="cal-grid-wrap">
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
        <div className="cl-wbody cal-gbody" style={{ '--rows': h1 - h0, '--row': `${ROW}px` } as CSSProperties}>
          <div className="cl-gutter" aria-hidden="true">
            {hours.map((h) => (
              <span key={h} style={{ top: (h - h0) * ROW }}>
                {String(h).padStart(2, '0')}:00
              </span>
            ))}
          </div>
          {columns.map((c) => {
            const off = c.staffId ? timeOff.filter((o) => o.staffId === c.staffId) : []
            const from = dayStart(c.date, tz)
            return (
              <div key={c.key} className={`cl-wcol${c.today ? ' today' : ''}`} onClick={click(c)} role="presentation" data-testid={`col-${c.key}`}>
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
                {lanes(blocksFor(c)).map(({ e: b, lane, lanes: n }, k) => (
                  <button
                    key={b.key}
                    type="button"
                    className={`cl-wev cal-ev status-${b.appt.status}${b.end - b.start <= 20 ? ' short' : ''}`}
                    style={
                      {
                        top: top(b.start),
                        height: Math.max(22, ((b.end - b.start) / 60) * ROW - 4),
                        left: `calc(${(lane / n) * 100}% + 3px)`,
                        width: `calc(${100 / n}% - 6px)`,
                        '--tc': STATUS_COLOR[b.appt.status],
                        '--k': k,
                      } as CSSProperties
                    }
                    onClick={() => onOpen(b.appt)}
                    aria-label={`${b.title}, ${b.detail}, ${t(`calendar.status.${b.appt.status}`)}`}
                  >
                    <strong>{b.title}</strong>
                    <small>{b.detail}</small>
                  </button>
                ))}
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
