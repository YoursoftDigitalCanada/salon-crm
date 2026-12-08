import { describe, expect, it } from 'vitest'
import { dropPushWhenSessionEnds, keyBytes, pushSupport, swEnabled } from './sw'

const win = (extra: Record<string, unknown> = {}, standalone = false) =>
  ({ PushManager: function () {}, Notification: function () {}, matchMedia: () => ({ matches: standalone }), ...extra }) as never
const nav = (ua: string, extra: Record<string, unknown> = {}) => ({ userAgent: ua, serviceWorker: {}, maxTouchPoints: 0, ...extra }) as never

describe('swEnabled', () => {
  it('production builds always; dev only with VITE_ENABLE_SW=1', () => {
    expect(swEnabled({ PROD: true })).toBe(true)
    expect(swEnabled({ PROD: false })).toBe(false)
    expect(swEnabled({ PROD: false, VITE_ENABLE_SW: '1' })).toBe(true)
    expect(swEnabled({ PROD: false, VITE_ENABLE_SW: 'true' })).toBe(false)
  })
})

describe('pushSupport', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36'
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1'
  const ipadAsMac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15'
  it('a desktop browser with push: ok (or off when the service worker is off in this build)', () => {
    expect(pushSupport({ navigator: nav(chrome), window: win() }, true)).toBe('ok')
    expect(pushSupport({ navigator: nav(chrome), window: win() }, false)).toBe('off')
  })
  it('iPhone / iPad Safari needs the app on the Home Screen; installed, it works', () => {
    expect(pushSupport({ navigator: nav(iphone), window: win() }, true)).toBe('ios-install')
    expect(pushSupport({ navigator: nav(ipadAsMac, { maxTouchPoints: 5 }), window: win() }, true)).toBe('ios-install')
    expect(pushSupport({ navigator: nav(iphone, { standalone: true }), window: win() }, true)).toBe('ok')
    expect(pushSupport({ navigator: nav(iphone), window: win({}, true) }, true)).toBe('ok')
  })
  it('no PushManager, Notification or service worker: unsupported', () => {
    const bare = { matchMedia: () => ({ matches: false }) } as never
    expect(pushSupport({ navigator: nav(chrome), window: bare }, true)).toBe('unsupported')
    expect(pushSupport({ navigator: { userAgent: chrome } as never, window: win() }, true)).toBe('unsupported')
    expect(pushSupport({}, true)).toBe('unsupported')
  })
})

describe('keyBytes', () => {
  it('decodes base64url without padding', () => {
    expect([...keyBytes('AQID_-8')]).toEqual([1, 2, 3, 255, 239])
    expect(keyBytes('BKp7').length).toBe(3)
  })
})

describe('dropPushWhenSessionEnds (review #7)', () => {
  it('drops the browser subscription when the server ends the session, not on a new session or a deliberate sign-out', () => {
    let listener: ((s: unknown, reason?: 'expired' | 'signed-out') => void) | null = null
    const on = ((fn: typeof listener) => ((listener = fn), () => true)) as never
    let drops = 0
    dropPushWhenSessionEnds(on, async () => void drops++)
    listener!({ accessToken: 'x' })
    listener!(null, 'signed-out')
    expect(drops).toBe(0)
    listener!(null, 'expired')
    expect(drops).toBe(1)
  })
})
