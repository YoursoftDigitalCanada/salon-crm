import { Inject, Injectable } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { effectivePermissions, type Permission, type PermissionOverrides, type Role } from "@salon/shared";
import type { Redis } from "ioredis";
import { PRISMA, REDIS } from "../infra/infra.module";

export interface CachedMembership {
  membershipId: string;
  role: Role;
  perms: Permission[];
  status: "active" | "disabled";
  staffId: string | null;
  tenantStatus: string;
  tenantDeleted: boolean;
  modules: string[];
}

const TTL_S = 60;

/** Membership + tenant status, cached 60 s in Redis (PLAN.md §3 request lifecycle). Invalidate on every change. */
@Injectable()
export class MembershipCache {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private key(tenantId: string, userId: string): string {
    return `mc:${tenantId}:${userId}`;
  }

  async get(tenantId: string, userId: string): Promise<CachedMembership | null> {
    const hit = await this.redis.get(this.key(tenantId, userId));
    if (hit) return hit === "none" ? null : (JSON.parse(hit) as CachedMembership);
    const m = await this.load(tenantId, userId);
    await this.redis.set(this.key(tenantId, userId), m ? JSON.stringify(m) : "none", "EX", TTL_S);
    return m;
  }

  async load(tenantId: string, userId: string): Promise<CachedMembership | null> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const m = await tx.membership.findUnique({ where: { tenantId_userId: { tenantId, userId } } });
      if (!m) return null;
      const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true, deletedAt: true, enabledModules: true } });
      if (!t) return null;
      return {
        membershipId: m.id,
        role: m.role,
        perms: effectivePermissions(m.role, m.permissions as PermissionOverrides),
        status: m.status,
        staffId: m.staffId,
        tenantStatus: t.status,
        tenantDeleted: t.deletedAt !== null,
        modules: t.enabledModules,
      };
    });
  }

  async invalidate(tenantId: string, userId?: string): Promise<void> {
    if (userId) {
      await this.redis.del(this.key(tenantId, userId));
      return;
    }
    // Whole salon (status or modules changed).
    const keys = await this.redis.keys(`mc:${tenantId}:*`);
    if (keys.length) await this.redis.del(...keys);
  }
}
