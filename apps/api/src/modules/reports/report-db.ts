// A report's transaction (Phase 15): the salon's RLS scope exactly as withTenant sets it (app.tenant_id / app.user_id,
// transaction-local, as app_user), on the reports client (infra REPORTS_DB: node-pg query_timeout 30 s instead of the
// main pool's 5 s), with a 30 s statement budget. Used by ReportsService and the insights services (dashboard, calls,
// WhatsApp).
import type { TenantDb, Tx } from "@salon/db";
import type { TenantAuth } from "../../common/auth-context";

/** Each report statement's budget (server side); the reports client's own query_timeout is the same 30 s. */
export const REPORT_STATEMENT_TIMEOUT = "30s";
/** The whole report transaction may run a few statements: Prisma's interactive-transaction limit. */
export const REPORT_TX_TIMEOUT_MS = 60_000;

export function reportTx<T>(
  db: TenantDb,
  a: Pick<TenantAuth, "tenantId" | "userId">,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.tenant(
    a.tenantId,
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${REPORT_STATEMENT_TIMEOUT}'`);
      return fn(tx);
    },
    { userId: a.userId, timeout: REPORT_TX_TIMEOUT_MS },
  );
}
