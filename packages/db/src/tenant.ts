import type { Prisma, PrismaClient } from "../generated/client";

export type Tx = Prisma.TransactionClient;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidTenantError extends Error {
  constructor(value: unknown) {
    super(`invalid tenant id: ${JSON.stringify(value)}`);
    this.name = "InvalidTenantError";
  }
}

export function assertTenantId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !UUID_RE.test(value)) throw new InvalidTenantError(value);
}

export interface TenantTxOptions {
  /** Signed-in user; lets RLS show the user's own memberships in other salons. */
  userId?: string;
  timeout?: number;
  maxWait?: number;
  isolationLevel?: Prisma.TransactionIsolationLevel;
}

/**
 * Run `fn` in one transaction scoped to a tenant. Row-level security in Postgres limits every query
 * to that tenant's rows, so a missing `where: { tenantId }` can never leak data (PLAN.md §4).
 * The setting is transaction-local (`set_config(..., true)`), so pooled connections never carry it over.
 */
export async function withTenant<T>(
  prisma: PrismaClient,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
  opts: TenantTxOptions = {},
): Promise<T> {
  assertTenantId(tenantId);
  if (opts.userId !== undefined) assertTenantId(opts.userId);
  const userId = opts.userId ?? "";
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`;
      return fn(tx);
    },
    { timeout: opts.timeout ?? 15_000, maxWait: opts.maxWait ?? 5_000, isolationLevel: opts.isolationLevel },
  );
}

/** A transaction with only a user context: no tenant rows are visible, but the user's own memberships are. */
export async function withUser<T>(prisma: PrismaClient, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  assertTenantId(userId);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.user_id', ${userId}, true)`;
    return fn(tx);
  });
}

/** Small object wrapper so services can take one dependency: `db.tenant(tid, tx => ...)`. */
export class TenantDb {
  constructor(readonly prisma: PrismaClient) {}

  tenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>, opts?: TenantTxOptions): Promise<T> {
    return withTenant(this.prisma, tenantId, fn, opts);
  }

  /** Gap-free per-tenant counter (booking refs, receipt numbers). Must run inside `tenant()`. */
  static async nextCounter(tx: Tx, key: string): Promise<bigint> {
    const rows = await tx.$queryRaw<{ v: bigint }[]>`SELECT app_next_counter(${key}) AS v`;
    const v = rows[0]?.v;
    if (v === undefined) throw new Error(`counter ${key} returned nothing`);
    return BigInt(v);
  }

  /** Next GST invoice number for a POS device and financial year, e.g. "BLR1-000042". null if the series does not exist. */
  static async nextInvoiceNo(tx: Tx, deviceId: string, fy: string): Promise<string | null> {
    const rows = await tx.$queryRaw<{ v: string | null }[]>`SELECT app_next_invoice_no(${deviceId}::uuid, ${fy}) AS v`;
    return rows[0]?.v ?? null;
  }
}
