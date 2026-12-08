import { api, onSession } from './api'

/**
 * Whether to run the service worker (public/sw.js): always in a production build; in `vite dev` only with
 * VITE_ENABLE_SW=1, to try web push locally (the dev server's modules change on every save and the shell cache would
 * then serve stale ones: clear it in DevTools → Application when done).
 */
export function swEnabled(env: { PROD: boolean; VITE_ENABLE_SW?: string } = import.meta.env): boolean {
  return env.PROD || env.VITE_ENABLE_SW === '1'
}

/**
 * Register the app shell's service worker (public/sw.js). Once it's in charge, it is told which assets this page
 * already loaded, so the shell opens with no connection from the first visit on. It also shows web push notifications.
 */
export function registerShellWorker() {
  if (!swEnabled() || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  dropPushWhenSessionEnds()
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

/* ---------------- web push on this device (Settings → Notifications) ---------------- */

/**
 * What this browser can do: `ok`; `ios-install` (iPhone / iPad Safari: web push only for a web app added to the Home
 * Screen, iOS 16.4+, WebKit "Web Push for Web Apps on iOS and iPadOS", 2023); `unsupported` (no service worker,
 * PushManager or Notification); `off` (the service worker isn't running in this build).
 */
export type PushSupport = 'ok' | 'ios-install' | 'unsupported' | 'off'

export function pushSupport(
  g: { navigator?: Navigator; window?: Window & { PushManager?: unknown; Notification?: unknown } } = { navigator: globalThis.navigator, window: globalThis.window as never },
  enabled = swEnabled(),
): PushSupport {
  const nav = g.navigator
  const win = g.window
  if (!nav || !win) return 'unsupported'
  const ua = nav.userAgent ?? ''
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1)
  const standalone = (nav as Navigator & { standalone?: boolean }).standalone === true || Boolean(win.matchMedia?.('(display-mode: standalone)').matches)
  if (ios && !standalone) return 'ios-install'
  if (!('serviceWorker' in nav) || !('PushManager' in win) || !('Notification' in win)) return 'unsupported'
  return enabled ? 'ok' : 'off'
}

/** A VAPID public key (base64url, RFC 8292 §3.2) as PushManager.subscribe() takes it. */
export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4)
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (pushSupport() !== 'ok') return null
  return (await navigator.serviceWorker.getRegistration()) ?? null
}

/** This device's subscription, if it has one. */
export async function currentPush(): Promise<PushSubscription | null> {
  const reg = await registration()
  return reg ? reg.pushManager.getSubscription() : null
}

export class PushDenied extends Error {}

/**
 * Turn push on here: ask permission (it must come from a click: MDN Notification.requestPermission, WebKit), subscribe
 * with the server's key (userVisibleOnly: Chrome refuses without it, MDN PushManager.subscribe) and tell the API.
 */
export async function enablePush(): Promise<void> {
  if ((await Notification.requestPermission()) !== 'granted') throw new PushDenied('denied')
  const found = await registration()
  const reg: ServiceWorkerRegistration = found ?? (await navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready))
  const { publicKey } = await api<{ publicKey: string }>('/push/key')
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }))
  await api('/push/subscribe', { body: sub.toJSON() })
}

/** Turn push off here: the API forgets this device and the browser drops the subscription. */
export async function disablePush(): Promise<void> {
  const sub = await currentPush()
  if (!sub) return
  await api('/push/subscribe', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => undefined)
  await sub.unsubscribe().catch(() => false)
}

/** Signing out: this device stops getting the person's pushes (sent while the session still works). Never throws. */
export async function forgetPushOnSignOut(): Promise<void> {
  try {
    await disablePush()
  } catch {
    /* no push here, or the API is unreachable: signing out goes on */
  }
}

/**
 * A session ended by the server (`session.ended` on the socket: sign out everywhere, a password reset, the device
 * revoked; or a 401 the refresh can't fix) arrives as adoptSession(null, 'expired'). The API has already deleted that
 * session's push rows; the browser's own subscription is dropped too, so a stale one isn't re-sent at the next sign-in
 * by someone else. Signing out on purpose goes through forgetPushOnSignOut instead.
 */
export function dropPushWhenSessionEnds(
  on: typeof onSession = onSession,
  drop: () => Promise<unknown> = async () => {
    const sub = await currentPush()
    await sub?.unsubscribe()
  },
): () => void {
  const off = on((s, reason) => {
    if (s === null && reason === 'expired') void drop().catch(() => undefined)
  })
  return () => void off()
}
