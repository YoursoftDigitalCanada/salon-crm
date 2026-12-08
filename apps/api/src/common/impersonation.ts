// Phase 16 (Dev B): what an impersonation token may do (PLAN.md §2A "impersonate (audited)"). The session itself is
// made in modules/admin/impersonation.service.ts; here is what the global AuthGuard needs to check each request.
import { ForbiddenException, Inject, Injectable, NotFoundException, SetMetadata } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { PRISMA, REDIS } from "../infra/infra.module";
import { AuditService } from "./audit.service";
import type { AuthContext } from "./auth-context";

/** How long the guard trusts a session row it has read (review fix: "ended_at checked, cached at most 5 s"). */
export const SESSION_ROW_CACHE_MS = 5_000;

/**
 * Live impersonation sessions, by the token's session id. A token works only while all of these hold:
 * - Redis has the session's key (set at the start for the session's lifetime, deleted at the stop: the very next
 *   request is refused). No key = not live: if Redis loses it, the impersonation simply ends (fails closed).
 * - its impersonation_sessions row is not ended and not expired (read at most every 5 s per API process): a stop
 *   that reached the database is honoured even if the key somehow survived;
 * - the admin is still a platform admin and not deleted, read on every request as PlatformAdminGuard does: a demoted
 *   admin's sessions die with the demotion.
 */
@Injectable()
export class LiveImpersonations {
  private readonly rows = new Map<string, { live: boolean; at: number }>();

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
  ) {}

  private key(sessionId: string): string {
    return `imp:live:${sessionId}`;
  }

  async start(sessionId: string, adminUserId: string, ttlS: number): Promise<void> {
    await this.redis.set(this.key(sessionId), adminUserId, "EX", ttlS);
  }

  /** Throws if Redis can't delete the key: the caller's stop must then fail too (the row stays live). */
  async end(sessionId: string): Promise<void> {
    await this.redis.del(this.key(sessionId));
    this.rows.set(sessionId, { live: false, at: Date.now() });
  }

  async isLive(sessionId: string, adminUserId: unknown, tenantId: string | null, now = Date.now()): Promise<boolean> {
    if (typeof adminUserId !== "string" || !adminUserId || !tenantId) return false;
    if ((await this.redis.get(this.key(sessionId))) !== adminUserId) return false;
    const admin = await this.prisma.user.findUnique({ where: { id: adminUserId }, select: { isPlatformAdmin: true, deletedAt: true } });
    if (!admin?.isPlatformAdmin || admin.deletedAt) return false;
    return this.rowLive(sessionId, adminUserId, tenantId, now);
  }

  private async rowLive(sessionId: string, adminUserId: string, tenantId: string, now: number): Promise<boolean> {
    const hit = this.rows.get(sessionId);
    if (hit && now - hit.at < SESSION_ROW_CACHE_MS) return hit.live;
    const row = await withTenant(this.prisma, tenantId, (tx) =>
      tx.impersonationSession.findFirst({ where: { id: sessionId }, select: { adminUserId: true, endedAt: true, expiresAt: true } }),
    );
    const live = !!row && row.adminUserId === adminUserId && row.endedAt === null && row.expiresAt.getTime() > now;
    if (this.rows.size > 10_000) this.rows.clear();
    this.rows.set(sessionId, { live, at: now });
    return live;
  }

  /**
   * A write made with an impersonation token that the guard refused for another reason (402 billing, 403 module or
   * permission, …) is audited as every impersonated write is (QA, Phase 16): the interceptor never sees it.
   */
  async recordRefusal(who: { tenantId: string | null; userId: string; impersonatorId: string; sessionId: string; ip: string }, method: string, route: string, outcome: number): Promise<void> {
    await this.audit.record({
      tenantId: who.tenantId,
      userId: who.userId,
      impersonatorId: who.impersonatorId,
      action: "impersonation.request",
      entity: "impersonation_session",
      entityId: who.sessionId,
      diff: { method, route, outcome },
      ip: who.ip,
    });
  }

  /** Refuse a blocked route (403), auditing the attempt with both people, as every impersonated write is. */
  async assertMayUse(a: AuthContext, method: string, route: string, flagged = false, query?: unknown): Promise<void> {
    if (!a.impersonatorId) return;
    if (!flagged && !impersonationBlocked(method, route) && !isExportQuery(query)) return;
    // The admin routes answer an impersonation token as they answer anyone who isn't a platform admin: 404.
    const admin = ADMIN_ROUTE.test(route);
    await this.audit.record({
      tenantId: a.tenantId,
      userId: a.userId,
      impersonatorId: a.impersonatorId,
      action: "impersonation.request",
      entity: "impersonation_session",
      entityId: a.sessionId,
      diff: { method, route, outcome: admin ? 404 : 403 },
      ip: a.ip,
    });
    if (admin) throw new NotFoundException({ code: "NOT_FOUND", message: "Not found" });
    throw forbidden();
  }
}

/** Metadata key for @NoImpersonation(): AuthGuard refuses the route (403) to an impersonation token. */
export const NO_IMPERSONATION = "salon:noImpersonation";
/** Mark a route an impersonating platform admin may never call (credentials, money, integrations, exports, ...). */
export const NoImpersonation = () => SetMetadata(NO_IMPERSONATION, true);

const ADMIN_ROUTE = /^\/api\/v1\/admin(\/|$)/;

const forbidden = () => new ForbiddenException({ code: "IMPERSONATION_FORBIDDEN", message: "Not allowed while acting as someone else" });

/** A file download of a list or report (?format=csv|xlsx|pdf on reports, insights and lists) is a data export. */
export function isExportQuery(query: unknown): boolean {
  const f = query && typeof query === "object" ? (query as Record<string, unknown>).format : undefined;
  return typeof f === "string" && f !== "" && f !== "json";
}

/**
 * Routes an impersonation token may never use, whatever the member's role: their sign-in and credentials (password,
 * email, 2FA, sessions, Google), their profile, other salons (switch, create, accept an invitation), their devices'
 * push subscriptions, their own dismissals, and the platform admin routes. [method or "*", path pattern].
 */
const BLOCKED: Array<[string, RegExp]> = [
  ["*", /^\/api\/v1\/auth(\/|$)/],
  ["*", /^\/api\/v1\/admin(\/|$)/],
  ["PATCH", /^\/api\/v1\/me$/],
  ["*", /^\/api\/v1\/me\/switch-tenant$/],
  ["POST", /^\/api\/v1\/tenants$/],
  ["*", /^\/api\/v1\/invitations\/[^/]+\/accept$/],
  ["POST", /^\/api\/v1\/push(\/|$)/],
  ["DELETE", /^\/api\/v1\/push(\/|$)/],
  ["POST", /^\/api\/v1\/announcements\/[^/]+\/dismiss$/],
  // Review fix (Phase 16): routes owned by other files are listed here too, so the guard never depends on a decorator
  // alone. Billing writes (Dev A's controller), every data export, and staff calendar links.
  ["POST", /^\/api\/v1\/billing(\/|$)/],
  ["PUT", /^\/api\/v1\/billing(\/|$)/],
  ["PATCH", /^\/api\/v1\/billing(\/|$)/],
  ["DELETE", /^\/api\/v1\/billing(\/|$)/],
  ["*", /(^|\/)exports?(\/|$)/],
  ["POST", /^\/api\/v1\/invitations(\/|$)/],
  ["DELETE", /^\/api\/v1\/invitations(\/|$)/],
];

export function impersonationBlocked(method: string, route: string): boolean {
  return BLOCKED.some(([m, re]) => (m === "*" || m === method.toUpperCase()) && re.test(route));
}

export function assertImpersonationMayUse(method: string, route: string): void {
  if (impersonationBlocked(method, route)) throw forbidden();
}

/** The matched route's pattern (e.g. /api/v1/invitations/:token/accept), else the path without its query. */
export function routeOf(req: FastifyRequest): string {
  const pattern = (req as { routeOptions?: { url?: string } }).routeOptions?.url;
  return (pattern || req.url.split("?")[0] || "").replace(/\/+$/, "") || "/";
}
