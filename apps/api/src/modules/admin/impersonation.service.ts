// Phase 16 (Dev B): a platform admin acts as a salon member (PLAN.md §2A "impersonate (audited)", acceptance #13).
//
// How it works (no refresh token, no cookie, nothing that outlives it):
// - POST /admin/tenants/:id/impersonate makes an impersonation_sessions row (who, as whom, which salon, why, until
//   when: IMPERSONATION_MINUTES) and answers a session for the member, as sign-in does, whose access token carries
//   `imp` = the admin's id, the row's id as its session id, and an expiry no later than the row's. Nothing else is
//   issued: when it ends, the admin's own browser session (its refresh cookie) is what is left.
// - The token works only while Redis says the session is live (common/impersonation.ts): stopping deletes that key
//   and revokes the session id, so the very next request with the token is refused; at expiry both the key and the
//   token run out together.
// - While live, the global guard refuses the member's credentials and account routes, other salons and the admin
//   routes (IMPERSONATION_FORBIDDEN), and every write is audited with both ids (impersonation.interceptor.ts).
// - Never: another platform admin, a member who isn't active, a deleted user, oneself. The member's password hash and
//   2FA secret are never read (the platform role can't, and nothing here selects them).
import { ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { type AdminImpersonateInput, IMPERSONATION_MINUTES } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { AuthContext } from "../../common/auth-context";
import { BruteForceService } from "../../common/brute-force.service";
import { LiveImpersonations } from "../../common/impersonation";
import { RealtimeService } from "../../common/realtime.service";
import { RevokedSessions } from "../../common/sessions";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { AuthService, type SessionPayload } from "../auth/auth.service";
import { AdminAuditService } from "./admin-audit.service";
import { IMPERSONATE_LIMIT, notFound } from "./admin.guard";
import { PlatformDb } from "./platform-db";

export const IMPERSONATION_TTL_S = IMPERSONATION_MINUTES * 60;
/** A delayed job per session, due at its expires_at: ends the row and closes its sockets (review fix). */
const EXPIRY_QUEUE = "impersonation-expiry";
/** Refusals whose story is already in the audit log (a session made, then ended), so no refused row is added. */
const ALREADY_AUDITED = new WeakSet<Error>();
interface ExpiryJob {
  sessionId: string;
}

export interface ImpersonationRow {
  id: string;
  tenantId: string;
  tenantName: string | null;
  admin: { id: string; name: string; email: string };
  target: { id: string; name: string; email: string };
  reason: string;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  endReason: string | null;
  state: "live" | "ended" | "expired";
}

@Injectable()
export class ImpersonationService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Impersonation");
  private q?: OpenQueue<ExpiryJob>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly platform: PlatformDb,
    private readonly auth: AuthService,
    private readonly live: LiveImpersonations,
    private readonly revoked: RevokedSessions,
    private readonly realtime: RealtimeService,
    private readonly bf: BruteForceService,
    private readonly adminAudit: AdminAuditService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.q = openQueue<ExpiryJob>(this.env, EXPIRY_QUEUE, async (d) => {
      await this.expire(d.sessionId);
    }, this.log);
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /** Every refused start is audited too (review fix): no member, an admin target, a salon that can't be opened, 429, … */
  async start(admin: AuthContext, tenantId: string, input: AdminImpersonateInput, meta: { ip: string; userAgent?: string }, now = new Date()): Promise<SessionPayload> {
    try {
      return await this.begin(admin, tenantId, input, meta, now);
    } catch (err) {
      if (err instanceof Error && ALREADY_AUDITED.has(err)) throw err;
      const status = err instanceof HttpException ? err.getStatus() : 500;
      const code = err instanceof HttpException ? ((err.getResponse() as { code?: string }).code ?? null) : null;
      try {
        const exists = await this.platform.db.tenant.count({ where: { id: tenantId } });
        await this.adminAudit.write({
          adminId: admin.userId,
          tenantId: exists ? tenantId : null,
          action: "admin.impersonation.refused",
          entity: "tenant",
          entityId: tenantId,
          diff: { status, code, userId: input.userId ?? null, reason: input.reason },
          ip: meta.ip,
        });
      } catch (e) {
        this.log.error(`impersonation refusal audit failed: ${String(e)}`);
      }
      throw err;
    }
  }

  private async begin(admin: AuthContext, tenantId: string, input: AdminImpersonateInput, meta: { ip: string; userAgent?: string }, now: Date): Promise<SessionPayload> {
    await this.bf.consume("admin-impersonate", admin.userId, IMPERSONATE_LIMIT);
    const db = this.platform.db;
    const tenant = await db.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { id: true, name: true, status: true } });
    if (!tenant) throw notFound();
    const membership = await db.membership.findFirst({
      where: { tenantId, status: "active", ...(input.userId ? { userId: input.userId } : { role: "owner" }) },
      orderBy: { createdAt: "asc" },
      select: { userId: true, role: true },
    });
    if (!membership) {
      throw new NotFoundException({ code: "NO_MEMBER", message: input.userId ? "That person isn't an active member of this salon" : "This salon has no active owner" });
    }
    const target = await db.user.findUnique({ where: { id: membership.userId }, select: { id: true, name: true, email: true, isPlatformAdmin: true, deletedAt: true } });
    if (!target || target.deletedAt) throw new NotFoundException({ code: "NO_MEMBER", message: "That person isn't an active member of this salon" });
    if (target.id === admin.userId) throw new ConflictException({ code: "CANNOT_IMPERSONATE_SELF", message: "You can't act as yourself" });
    if (target.isPlatformAdmin) throw new ForbiddenException({ code: "CANNOT_IMPERSONATE_ADMIN", message: "Platform admins can't be impersonated" });
    const me = await db.user.findUniqueOrThrow({ where: { id: admin.userId }, select: { id: true, name: true, email: true } });

    const expiresAt = new Date(now.getTime() + IMPERSONATION_TTL_S * 1000);
    const session = await db.$transaction(async (tx) => {
      const s = await tx.impersonationSession.create({
        data: { tenantId, adminUserId: admin.userId, targetUserId: target.id, reason: input.reason, ip: meta.ip, userAgent: meta.userAgent?.slice(0, 300) ?? null, startedAt: now, expiresAt },
        select: { id: true },
      });
      await this.adminAudit.write(
        {
          adminId: admin.userId,
          tenantId,
          action: "admin.impersonation.started",
          entity: "user",
          entityId: target.id,
          diff: { sessionId: s.id, targetUserId: target.id, targetEmail: target.email, role: membership.role, reason: input.reason, expiresAt: expiresAt.toISOString() },
          ip: meta.ip,
        },
        tx,
      );
      return s;
    });
    const ttlS = Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    await this.live.start(session.id, admin.userId, ttlS);
    await this.q?.queue.add("expire", { sessionId: session.id }, { jobId: session.id, delay: Math.max(0, expiresAt.getTime() - Date.now()) });
    const payload = await this.auth.buildSession(target.id, session.id, tenantId, { impersonatorId: admin.userId, expiresInS: ttlS });
    if (payload.tenant?.id !== tenantId) {
      // buildSession leaves out a cancelled salon: nothing to act in.
      await this.end(session.id, tenantId, admin.userId, "stopped_by_admin", meta.ip);
      const err = new ConflictException({ code: "TENANT_UNAVAILABLE", message: "This salon can't be opened (cancelled)" });
      ALREADY_AUDITED.add(err); // the row was made and ended: audited as started and stopped already
      throw err;
    }
    return {
      ...payload,
      // The one salon this session may act in (the member's other salons are not offered: switching is refused).
      tenants: payload.tenants.filter((t) => t.id === tenantId),
      impersonation: { sessionId: session.id, by: me, expiresAt: expiresAt.toISOString() },
    };
  }

  /** POST /impersonation/stop: the impersonation token ends its own session. */
  async stopSelf(a: AuthContext): Promise<void> {
    if (!a.impersonatorId || !a.tenantId) throw new ConflictException({ code: "NOT_IMPERSONATING", message: "You aren't acting as anyone" });
    const tenantId = a.tenantId;
    // The token dies first (Redis key, revocation), inside the transaction: if Redis fails, the stop fails (500) and
    // the row stays live, never "ended" while the token still works (review fix).
    const changed = await withTenant(this.prisma, tenantId, async (tx) => {
      const n = await tx.impersonationSession.updateMany({ where: { id: a.sessionId, endedAt: null }, data: { endedAt: new Date(), endReason: "stopped" } });
      await this.forget(a.sessionId);
      if (n.count === 1) {
        await this.audit.write(tx, {
          tenantId,
          userId: a.impersonatorId!,
          impersonatorId: null,
          action: "admin.impersonation.stopped",
          entity: "user",
          entityId: a.userId,
          diff: { sessionId: a.sessionId, targetUserId: a.userId, by: "session" },
          ip: a.ip,
        });
      }
      return n.count === 1;
    });
    if (!changed) throw new ConflictException({ code: "NOT_IMPERSONATING", message: "This session has already ended" });
  }

  /** POST /admin/impersonations/:id/stop: the panel ends a session (any admin's), e.g. one left open in a closed tab. */
  async stopByAdmin(admin: AuthContext, sessionId: string): Promise<ImpersonationRow> {
    const row = await this.platform.db.impersonationSession.findUnique({ where: { id: sessionId }, select: { tenantId: true, endedAt: true } });
    if (!row) throw notFound();
    if (row.endedAt) throw new ConflictException({ code: "ALREADY_ENDED", message: "This session has already ended" });
    await this.end(sessionId, row.tenantId, admin.userId, "stopped_by_admin", admin.ip);
    return (await this.list({ id: sessionId }))[0]!;
  }

  private async end(sessionId: string, tenantId: string, adminId: string, reason: "stopped_by_admin" | "stopped", ip: string): Promise<void> {
    await this.platform.db.$transaction(async (tx) => {
      const s = await tx.impersonationSession.findUniqueOrThrow({ where: { id: sessionId }, select: { targetUserId: true, endedAt: true } });
      if (s.endedAt) return;
      await tx.impersonationSession.update({ where: { id: sessionId }, data: { endedAt: new Date(), endReason: reason } });
      await this.adminAudit.write(
        { adminId, tenantId, action: "admin.impersonation.stopped", entity: "user", entityId: s.targetUserId, diff: { sessionId, targetUserId: s.targetUserId, by: reason === "stopped" ? "session" : "admin" }, ip },
        tx,
      );
      // Before the commit: a Redis failure fails the stop and leaves the row live (review fix).
      await this.forget(sessionId);
    });
  }

  /** The delayed job at expires_at: the row is marked expired, the token (already past its exp) and sockets closed. */
  async expire(sessionId: string, now = new Date()): Promise<boolean> {
    const ended = await this.platform.db.$transaction(async (tx) => {
      const s = await tx.impersonationSession.findUnique({ where: { id: sessionId }, select: { tenantId: true, adminUserId: true, targetUserId: true, endedAt: true, expiresAt: true } });
      if (!s || s.endedAt || s.expiresAt > now) return false;
      await tx.impersonationSession.update({ where: { id: sessionId }, data: { endedAt: now, endReason: "expired" } });
      await this.adminAudit.write(
        { adminId: s.adminUserId, tenantId: s.tenantId, action: "admin.impersonation.expired", entity: "user", entityId: s.targetUserId, diff: { sessionId, targetUserId: s.targetUserId, by: "expiry" } },
        tx,
      );
      return true;
    });
    await this.forget(sessionId);
    return ended;
  }

  /** The token stops working at once: no live key, the session id revoked, its sockets closed. */
  private async forget(sessionId: string): Promise<void> {
    await this.live.end(sessionId);
    await this.revoked.revoke(sessionId);
    this.realtime.endSession(sessionId);
    await this.q?.queue.remove(sessionId).catch(() => undefined);
  }

  /** GET /admin/impersonations: newest first (a salon's, or all), with whether each is still live. */
  async list(where: { id?: string; tenantId?: string; live?: boolean } = {}, now = new Date()): Promise<ImpersonationRow[]> {
    const db = this.platform.db;
    const rows = await db.impersonationSession.findMany({
      where: {
        ...(where.id ? { id: where.id } : {}),
        ...(where.tenantId ? { tenantId: where.tenantId } : {}),
        ...(where.live ? { endedAt: null, expiresAt: { gt: now } } : {}),
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: 100,
    });
    const userIds = [...new Set(rows.flatMap((r) => [r.adminUserId, r.targetUserId]))];
    const users = new Map((await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u]));
    const tenants = new Map((await db.tenant.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } }, select: { id: true, name: true } })).map((t) => [t.id, t.name]));
    const who = (id: string) => users.get(id) ?? { id, name: "", email: "" };
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      tenantName: tenants.get(r.tenantId) ?? null,
      admin: who(r.adminUserId),
      target: who(r.targetUserId),
      reason: r.reason,
      startedAt: r.startedAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      endedAt: r.endedAt?.toISOString() ?? null,
      endReason: r.endReason,
      state: r.endedAt ? "ended" : r.expiresAt <= now ? "expired" : "live",
    }));
  }

  /** GET /impersonation: what the dashboard's banner shows (null when the caller isn't being impersonated). */
  async current(a: AuthContext): Promise<{ sessionId: string; by: { id: string; name: string; email: string }; expiresAt: string } | null> {
    if (!a.impersonatorId || !a.tenantId) return null;
    const tenantId = a.tenantId;
    const s = await withTenant(this.prisma, tenantId, (tx) => tx.impersonationSession.findFirst({ where: { id: a.sessionId }, select: { expiresAt: true } }));
    const by = await this.prisma.user.findUnique({ where: { id: a.impersonatorId }, select: { id: true, name: true, email: true } });
    if (!s || !by) return null;
    return { sessionId: a.sessionId, by, expiresAt: s.expiresAt.toISOString() };
  }
}
