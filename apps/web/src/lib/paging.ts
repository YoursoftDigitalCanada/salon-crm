// List endpoints a page at a time (`next` cursor), read to the end for pages that show everything (Phase 14 review).

/** Safety cap on rows read for the page (followed through `next`); a note is shown when it is reached. */
export const LIST_CAP = 5000

export interface Page<T> {
  data: T[]
  next: string | null
}
/**
 * Every row of a list endpoint, following its `next` cursor (Phase 14 review: the pages stopped at 200), up to `cap`;
 * `capped` says there were more.
 */
export async function fetchAll<T, P extends Page<T> = Page<T>>(
  get: (path: string) => Promise<P>,
  path: string,
  cap: number = LIST_CAP,
): Promise<{ data: T[]; capped: boolean; first: P | null }> {
  const out: T[] = []
  let first: P | null = null
  let cursor: string | null = null
  for (;;) {
    if (out.length >= cap) return { data: out.slice(0, cap), capped: true, first }
    const sep = path.includes('?') ? '&' : '?'
    const page: P = await get(cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path)
    first ??= page
    out.push(...page.data)
    if (!page.next) return { data: out.slice(0, cap), capped: out.length > cap, first }
    cursor = page.next
  }
}

