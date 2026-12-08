// The Analytics sections other files plug in (see sections.ts): every module in ./sections/, read at build time.
import { type AnalyticsSection, pluginSections } from './sections'

export const PLUGGED = pluginSections(import.meta.glob<{ default?: AnalyticsSection }>('./sections/*.{tsx,jsx,ts,js}', { eager: true }))
