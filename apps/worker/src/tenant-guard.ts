// Phase 17 review (Dev B, item 17; p17-devB-decisions.md D56): a job queued for a salon that has since been deleted
// (tenants.deleted_at set, waiting for its purge) is skipped and logged, not run: no call, push or lead for a salon its
// owner closed. Jobs without a salon (the scheduled scans) are run as before; the scans' own functions skip deleted salons.
import { type PrismaClient, withTenant } from "@salon/db";

/** True when the salon is deleted (or gone): its jobs are skipped. */
export async function tenantDeleted(prisma: PrismaClient, tenantId: string): Promise<boolean> {
  const t = await withTenant(prisma, tenantId, (tx) => tx.tenant.findUnique({ where: { id: tenantId }, select: { deletedAt: true } }));
  return !t || t.deletedAt !== null;
}

/** Wraps a job handler: a job whose data names a deleted salon is skipped ({ skipped: "tenant_deleted" }) and logged. */
export function skipDeletedTenants<J extends { id?: string; name?: string; data: unknown }, R>(
  prisma: PrismaClient,
  queue: string,
  handler: (job: J, token?: string) => Promise<R>,
  log: (m: string) => void = console.error,
): (job: J, token?: string) => Promise<R | { skipped: "tenant_deleted" }> {
  return async (job, token) => {
    const tenantId = (job.data as { tenantId?: unknown } | null)?.tenantId;
    if (typeof tenantId === "string" && (await tenantDeleted(prisma, tenantId))) {
      log(`[worker] ${queue} job ${job.name ?? ""} ${job.id ?? ""} skipped: salon ${tenantId} is deleted`);
      return { skipped: "tenant_deleted" };
    }
    return handler(job, token);
  };
}
