import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as Api from '../lib/api'

const refreshSession = vi.fn(() => Promise.resolve(null))
let impersonating = false
let status: string | null = null
vi.mock('../lib/api', async (orig) => ({ ...(await orig<typeof Api>()), refreshSession: () => refreshSession(), isImpersonating: () => impersonating, currentTenantStatus: () => status }))

const { onBillingRefusal } = await import('./query')
const { ApiError } = await import('../lib/api')

describe('billing refusals (402)', () => {
  afterEach(() => {
    refreshSession.mockClear()
    impersonating = false
    status = null
  })
  it('refreshes the session once per 30 s on a 402, never on other errors', () => {
    expect(onBillingRefusal(new ApiError(403, 'LIMIT_REACHED', 'x'), 1_000_000)).toBe(false)
    expect(onBillingRefusal(new ApiError(402, 'TENANT_READ_ONLY', 'x'), 1_000_000)).toBe(true)
    expect(onBillingRefusal(new ApiError(402, 'TENANT_READ_ONLY', 'x'), 1_010_000)).toBe(false)
    expect(onBillingRefusal(new ApiError(402, 'TENANT_SUSPENDED', 'x'), 1_031_000)).toBe(true)
    expect(refreshSession).toHaveBeenCalledTimes(2)
  })
  it('leaves an impersonation alone', () => {
    impersonating = true
    expect(onBillingRefusal(new ApiError(402, 'TENANT_READ_ONLY', 'x'), 9_000_000)).toBe(false)
    expect(refreshSession).not.toHaveBeenCalled()
  })
  it('skips the refresh when the session already says read-only or suspended (review item 21)', () => {
    for (const st of ['read_only', 'suspended']) {
      status = st
      expect(onBillingRefusal(new ApiError(402, 'TENANT_READ_ONLY', 'x'), 20_000_000)).toBe(false)
    }
    status = 'active'
    expect(onBillingRefusal(new ApiError(402, 'TENANT_READ_ONLY', 'x'), 20_000_000)).toBe(true)
    expect(refreshSession).toHaveBeenCalledTimes(1)
  })
})
