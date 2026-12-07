/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState } from 'react'
import { KPIS } from '../data/config'

/* Kept apart from the main store so only live widgets re-render on every tick. */
const LiveContext = createContext(null)
export const useLive = () => useContext(LiveContext)

export const TICK_MS = 3200

export function LiveProvider({ children }) {
  // Real figures arrive over the socket with the reports phase; until then everything starts at zero and stays put.
  const [live] = useState(() => ({
    kpi: Object.fromEntries(KPIS.map((k) => [k.id, k.value])),
    visitors: 0,
    trail: Array.from({ length: 16 }, () => 0),
  }))
  return <LiveContext.Provider value={live}>{children}</LiveContext.Provider>
}
