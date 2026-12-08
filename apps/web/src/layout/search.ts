import type { SearchGroup, SearchHit, SearchResult } from '@salon/shared'

/** One GET /search hit as a palette row: which page it opens (the API's link, "/view/param") and its icon. */
export interface PaletteHit {
  key: string
  group: SearchGroup
  icon: string
  title: string
  meta: string
  view: string
  param: string
}

const ICON: Record<SearchGroup, string> = { clients: 'user', appointments: 'calendar', leads: 'board', tasks: 'note', products: 'tag' }
const ORDER: SearchGroup[] = ['clients', 'appointments', 'leads', 'tasks', 'products']

/** "/deals/abc" → ["deals", "abc"]; anything that isn't an app path is dropped. */
export function splitLink(link: string): { view: string; param: string } | null {
  const m = /^\/([a-z-]+)(?:\/(.+))?$/.exec(link)
  return m ? { view: m[1]!, param: m[2] ?? '' } : null
}

export function searchHits(r: SearchResult | null | undefined): PaletteHit[] {
  if (!r) return []
  return ORDER.flatMap((group) =>
    ((r[group] ?? []) as SearchHit[]).flatMap((h) => {
      const to = splitLink(h.link)
      return to ? [{ key: `${group}-${h.id}`, group, icon: ICON[group], title: h.title, meta: h.subtitle ?? '', ...to }] : []
    }),
  )
}
