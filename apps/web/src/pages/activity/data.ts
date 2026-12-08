/** The Activity page's page size and its GET /activity query (Phase 14): only what is set. */
export const ACTIVITY_STEP = 30

export function activityQuery(f: { type?: string; q?: string }, cursor?: string): string {
  const p = new URLSearchParams({ limit: String(ACTIVITY_STEP) })
  if (f.type && f.type !== 'all') p.set('type', f.type)
  if (f.q?.trim()) p.set('q', f.q.trim())
  if (cursor) p.set('cursor', cursor)
  return `/activity?${p.toString()}`
}
