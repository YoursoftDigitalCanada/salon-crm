/*
 * The app shell's service worker (PLAN.md §2G "Offline POS"). Hand-written, no build plugin: it keeps the page
 * (index.html) and its hashed /assets so the app still opens with no connection. Pages are network-first (a new deploy
 * shows at once), falling back to the saved shell; /assets/* never change under one name, so they are cache-first.
 * API calls (another origin) are never touched: the offline till keeps its own data in IndexedDB.
 *
 * Phase 14: web push. A push carries { title, body, link, tenantId, tag } (a generic title and the salon's name only,
 * never a client's details); it is shown as a notification (MDN ServiceWorkerRegistration.showNotification), and a
 * click focuses an open tab of the app on the link, or opens one (MDN notificationclick: clients.matchAll, focus,
 * openWindow). `?salon=` tells the app which salon it was for (a person in two salons gets both).
 */
const CACHE = 'salon-shell-v1'
const SHELL = '/index.html'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.add(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('salon-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

/* The page tells us the assets it loaded before this worker was in charge, so they are kept too. */
self.addEventListener('message', (event) => {
  const urls = event.data && event.data.type === 'keep' && Array.isArray(event.data.urls) ? event.data.urls : []
  const ours = urls.filter((u) => {
    try {
      const url = new URL(u, self.location.origin)
      return url.origin === self.location.origin && url.pathname.startsWith('/assets/')
    } catch {
      return false
    }
  })
  if (ours.length) event.waitUntil(caches.open(CACHE).then((c) => Promise.all(ours.map((u) => c.match(u).then((hit) => hit || c.add(u).catch(() => undefined))))))
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            void caches.open(CACHE).then((c) => c.put(SHELL, copy))
          }
          return res
        })
        .catch(() => caches.match(SHELL).then((hit) => hit || Response.error())),
    )
    return
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone()
              void caches.open(CACHE).then((c) => c.put(req, copy))
            }
            return res
          }),
      ),
    )
  }
})

/* Only paths inside the app are followed: anything else opens the dashboard. */
/* An in-app path: one leading "/", no backslash ("/\evil.test" is read as "//evil.test"), no control characters. */
// eslint-disable-next-line no-control-regex
const appPath = (link) => (typeof link === 'string' && link.startsWith('/') && !link.startsWith('//') && !/[\\\u0000-\u001f\u007f]/.test(link) ? link : '/')

/* Where a click goes: the link on this app's own origin, or the app's home if building it lands anywhere else. */
const clickTarget = (link, tenantId) => {
  let target
  try {
    target = new URL(appPath(link), self.location.origin)
  } catch {
    target = null
  }
  if (!target || target.origin !== self.location.origin) target = new URL('/', self.location.origin)
  if (typeof tenantId === 'string' && tenantId) target.searchParams.set('salon', tenantId)
  return target
}

self.addEventListener('push', (event) => {
  const p = (() => {
    try {
      return (event.data && event.data.json()) || {}
    } catch {
      return {}
    }
  })()
  const title = typeof p.title === 'string' && p.title ? p.title : 'Salon CRM'
  const tag = typeof p.tag === 'string' && p.tag ? p.tag : undefined
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof p.body === 'string' ? p.body : '',
      icon: '/icon-192.png',
      // A newer one of the same kind for the same salon replaces the older one, and still rings (renotify needs a tag).
      tag,
      renotify: Boolean(tag),
      data: { link: appPath(p.link), tenantId: typeof p.tenantId === 'string' ? p.tenantId : '' },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data || {}
  const target = clickTarget(data.link, data.tenantId)
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => new URL(c.url).origin === self.location.origin && 'focus' in c)
      if (!open) return self.clients.openWindow(target.href)
      return open
        .focus()
        .then((c) => (c && 'navigate' in c ? c.navigate(target.href) : null))
        .catch(() => self.clients.openWindow(target.href))
    }),
  )
})
