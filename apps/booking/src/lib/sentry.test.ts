import { describe, expect, it } from 'vitest'
import { genericPath, patternOf, scrubEvent, scrubText, setRoutePattern, startSentry } from './sentry'

describe('sentry (browser)', () => {
  it('is off without VITE_SENTRY_DSN: nothing is loaded or sent', () => {
    expect(startSentry({ MODE: 'production' })).toBe(false)
    expect(startSentry({ MODE: 'production', VITE_SENTRY_DSN: '' })).toBe(false)
  })

  it('redacts emails, phone numbers and tokens', () => {
    expect(scrubText('Client asha@x.ca +1 (416) 555-0199')).toBe('Client [email] [number]')
    expect(scrubText('/b/glow?token=abc123&x=1')).toBe('/b/glow?token=[redacted]&x=1')
  })

  it('drops the user, breadcrumbs, extras and the query string', () => {
    const e = scrubEvent({
      type: undefined,
      message: 'Failed for 6475550199',
      user: { email: 'a@b.co' },
      extra: { form: { phone: '1' } },
      breadcrumbs: [{ message: 'click button "Book for Asha"' }],
      request: { url: 'https://app.x/clients/1?search=asha@x.ca#top', headers: { Referer: 'x' } },
      exception: { values: [{ type: 'Error', value: 'bad email a@b.co' }] },
    })
    expect(e).toEqual({
      type: undefined,
      message: 'Failed for [number]',
      request: { url: '/clients/:n' }, // review fix: the path only, ids replaced (no host, no query)
      exception: { values: [{ type: 'Error', value: 'bad email [email]' }] },
    })
  })

  it('review fix: names the page by its router pattern, and strips ids and tokens without one', () => {
    expect(patternOf([{ route: {} }, { route: { path: '/review/:slug/:ref' } }])).toBe('/review/:slug/:ref')
    expect(patternOf([{ route: { path: '/' } }, { route: { path: 'clients/:id' } }])).toBe('/clients/:id')
    expect(genericPath('/unsubscribe/kJ8sd7FhQ2mZp0aXv9Lw')).toBe('/unsubscribe/:token')
    expect(genericPath('/clients/3f1e0c2a-0000-4000-8000-000000000001/visits')).toBe('/clients/:id/visits')
    expect(genericPath('/b/glow-studio')).toBe('/b/glow-studio')
    setRoutePattern(() => '/manage/:ref')
    try {
      const e = scrubEvent({ type: undefined, transaction: '/manage/ABC123XYZ', request: { url: 'https://book.x/manage/ABC123XYZ?t=1' } })
      expect(e.request).toEqual({ url: '/manage/:ref' })
      expect(e.transaction).toBe('/manage/:ref')
    } finally {
      setRoutePattern(() => undefined)
    }
  })
})
