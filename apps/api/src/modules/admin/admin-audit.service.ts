// Phase 16 (Dev B): every super-admin action is audited (PLAN.md §4 "every action is audited"): who (the platform
// admin), what (the action and the route), which salon, and for changes the before and after. Written through the
// platform connection, so a row about a salon is kept even though the admin is no member of it.
import { Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@salon/db";
import { PlatformDb } from "./platform-db";

export interface AdminAuditEntry {
  adminId: string;
  /** e.g. admin.tenant.flags_changed; reads are admin.viewed (with the route in diff). */
  action: string;
  entity: string;
  entityId?: string | null;
  /**
   * The salon the action changed (audit_logs.tenant_id: the salon's own audit trail shows it too). Reads keep
   * tenant_id empty and name the salon in entity/entityId, so a salon's activity feed doesn't fill with page views.
   */
  tenantId?: string | null;
  diff?: Prisma.InputJsonValue;
  ip?: string | null;
}

@Injectable()
export class AdminAuditService {
  private readonly log = new Logger("AdminAudit");

  constructor(private readonly platform: PlatformDb) {}

  /** In the change's own transaction when the platform role made the change (announcements, impersonation). */
  async write(e: AdminAuditEntry, tx?: Prisma.TransactionClient): Promise<void> {
    const db = tx ?? this.platform.db;
    await db.auditLog.createMany({
      data: [{ tenantId: e.tenantId ?? null, userId: e.adminId, action: e.action, entity: e.entity, entityId: e.entityId ?? null, diff: e.diff, ip: e.ip ?? null }],
    });
  }

  /** A read: never fails the request (logged instead). */
  async read(e: AdminAuditEntry): Promise<void> {
    try {
      await this.write({ ...e, tenantId: null });
    } catch (err) {
      this.log.error(`admin read audit failed for ${e.action}: ${String(err)}`);
    }
  }
}
