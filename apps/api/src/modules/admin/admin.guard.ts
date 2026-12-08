// Phase 16 (Dev B): the gate in front of every /admin route (PLAN.md §1 "Super-admin panel … gated by
// users.is_platform_admin"). The admin controller is public to the global AuthGuard, which still reads a valid token
// into req.auth (an invalid one is ignored), so every failure here is one answer: 404, as if the route didn't exist.
// 1. a valid, live session (no token, an expired, revoked, bad or forged token: 404) that isn't an impersonation;
// 2. the user is a platform admin (users.is_platform_admin, read fresh on every request, never a salon role) and not
//    deleted: anyone else gets 404, and isn't counted against the admin rate limit;
// 3. rate limit per admin (BruteForceService, Redis): 429;
// 4. the admin has 2FA on (review fix): else 403 ADMIN_2FA_REQUIRED, and the panel shows how to turn it on;
// 5. the platform connection must be set up (DATABASE_PLATFORM_URL), else 503.
import { type CanActivate, type ExecutionContext, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { PrismaClient } from "@salon/db";
import type { AuthedRequest } from "../../common/auth-context";
import { BruteForceService, type Limit } from "../../common/brute-force.service";
import { PRISMA } from "../../infra/infra.module";
import { PlatformDb } from "./platform-db";

/** Every admin route: 300 requests a minute per user (a busy admin clicking around stays well under it). */
export const ADMIN_LIMIT: Limit = { max: 300, windowS: 60 };
/** Starting an impersonation: 20 an hour per admin. */
export const IMPERSONATE_LIMIT: Limit = { max: 20, windowS: 60 * 60 };

export const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Not found" });

@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly bf: BruteForceService,
    private readonly platform: PlatformDb,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const a = req.auth;
    if (!a || a.impersonatorId) throw notFound();
    const u = await this.prisma.user.findUnique({ where: { id: a.userId }, select: { isPlatformAdmin: true, deletedAt: true, totpSecretEnc: true } });
    if (!u?.isPlatformAdmin || u.deletedAt) throw notFound();
    await this.bf.consume("admin", a.userId, ADMIN_LIMIT);
    if (!u.totpSecretEnc) {
      throw new ForbiddenException({ code: "ADMIN_2FA_REQUIRED", message: "Turn on two-factor sign-in (Settings → Security) to use the platform admin panel" });
    }
    this.platform.assertConfigured();
    return true;
  }
}
