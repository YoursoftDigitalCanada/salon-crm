import { Inject, Injectable, Logger } from "@nestjs/common";
import { type Prisma, type PrismaClient, type Tx, withTenant, withUser } from "@salon/db";
import { PRISMA } from "../infra/infra.module";
import { currentImpersonator } from "./impersonation-context";

export interface AuditEntry {
  tenantId: string | null;
  userId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  diff?: Prisma.InputJsonValue;
  ip?: string | null;
  /** Phase 16: the platform admin acting as `userId`. Left out: the one impersonating in the current request, if any. */
  impersonatorId?: string | null;
}

/** Append-only audit trail (PLAN.md §3 step 5). Inside a transaction when the change has one, so both commit together. */
@Injectable()
export class AuditService {
  private readonly log = new Logger("Audit");

  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  async write(tx: Tx, e: AuditEntry): Promise<void> {
    await tx.auditLog.createMany({
      data: [{ tenantId: e.tenantId, userId: e.userId, impersonatorId: e.impersonatorId === undefined ? currentImpersonator() : e.impersonatorId, action: e.action, entity: e.entity, entityId: e.entityId ?? null, diff: e.diff, ip: e.ip ?? null }],
    });
  }

  /** Standalone entry (sign-in events). Never fails the request: auditing problems are logged. */
  async record(e: AuditEntry): Promise<void> {
    try {
      if (e.tenantId) await withTenant(this.prisma, e.tenantId, (tx) => this.write(tx, e), { userId: e.userId ?? undefined });
      else if (e.userId) await withUser(this.prisma, e.userId, (tx) => this.write(tx, e));
    } catch (err) {
      this.log.error(`audit write failed for ${e.action}: ${String(err)}`);
    }
  }
}
