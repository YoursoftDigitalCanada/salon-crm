import { createParamDecorator, type ExecutionContext, SetMetadata, UnauthorizedException } from "@nestjs/common";
import type { ModuleKey, Permission, Role } from "@salon/shared";
import type { FastifyRequest } from "fastify";

/** Everything a handler knows about the caller, filled in by AuthGuard. */
export interface AuthContext {
  userId: string;
  /** Refresh-token family = the device session; lets a revoked session kill its access tokens at once. */
  sessionId: string;
  tenantId: string | null;
  membershipId: string | null;
  role: Role | null;
  perms: Permission[];
  staffId: string | null;
  modules: string[];
  ip: string;
  /**
   * Phase 16: set while a platform admin impersonates this user (the admin's user id). Such a session is short, can't
   * reach credentials, other salons or the admin routes, and every write it makes is audited with both ids.
   */
  impersonatorId?: string;
}

/** The tenant part of AuthContext, for handlers that need a tenant (the guard guarantees it). */
export interface TenantAuth extends AuthContext {
  tenantId: string;
  membershipId: string;
  role: Role;
}

export type AuthedRequest = FastifyRequest & { auth?: AuthContext };

export const USER_ONLY = "salon:userOnly";
export const PERMS = "salon:perms";
export const MODULE = "salon:module";
export const BILLING_ACCESS = "salon:billingAccess";

/** Signed in, but no salon needed (my profile, my salons, create a salon). */
export const UserOnly = () => SetMetadata(USER_ONLY, true);
/** Every listed permission is required. */
export const RequirePerm = (...perms: Permission[]) => SetMetadata(PERMS, perms);
/**
 * Billing routes (Phase 16): they work whatever the salon's billing state, so a read-only or suspended salon can still
 * see its plan and invoices, pay and change plan (the 402 states only block everything else).
 */
export const BillingAccess = () => SetMetadata(BILLING_ACCESS, true);
/** The salon must have this module switched on. */
export const RequireModule = (m: ModuleKey) => SetMetadata(MODULE, m);

export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.auth) throw new UnauthorizedException({ code: "UNAUTHENTICATED", message: "Sign in first" });
  return req.auth;
});

/** Optional auth on @Public() routes (e.g. accepting an invitation while signed in). */
export const MaybeAuth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext | null => {
  return ctx.switchToHttp().getRequest<AuthedRequest>().auth ?? null;
});
