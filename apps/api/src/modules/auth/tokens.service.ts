import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { AuthTokenType, PrismaClient } from "@salon/db";
import { randomToken, tokenHash } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import { ACCESS_TTL_S, RevokedSessions } from "../../common/sessions";
import type { AccessClaims } from "../../common/auth.guard";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";

export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Two tabs refreshing at once both present the same token; within this window that is not treated as theft. */
export const REUSE_GRACE_MS = 10_000;

export type RefreshResult =
  | { ok: true; userId: string; familyId: string; token: string }
  | { ok: false; reason: "unknown" | "expired" | "race" | "reused" };

const AUTH_TOKEN_TTL_MS: Record<AuthTokenType, number> = {
  verify_email: 24 * 60 * 60 * 1000,
  reset_password: 60 * 60 * 1000,
  change_email: 60 * 60 * 1000,
  magic: 15 * 60 * 1000,
};

/**
 * Refresh tokens: opaque, stored as HMAC hashes, rotated on every use. A token used again after rotation (outside
 * the small multi-tab grace window) means it was copied: the whole family (device session) is revoked.
 */
@Injectable()
export class TokensService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly jwt: JwtService,
    private readonly revoked: RevokedSessions,
    private readonly realtime: RealtimeService,
  ) {}

  hash(token: string): string {
    return tokenHash(this.env.REFRESH_TOKEN_PEPPER, token);
  }

  signAccess(userId: string, familyId: string, tenantId: string | null, imp?: { impersonatorId: string; expiresInS: number }): Promise<string> {
    const claims: AccessClaims = { sub: userId, sid: familyId, tid: tenantId, typ: "access", ...(imp ? { imp: imp.impersonatorId } : {}) };
    // Phase 16: an impersonation token (claim `imp`) lives only as long as its session, never longer than a normal one.
    const expiresIn = imp ? Math.max(1, Math.min(ACCESS_TTL_S, Math.floor(imp.expiresInS))) : ACCESS_TTL_S;
    return this.jwt.signAsync(claims, { secret: this.env.JWT_ACCESS_SECRET, expiresIn, algorithm: "HS256" });
  }

  /** Short-lived token proving the password step passed, exchanged at /auth/2fa/verify. */
  signMfa(userId: string, tenantId: string | null): Promise<string> {
    return this.jwt.signAsync({ sub: userId, tid: tenantId, typ: "mfa" }, { secret: this.env.JWT_ACCESS_SECRET, expiresIn: 5 * 60, algorithm: "HS256" });
  }

  async verifyMfa(token: string): Promise<{ sub: string; tid: string | null } | null> {
    try {
      const c = await this.jwt.verifyAsync<{ sub: string; tid: string | null; typ: string }>(token, { secret: this.env.JWT_ACCESS_SECRET, algorithms: ["HS256"] });
      return c.typ === "mfa" && typeof c.sub === "string" ? { sub: c.sub, tid: c.tid ?? null } : null;
    } catch {
      return null;
    }
  }

  async startSession(userId: string, meta: { ip?: string; userAgent?: string }): Promise<{ familyId: string; token: string }> {
    const familyId = randomUUID();
    const token = randomToken();
    await this.prisma.refreshToken.create({
      data: {
        userId,
        familyId,
        tokenHash: this.hash(token),
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
        ip: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 300) ?? null,
      },
    });
    return { familyId, token };
  }

  async rotate(token: string, meta: { ip?: string; userAgent?: string }): Promise<RefreshResult> {
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: this.hash(token) } });
    if (!row) return { ok: false, reason: "unknown" };
    if (row.revokedAt) {
      // Is the session still alive (the token was rotated), or was it ended (logout, reset, revoked device)?
      const alive = await this.prisma.refreshToken.count({ where: { familyId: row.familyId, revokedAt: null, expiresAt: { gt: new Date() } } });
      if (!alive) return { ok: false, reason: "expired" };
      if (Date.now() - row.revokedAt.getTime() <= REUSE_GRACE_MS) return { ok: false, reason: "race" };
      await this.revokeFamily(row.familyId);
      return { ok: false, reason: "reused" };
    }
    if (row.expiresAt.getTime() <= Date.now()) return { ok: false, reason: "expired" };

    const next = randomToken();
    const rotated = await this.prisma.$transaction(async (tx) => {
      // Only one concurrent caller wins the update; the loser gets "race".
      const n = await tx.refreshToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
      if (n.count !== 1) return false;
      await tx.refreshToken.create({
        data: {
          userId: row.userId,
          familyId: row.familyId,
          tokenHash: this.hash(next),
          // Sliding expiry: a session stays alive while it is used at least once every 30 days.
          expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
          ip: meta.ip ?? row.ip,
          userAgent: meta.userAgent?.slice(0, 300) ?? row.userAgent,
        },
      });
      return true;
    });
    if (!rotated) return { ok: false, reason: "race" };
    return { ok: true, userId: row.userId, familyId: row.familyId, token: next };
  }

  async familyOf(token: string): Promise<{ familyId: string; userId: string } | null> {
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: this.hash(token) }, select: { familyId: true, userId: true } });
    return row;
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({ where: { familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.revoked.revoke(familyId);
    await this.forgetPush([familyId]);
    this.realtime.endSession(familyId);
  }

  /**
   * Phase 14 review #7: a session ended on the server (sign-out, sign out everywhere, a password reset, a device
   * revoked, a stolen token) stops its device's web pushes too. Push rows keep the session that subscribed.
   */
  private async forgetPush(sessionIds: string[]): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({ where: { sessionId: { in: sessionIds } } });
  }

  /** Sign out everywhere (optionally keeping the current device). */
  async revokeAllForUser(userId: string, exceptFamilyId?: string): Promise<number> {
    const fams = await this.prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, ...(exceptFamilyId ? { familyId: { not: exceptFamilyId } } : {}) },
      select: { familyId: true },
      distinct: ["familyId"],
    });
    const ids = fams.map((f) => f.familyId);
    if (ids.length) {
      await this.prisma.refreshToken.updateMany({ where: { familyId: { in: ids }, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.revoked.revoke(...ids);
      await this.forgetPush(ids);
      for (const id of ids) this.realtime.endSession(id);
    }
    return ids.length;
  }

  /** Active device sessions: one row per family, newest token's details. */
  async listSessions(userId: string) {
    const rows = await this.prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    const firstSeen = await this.prisma.refreshToken.groupBy({
      by: ["familyId"],
      where: { familyId: { in: rows.map((r) => r.familyId) } },
      _min: { createdAt: true },
    });
    const started = new Map(firstSeen.map((f) => [f.familyId, f._min.createdAt]));
    const seen = new Set<string>();
    return rows
      .filter((r) => (seen.has(r.familyId) ? false : (seen.add(r.familyId), true)))
      .map((r) => ({ id: r.familyId, ip: r.ip, userAgent: r.userAgent, lastActiveAt: r.createdAt, startedAt: started.get(r.familyId) ?? r.createdAt }));
  }

  // ---- one-time email tokens (verify email, reset password)

  async issueAuthToken(userId: string, type: AuthTokenType): Promise<string> {
    const token = randomToken();
    await this.prisma.authToken.create({
      data: { userId, type, tokenHash: this.hash(token), expiresAt: new Date(Date.now() + AUTH_TOKEN_TTL_MS[type]) },
    });
    return token;
  }

  /** Marks the token used and every other open token of that type for the user. Returns the user id, or null. */
  async consumeAuthToken(token: string, type: AuthTokenType): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.authToken.findUnique({ where: { tokenHash: this.hash(token) } });
      if (!row || row.type !== type || row.usedAt || row.expiresAt.getTime() <= Date.now()) return null;
      const n = await tx.authToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
      if (n.count !== 1) return null;
      await tx.authToken.updateMany({ where: { userId: row.userId, type, usedAt: null }, data: { usedAt: new Date() } });
      return row.userId;
    });
  }
}
