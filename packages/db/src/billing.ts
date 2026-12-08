// Phase 16 (Dev A): plan limits and usage (SQL app_plan_usage in migration 20261211000100_saas_billing), shared by
// the API, the voice service and the worker so every place that spends an allowance counts it the same way.
import type { PrismaClient } from "../generated/client";
import type { Tx } from "./tenant";

export type UsageMetric = "staff" | "branches" | "aiMinutes" | "sms" | "whatsapp" | "phoneNumbers";

export interface MetricUsage {
  metric: UsageMetric;
  used: number;
  /** The plan's allowance (× branches on a per-location plan) + packs bought; null = unlimited. */
  included: number | null;
  /** Where the action is refused; null = never (unlimited, or extra units are billed instead). */
  hardLimit: number | null;
  /** Price per unit over the allowance when the plan bills extras instead of refusing. */
  extraPrice: number | null;
  packSize: number | null;
  packs: number;
}

const n = (v: bigint | number | string | null): number | null => (v === null ? null : Number(v));

/** Every metric for one salon, inside its transaction (RLS: another salon's id gives nothing). */
export async function planUsage(tx: Tx | PrismaClient, tenantId: string, now = new Date()): Promise<MetricUsage[]> {
  const rows = await tx.$queryRaw<
    { metric: UsageMetric; used: bigint; included: bigint | null; hard_limit: bigint | null; extra_price: string | null; pack_size: number | null; packs: number }[]
  >`SELECT metric, used, included, hard_limit, extra_price::text, pack_size, packs FROM app_plan_usage(${tenantId}::uuid, ${now})`;
  return rows.map((r) => ({
    metric: r.metric,
    used: Number(r.used),
    included: n(r.included),
    hardLimit: n(r.hard_limit),
    extraPrice: n(r.extra_price),
    packSize: r.pack_size,
    packs: r.packs,
  }));
}

export interface LimitCheck {
  ok: boolean;
  metric: UsageMetric;
  used: number;
  limit: number | null;
}

/**
 * May the salon add `adding` more of a metric now? Takes a transaction-scoped lock per salon and metric first, so two
 * requests at once can't both take the last place.
 */
export async function checkPlanLimit(tx: Tx, tenantId: string, metric: UsageMetric, adding = 1, now = new Date()): Promise<LimitCheck> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:plan-limit:${metric}`}, 0))`;
  const m = (await planUsage(tx, tenantId, now)).find((u) => u.metric === metric);
  if (!m || m.hardLimit === null) return { ok: true, metric, used: m?.used ?? 0, limit: null };
  return { ok: m.used + adding <= m.hardLimit, metric, used: m.used, limit: m.hardLimit };
}

/** A billing webhook's salon, by the provider's customer id, else its subscription id (never by metadata alone). */
export async function tenantByBillingRef(prisma: PrismaClient, provider: string, customerId: string | null, subscriptionId: string | null): Promise<string | null> {
  if (!customerId && !subscriptionId) return null;
  const r = await prisma.$queryRaw<{ id: string | null }[]>`SELECT app_tenant_by_billing_ref(${provider}, ${customerId}, ${subscriptionId}) AS id`;
  return r[0]?.id ?? null;
}
