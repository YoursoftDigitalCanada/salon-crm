import { type CanActivate, type ExecutionContext, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { IS_PUBLIC } from "@salon/server-kit";
import type { ModuleKey, Permission } from "@salon/shared";
import type { Env } from "../env";
import { ENV } from "../infra/infra.module";
import { type AuthContext, type AuthedRequest, MODULE, PERMS, USER_ONLY } from "./auth-context";
import { MembershipCache } from "./membership-cache";
import { RevokedSessions } from "./sessions";

export interface AccessClaims {
  sub: string;
  sid: string;
  tid: string | null;
  typ: "access";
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
      return true;
    }
    if (!token) throw unauth();
    const userOnly = this.reflector.getAllAndOverride<boolean>(USER_ONLY, targets) ?? false;
    const auth = await this.tryAuth(token, req.ip, !userOnly, req.method);
    if (!auth) throw unauth("Your session has expired", "SESSION_EXPIRED");
    req.auth = auth;
    if (userOnly) return true;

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

  /** Returns null for any invalid token; throws only for salon-level states the client must show (402, 403). */
  private async tryAuth(token: string, ip: string, needTenant: boolean, method = "GET"): Promise<AuthContext | null> {
    let claims: AccessClaims;
    try {
      claims = await this.jwt.verifyAsync<AccessClaims>(token, { secret: this.env.JWT_ACCESS_SECRET, algorithms: ["HS256"] });
    } catch {
      return null;
    }
    if (claims.typ !== "access" || typeof claims.sub !== "string" || typeof claims.sid !== "string") return null;
    if (await this.revoked.isRevoked(claims.sid)) return null;

    const base: AuthContext = { userId: claims.sub, sessionId: claims.sid, tenantId: null, membershipId: null, role: null, perms: [], staffId: null, modules: [], ip };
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
    if (needTenant && (m.tenantStatus === "suspended" || m.tenantStatus === "cancelled")) {
      throw new HttpException({ code: "TENANT_SUSPENDED", message: "This salon's account is suspended" }, HttpStatus.PAYMENT_REQUIRED);
    }
    if (needTenant && m.tenantStatus === "read_only" && !READ_METHODS.has(method)) {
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
