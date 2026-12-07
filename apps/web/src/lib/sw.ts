/**
 * Register the app shell's service worker (public/sw.js), in a production build only: the dev server's modules change
 * on every save and must never be served from a cache. Once it's in charge, it is told which assets this page already
 * loaded, so the shell opens with no connection from the first visit on.
 */
export function registerShellWorker() {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        const urls = performance.getEntriesByType('resource').map((e) => e.name)
        reg.active?.postMessage({ type: 'keep', urls })
      })
      .catch(() => undefined)
  })
}
