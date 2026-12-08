import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { ApiError, currentTenantStatus, isImpersonating, onImpersonationEnd, refreshSession } from '../lib/api'

/**
 * Phase 16 (billing): a 402 means the salon's billing state changed under this page (read-only or suspended). The
 * session carries that state, so fetch it again once; the banner and the suspended lock then follow it.
 */
let lastBillingRefresh = 0
export function onBillingRefusal(err: unknown, now = Date.now()): boolean {
  if (!(err instanceof ApiError) || err.status !== 402) return false
  // An impersonation has no refresh cookie of its own: refreshing would bring the admin's session back.
  if (isImpersonating()) return false
  // Review item 21: the session already says read-only or suspended: nothing new to fetch (the banner shows it).
  const status = currentTenantStatus()
  if (status === 'read_only' || status === 'suspended') return false
  if (now - lastBillingRefresh < 30_000) return false
  lastBillingRefresh = now
  void refreshSession().catch(() => null)
  return true
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (err) => void onBillingRefusal(err) }),
  mutationCache: new MutationCache({ onError: (err) => void onBillingRefusal(err) }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // Don't hammer the API with retries for answers that won't change (4xx); do retry flaky networks.
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
  },
})

// Nothing loaded as the member outlives an impersonation in this tab (Phase 16 review).
onImpersonationEnd(() => queryClient.clear())
