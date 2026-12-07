/*
 * The app shell's service worker (PLAN.md §2G "Offline POS"). Hand-written, no build plugin: it keeps the page
 * (index.html) and its hashed /assets so the app still opens with no connection. Pages are network-first (a new deploy
 * shows at once), falling back to the saved shell; /assets/* never change under one name, so they are cache-first.
 * API calls (another origin) are never touched: the offline till keeps its own data in IndexedDB.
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
