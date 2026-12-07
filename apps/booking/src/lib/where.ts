/**
 * Which salon a visitor came for (PLAN.md §7 "tenant by slug/host", §15 domains):
 * - `/b/glow-studio` on any host;
 * - `glow-studio.<booking host>` (a salon's subdomain);
 * - any other host is a salon's own verified domain (the API checks it), except our own hosts.
 */
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function salonFrom(pathname: string, host: string, bookingHost = import.meta.env.VITE_BOOKING_HOST ?? ''): string | null {
  const m = /^\/b\/([^/]+)\/?$/.exec(pathname)
  if (m) {
    const slug = decodeURIComponent(m[1]!).toLowerCase()
    return SLUG.test(slug) ? slug : null
  }
  if (pathname !== '/' && pathname !== '') return null
  const h = host.toLowerCase().replace(/:\d+$/, '')
  if (!h || h === 'localhost' || /^[\d.]+$/.test(h) || h.startsWith('[') || h.endsWith('.localhost')) return null
  const base = bookingHost.toLowerCase().replace(/:\d+$/, '')
  if (base && h === base) return null
  if (base && h.endsWith(`.${base}`)) {
    const sub = h.slice(0, -base.length - 1)
    return SLUG.test(sub) ? sub : null
  }
  return h
}
