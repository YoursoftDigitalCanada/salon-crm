// Phase 16 (Dev B): who is really acting while a platform admin impersonates a salon member. The interceptor in
// modules/admin/impersonation.interceptor.ts runs each impersonated request inside this context, so every audit row
// written by AuditService during it carries the admin's id (audit_logs.impersonator_id) next to the member's.
import { AsyncLocalStorage } from "node:async_hooks";

export interface ImpersonationScope {
  /** The platform admin really acting. */
  impersonatorId: string;
  /** The impersonation session (the access token's sid). */
  sessionId: string;
}

export const impersonationScope = new AsyncLocalStorage<ImpersonationScope>();

/** The platform admin behind the current request, when it is an impersonated one. */
export function currentImpersonator(): string | null {
  return impersonationScope.getStore()?.impersonatorId ?? null;
}
