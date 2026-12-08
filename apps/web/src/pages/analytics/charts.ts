// The Analytics page's calls and WhatsApp sections (Phase 15, Dev B): typed handles on the theme's charts, and the
// range a section reads (the page's when it passes one, else its own 7 / 30 / 90 days ending the salon's today).
import { useState, type ComponentType, type ReactNode } from 'react'
import { localDate } from '@salon/domain'
import { AreaChart as AreaChartJsx, Bars as BarsJsx, Donut as DonutJsx, Sparkline as SparklineJsx } from '../../components/Charts'
import { useAuth } from '../../app/auth'
import { useNow } from '../../lib/hooks'
import { rangeOf, type RangeKey } from './insights'

export interface Series {
  name: string
  values: number[]
  color: string
  fill?: boolean
  dashed?: boolean
}
export const AreaChart = AreaChartJsx as unknown as ComponentType<{
  labels: string[]
  series: Series[]
  height?: number
  format?: (v: number) => string
  tickFormat?: (v: number) => string
  every?: number
  zero?: boolean
}>
export const Bars = BarsJsx as unknown as ComponentType<{ data: Array<{ label: string; v: number; color?: string }>; height?: number; color?: string; format?: (v: number) => string; highlight?: number }>
export const Donut = DonutJsx as unknown as ComponentType<{
  data: Array<{ name: string; v: number }>
  colors: string[]
  size?: number
  stroke?: number
  active?: number | null
  onActive?: (i: number | null) => void
  children?: ReactNode
}>
export const Sparkline = SparklineJsx as unknown as ComponentType<{ values: number[]; color?: string; height?: number }>

export type Range = { from: string; to: string }

/** The page's range when it gives one; otherwise the section's own switch (30 days by default). */
export function useSectionRange(range?: Range): { range: Range; key: RangeKey; setKey: (k: RangeKey) => void; own: boolean } {
  const { session } = useAuth()
  const [key, setKey] = useState<RangeKey>('30d')
  const now = useNow(60_000)
  const tz = session?.tenant?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  return { range: range ?? rangeOf(key, localDate(now, tz)), key, setKey, own: !range }
}

