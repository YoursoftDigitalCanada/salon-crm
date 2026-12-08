// Phase 17 (Dev B): browser error reports to Sentry, only when VITE_SENTRY_DSN is set at build time (unset: nothing is
// loaded or sent). No PII: no user, no query strings, no breadcrumbs (they hold clicked text and URLs), and emails,
// phone numbers and tokens are cut from messages, as the servers do (packages/server-kit/src/observability.ts).
import type { ErrorEvent } from '@sentry/react'

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const DIGITS = /\+?\d(?:[\s().-]{0,2}\d){6,}/g
const TOKEN = /(bearer\s+)[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|((?:token|key|secret|code|password|sig)=)[^&\s]+/gi

export function scrubText(s: string): string {
  return s
    .replace(TOKEN, (_m, bearer?: string, q?: string) => `${bearer ?? q ?? ''}[redacted]`)
    .replace(EMAIL, '[email]')
    .replace(DIGITS, '[number]')
}

/**
 * The page as a router pattern (review fix D45): /clients/:id, /manage/:ref, /unsubscribe/:token, never the ids or
 * tokens in the address. The app registers its router (setRoutePattern); without one, segments that look like ids,
 * numbers or tokens are replaced (genericPath).
 */
let routePattern: (() => string | undefined) | undefined
export function setRoutePattern(fn: () => string | undefined): void {
  routePattern = fn
}
/** The matched routes' paths joined: react-router's state.matches → "/review/:slug/:ref". */
export function patternOf(matches: readonly { route: { path?: string } }[]): string | undefined {
  const parts = matches.map((m) => m.route.path).filter((p): p is string => Boolean(p))
  if (!parts.length) return undefined
  return ('/' + parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')).replace(/\/+/g, '/')
}
export function genericPath(path: string): string {
  return path
    .split('/')
    .map((seg) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ? ':id' : /^\d+$/.test(seg) ? ':n' : seg.length >= 16 || /[A-Z].*\d|\d.*[A-Z]/.test(seg) ? ':token' : seg))
    .join('/')
}

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  delete event.user
  delete event.extra
  delete event.breadcrumbs
  if (event.request) {
    let pattern: string | undefined
    try {
      pattern = routePattern?.()
    } catch {
      pattern = undefined
    }
    const raw = event.request.url
    const path = raw ? genericPath(new URL(raw, 'http://x').pathname) : undefined
    const page = pattern ?? path
    event.request = page ? { url: scrubText(page) } : {}
  }
  if (event.transaction) event.transaction = (event.request?.url as string | undefined) ?? '[redacted]'
  if (event.message) event.message = scrubText(event.message)
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubText(ex.value)
  return event
}

/** Starts Sentry when the build has a DSN; the SDK is a separate chunk, loaded only then. */
export function startSentry(env: { VITE_SENTRY_DSN?: string; VITE_SENTRY_ENVIRONMENT?: string; MODE: string } = import.meta.env): boolean {
  const dsn = env.VITE_SENTRY_DSN
  if (!dsn) return false
  void import('@sentry/react').then((Sentry) =>
    Sentry.init({
      dsn,
      environment: env.VITE_SENTRY_ENVIRONMENT ?? env.MODE,
      // Nothing about the user, cookies, headers, bodies or query strings is collected (Sentry 11's dataCollection).
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false },
      // Errors only: no tracing, no session replay.
      tracesSampleRate: 0,
      defaultIntegrations: false,
      integrations: [Sentry.globalHandlersIntegration(), Sentry.linkedErrorsIntegration(), Sentry.dedupeIntegration()],
      beforeSend: (e) => scrubEvent(e),
    }),
  )
  return true
}
