// Phase 14 review: the Lead Ads card reads every Page (100 at a time, Meta's paging) and shows only the latest
// action's error.
import { describe, expect, it } from 'vitest'
import { type FbApi, latestError, listFacebookPages } from './metaLeads'

describe('listFacebookPages', () => {
  it('asks for 100 at a time and follows paging to the end', async () => {
    const all = Array.from({ length: 230 }, (_, i) => ({ id: String(i), name: `P${i}` }))
    const calls: Array<Record<string, string>> = []
    const fb: FbApi = (_path, params, cb) => {
      calls.push(params)
      const at = Number(params.after ?? 0)
      const data = all.slice(at, at + Number(params.limit))
      const more = at + data.length < all.length
      cb({ data, paging: { cursors: { after: String(at + data.length) }, ...(more ? { next: 'https://graph.facebook.com/next' } : {}) } })
    }
    expect(await listFacebookPages(fb, 'tok')).toEqual(all)
    expect(calls.map((c) => [c.limit, c.after])).toEqual([['100', undefined], ['100', '100'], ['100', '200']])
  })
  it('an error from Facebook rejects', async () => {
    await expect(listFacebookPages((_p, _q, cb) => cb({ error: { message: 'nope' } }), 't')).rejects.toThrow('nope')
  })
})

describe('latestError', () => {
  it('a later success clears an earlier failure; the latest failure shows', () => {
    const failed = { error: new Error('old'), submittedAt: 1 }
    const ok = { error: null, submittedAt: 2 }
    expect(latestError(failed, ok)).toBeNull()
    expect(latestError({ error: null, submittedAt: 0 }, failed)).toBe(failed.error)
    expect(latestError({ error: new Error('new'), submittedAt: 3 }, ok, failed)).toEqual(new Error('new'))
    expect(latestError({ error: null, submittedAt: 0 })).toBeNull()
  })
})
