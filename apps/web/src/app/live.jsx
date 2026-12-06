/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState } from 'react'
import { KPIS, LIVE_EVENTS } from '../data/seed'
import { useInterval } from '../lib/hooks'
import { clamp } from '../lib/format'
import { useApp } from './store'

/* Kept apart from the main store so only live widgets re-render on every tick. */
const LiveContext = createContext(null)
export const useLive = () => useContext(LiveContext)

export const TICK_MS = 3200
const FEED_MS = 21000

export function LiveProvider({ children }) {
  const { prefs, booting, log, notify } = useApp()
  const [live, setLive] = useState(() => ({
    kpi: Object.fromEntries(KPIS.map((k) => [k.id, k.value])),
    visitors: 248,
    trail: [31, 34, 29, 38, 42, 39, 45, 41, 48, 44, 51, 47, 53, 50, 56, 52],
  }))

  const on = prefs.live && !booting

  /* random numbers are drawn here, outside the updater, so the updater stays pure */
  useInterval(
    () => {
      const rev = Math.random() < 0.55 ? Math.round(120 + Math.random() * 1400) : 0
      const lead = Math.random() < 0.45 ? 1 : 0
      const step = Math.round((Math.random() - 0.46) * 12)
      const point = 30 + Math.random() * 30
      setLive((s) => ({
        kpi: { ...s.kpi, revenue: s.kpi.revenue + rev, leads: s.kpi.leads + lead },
        visitors: clamp(s.visitors + step, 180, 320),
        trail: [...s.trail.slice(1), Math.round(point)],
      }))
    },
    on ? TICK_MS : null,
  )

  /* now and then something "happens" in the CRM */
  useInterval(
    () => {
      const e = LIVE_EVENTS[Math.floor(Math.random() * LIVE_EVENTS.length)]
      log({ ...e, who: null, fresh: true })
      if (e.type === 'email' || e.type === 'contact') notify({ kind: 'mention', title: e.title, sub: e.body })
    },
    on ? FEED_MS : null,
  )

  return <LiveContext.Provider value={live}>{children}</LiveContext.Provider>
}
