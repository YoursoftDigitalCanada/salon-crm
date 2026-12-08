import { type CanActivate, type ExecutionContext, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { IS_PUBLIC } from "@salon/server-kit";
import type { ModuleKey, Permission } from "@salon/shared";
import type { Env } from "../env";
import { ENV } from "../infra/infra.module";
import { type AuthContext, type AuthedRequest, BILLING_ACCESS, MODULE, PERMS, USER_ONLY } from "./auth-context";
import { MembershipCache } from "./membership-cache";
import { LiveImpersonations, NO_IMPERSONATION, routeOf } from "./impersonation";
import { RevokedSessions } from "./sessions";

export interface AccessClaims {
  sub: string;
  sid: string;
  tid: string | null;
  typ: "access";
  /** Phase 16: the platform admin impersonating `sub` (modules/admin/impersonation.service.ts). */
  imp?: string;
}

const unauth = (message = "Sign in first", code = "UNAUTHENTICATED") => new UnauthorizedException({ code, message });
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Global guard: every route needs a valid access token unless marked @Public().
 * Then: session not revoked → membership active (cached) → salon not suspended → module on → permissions.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly memberships: MembershipCache,
    private readonly revoked: RevokedSessions,
    @Inject(ENV) private readonly env: Env,
    private readonly impersonation: LiveImpersonations,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== "http") return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets) ?? false;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = bearer(req.headers.authorization);

    if (isPublic) {
      // Optional sign-in on public routes; a bad token is simply ignored there.
      if (token) req.auth = (await this.tryAuth(token, req.ip, false)) ?? undefined;
      if (req.auth) await this.impersonation.assertMayUse(req.auth, req.method, routeOf(req), this.noImpersonation(targets), req.query);
      return true;
    }
    if (!token) throw unauth();
    const userOnly = this.reflector.getAllAndOverride<boolean>(USER_ONLY, targets) ?? false;
    // Billing routes answer in every billing state (Phase 16): suspended and read-only salons can still pay.
    const billing = this.reflector.getAllAndOverride<boolean>(BILLING_ACCESS, targets) ?? false;
    const auth = await this.tryAuth(token, req.ip, !userOnly, req.method, billing, routeOf(req));
    if (!auth) throw unauth("Your session has expired", "SESSION_EXPIRED");
    req.auth = auth;
    await this.impersonation.assertMayUse(auth, req.method, routeOf(req), this.noImpersonation(targets), req.query);
    if (userOnly) return true;
    try {
      return this.checkAccess(auth, targets);
    } catch (err) {
      if (auth.impersonatorId && !READ_METHODS.has(req.method) && err instanceof HttpException) {
        await this.impersonation.recordRefusal({ ...auth, impersonatorId: auth.impersonatorId }, req.method, routeOf(req), err.getStatus());
      }
      throw err;
    }
  }

  private checkAccess(auth: AuthContext, targets: Parameters<Reflector["getAllAndOverride"]>[1]): boolean {
    const mod = this.reflector.getAllAndOverride<ModuleKey | undefined>(MODULE, targets);
    if (mod && !auth.modules.includes(mod)) {
      throw new ForbiddenException({ code: "MODULE_DISABLED", message: `The ${mod} module is switched off for this salon` });
    }
    const need = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMS, targets) ?? [];
    const missing = need.filter((p) => !auth.perms.includes(p));
    if (missing.length) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: `Missing permission: ${missing.join(", ")}` });
    }
    return true;
  }

  private noImpersonation(targets: Parameters<Reflector["getAllAndOverride"]>[1]): boolean {
    return this.reflector.getAllAndOverride<boolean>(NO_IMPERSONATION, targets) ?? false;
  }

  /** Returns null for any invalid token; throws only for salon-level states the client must show (402, 403). */
  private async tryAuth(token: string, ip: string, needTenant: boolean, method = "GET", billing = false, route = ""): Promise<AuthContext | null> {
    let claims: AccessClaims | null = null;
    try {
      return await this.verify(token, ip, needTenant, method, billing, (c) => (claims = c));
    } catch (err) {
      // A salon-state refusal (402, 403) of an impersonated write: audited (QA, Phase 16).
      const c = claims as AccessClaims | null;
      if (c?.imp && !READ_METHODS.has(method) && err instanceof HttpException) {
        await this.impersonation.recordRefusal({ tenantId: c.tid, userId: c.sub, impersonatorId: c.imp, sessionId: c.sid, ip }, method, route, err.getStatus());
      }
      throw err;
    }
  }

  private async verify(token: string, ip: string, needTenant: boolean, method: string, billing: boolean, seen: (c: AccessClaims) => void): Promise<AuthContext | null> {
    let claims: AccessClaims;
    try {
      claims = await this.jwt.verifyAsync<AccessClaims>(token, { secret: this.env.JWT_ACCESS_SECRET, algorithms: ["HS256"] });
    } catch {
      return null;
    }
    if (claims.typ !== "access" || typeof claims.sub !== "string" || typeof claims.sid !== "string") return null;
    if (await this.revoked.isRevoked(claims.sid)) return null;
    // Phase 16: an impersonation token is good only while its session is live (stopped or expired: gone at once).
    if (claims.imp !== undefined && !(await this.impersonation.isLive(claims.sid, claims.imp, claims.tid))) return null;
    seen(claims);

    const base: AuthContext = { userId: claims.sub, sessionId: claims.sid, tenantId: null, membershipId: null, role: null, perms: [], staffId: null, modules: [], ip, ...(claims.imp ? { impersonatorId: claims.imp } : {}) };
    if (!claims.tid) {
      if (needTenant) throw new ForbiddenException({ code: "NO_TENANT", message: "Create or choose a salon first" });
      return base;
    }
    const m = await this.memberships.get(claims.tid, claims.sub);
    if (!m || m.tenantDeleted) {
      if (needTenant) throw new ForbiddenException({ code: "NO_ACCESS", message: "You no longer have access to this salon" });
      return base;
    }
    if (m.status !== "active") {
      if (needTenant) throw new ForbiddenException({ code: "MEMBER_DISABLED", message: "Your access to this salon is disabled" });
      return base;
    }
    if (needTenant && !billing && (m.tenantStatus === "suspended" || m.tenantStatus === "cancelled")) {
      throw new HttpException({ code: "TENANT_SUSPENDED", message: "This salon's account is suspended" }, HttpStatus.PAYMENT_REQUIRED);
    }
    if (needTenant && !billing && m.tenantStatus === "read_only" && !READ_METHODS.has(method)) {
      throw new HttpException({ code: "TENANT_READ_ONLY", message: "This salon is read-only until billing is fixed" }, HttpStatus.PAYMENT_REQUIRED);
    }
    return { ...base, tenantId: claims.tid, membershipId: m.membershipId, role: m.role, perms: m.perms, staffId: m.staffId, modules: m.modules };
  }
}

function bearer(h: string | string[] | undefined): string | null {
  const v = Array.isArray(h) ? h[0] : h;
  if (!v) return null;
  const m = /^Bearer ([A-Za-z0-9._-]{10,4096})$/.exec(v);
  return m ? m[1]! : null;
}
