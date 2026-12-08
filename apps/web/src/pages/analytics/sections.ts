// The Analytics page's tabs. Built-in sections come from Analytics.jsx; any other team's section plugs in from its own
// file, without touching this page: put a module in `pages/analytics/sections/` whose default export is an
// AnalyticsSection (e.g. sections/calls.tsx → { id: 'calls', order: 70, labelKey: 'analytics.calls.tab', module: …,
// Component }). It is picked up at build time (import.meta.glob) and shown as a tab, after the built-in ones by `order`,
// when the user has its permission and the salon has its module. Its Component gets the page's range and branch.
// (The glob itself is in plugged.ts, so this file stays free of the sections' imports.)
import type { ComponentType } from 'react'
import type { Range } from './report'

export interface SectionProps {
  /** The range picked on the page (local dates in the salon's zone). */
  range: Range
  /** The branch picked, or null for every branch. */
  branchId: string | null
}

export interface AnalyticsSection {
  /** The tab's id (also its place in the URL: /analytics/<id>). Built-in ids and "commissions" are taken. */
  id: string
  /** Built-in tabs use 10–60; a plugged-in tab picks a number after them (70+). */
  order: number
  /** i18n key of the tab's label. */
  labelKey: string
  /** The module the section needs (its tab is hidden when the module is off). */
  module?: string | null
  /** Or: modules any one of which shows the tab (hidden when all are off). */
  modules?: string[]
  /** The permission the section needs (default reports.all). */
  perm?: string
  Component: ComponentType<SectionProps>
}

/** The sections other files plugged in (those with a usable default export). */
export function pluginSections(mods: Record<string, { default?: AnalyticsSection }>): AnalyticsSection[] {
  return Object.values(mods)
    .map((m) => m.default)
    .filter((s): s is AnalyticsSection => !!s && typeof s.id === 'string' && (typeof s.Component === 'function' || (typeof s.Component === 'object' && s.Component !== null)) && typeof s.labelKey === 'string')
}

/** Ids a plugged-in section can't take: the page's own routes (/analytics/commissions is the commission report). */
export const RESERVED_IDS = ['commissions']

/** Whether a section's modules are on: its `module`, and at least one of its `modules` when it lists any. */
export const modulesOn = (s: Pick<AnalyticsSection, 'module' | 'modules'>, hasModule: (m: string) => boolean): boolean =>
  (!s.module || hasModule(s.module)) && (!s.modules?.length || s.modules.some((m) => hasModule(m)))

/**
 * Built-in and plugged-in sections the user may see, in order. A plugged-in section whose id is a built-in one or
 * reserved (e.g. "commissions") is skipped with a console warning, as is a second plugged-in one with the same id.
 */
export function visibleSections(
  builtIn: AnalyticsSection[],
  plugged: AnalyticsSection[],
  can: (perm: string) => boolean,
  hasModule: (m: string) => boolean,
  warn: (message: string) => void = (m) => console.warn(m),
): AnalyticsSection[] {
  const taken = new Set([...builtIn.map((s) => s.id), ...RESERVED_IDS])
  const extra: AnalyticsSection[] = []
  for (const s of plugged) {
    if (taken.has(s.id)) {
      warn(`Analytics: the section id "${s.id}" is taken (built-in or reserved); this plugged-in section is skipped.`)
      continue
    }
    taken.add(s.id)
    extra.push(s)
  }
  return [...builtIn, ...extra].filter((s) => can(s.perm ?? 'reports.all') && modulesOn(s, hasModule)).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}
