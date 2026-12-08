// public/sw.js's notification click (Phase 14 review #3): the worker is run with a stand-in `self`, and a click must
// only ever open or navigate to this app's own origin, whatever link a push carried.
import { describe, expect, it } from 'vitest'
import source from '../../public/sw.js?raw'

type Listener = (e: unknown) => void

function loadWorker(origin = 'https://app.salon.test') {
  const on: Record<string, Listener> = {}
  const opened: string[] = []
  const self = {
    location: new URL(origin),
    addEventListener: (type: string, fn: Listener) => (on[type] = fn),
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve(), matchAll: () => Promise.resolve([]), openWindow: (u: string) => (opened.push(u), Promise.resolve(null)) },
    registration: { showNotification: () => Promise.resolve() },
  }
  new Function('self', 'caches', 'fetch', source)(self, {}, () => Promise.reject(new Error('no network')))
  const click = async (link: unknown, tenantId: unknown = 't1') => {
    let wait: Promise<unknown> = Promise.resolve()
    on.notificationclick!({ notification: { close() {}, data: { link, tenantId } }, waitUntil: (p: Promise<unknown>) => (wait = p) })
    await wait
    return opened[opened.length - 1]!
  }
  return { click }
}

describe('sw.js notificationclick', () => {
  it('opens an in-app link on the app origin, with the salon', async () => {
    const { click } = loadWorker()
    expect(await click('/messages/abc')).toBe('https://app.salon.test/messages/abc?salon=t1')
  })

  it('never leaves the app: protocol-relative, backslash, control characters and absolute URLs go home', async () => {
    const { click } = loadWorker()
    for (const link of ['//evil.test/x', '/\\evil.test', '/\\/evil.test', '/\t/evil.test', '/\n/evil.test', 'https://evil.test/', 'javascript:alert(1)', null, 42]) {
      const href = await click(link)
      expect([link, new URL(href).origin]).toEqual([link, 'https://app.salon.test'])
      expect([link, new URL(href).pathname]).toEqual([link, '/'])
    }
  })
})
