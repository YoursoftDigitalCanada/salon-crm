/**
 * Helpers for the Lead Ads card (Phase 14 review), kept out of the component file so they can be tested:
 * the person's Pages read through the JavaScript SDK 100 at a time following Meta's cursor paging, and which error the
 * card shows (only the latest action's, so a later success clears an earlier failure).
 */

export interface FbPage {
  id: string
  name: string
}
export interface FbPagesAnswer {
  data?: FbPage[]
  paging?: { cursors?: { after?: string }; next?: string }
  error?: { message?: string }
}
export type FbApi = (path: string, params: Record<string, string>, cb: (r: FbPagesAnswer) => void) => void

/** At most this many /me/accounts pages (100 Pages each), as the API's metaPages. */
export const PAGES_MAX_PAGES = 20

/** GET /me/accounts with limit=100, following paging.next (by its `after` cursor) to the end. */
export async function listFacebookPages(fbApi: FbApi, accessToken: string): Promise<FbPage[]> {
  const out: FbPage[] = []
  let after: string | undefined
  for (let n = 0; n < PAGES_MAX_PAGES; n++) {
    const r = await new Promise<FbPagesAnswer>((resolve, reject) =>
      fbApi('/me/accounts', { fields: 'id,name', limit: '100', access_token: accessToken, ...(after ? { after } : {}) }, (x) => (x.error ? reject(new Error(x.error.message ?? 'Facebook')) : resolve(x))),
    )
    const data = r.data ?? []
    out.push(...data)
    after = r.paging?.next && data.length ? r.paging.cursors?.after : undefined
    if (!after) break
  }
  return out
}

interface MutationLike {
  error: unknown
  submittedAt: number
}
/** The error of the most recently started action, if it failed; an older failure is not shown after a later action. */
export function latestError(...ms: MutationLike[]): unknown {
  const last = ms.filter((m) => m.submittedAt > 0).sort((a, b) => b.submittedAt - a.submittedAt)[0]
  return last?.error ?? null
}
