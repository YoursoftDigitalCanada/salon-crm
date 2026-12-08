// stats.rebuild (PLAN.md §9 "Nightly: recompute client stats and refresh materialised report views"). Each salon's
// client stats (visits, total spent, last visit) are recomputed by Phase 8's rules, touching only drifted rows
// (app_rpt_rebuild_client_stats), then the report views in schema rpt are refreshed CONCURRENTLY (app_rpt_refresh),
// so the reports keep answering while it runs. Both are SECURITY DEFINER functions owned by app_admin.
//
// Phase 15 review: a salon is rebuilt only from inside its own tenant scope (the function refuses any other salon),
// and a refresh already running elsewhere makes this one a no-op ("skipped"); a failed refresh is recorded in
// rpt.refreshes by the function and logged here.
import type { DbOptions, PrismaClient } from "@salon/db";

export interface StatsRebuildResult {
  tenants: number;
  clientsFixed: number;
  failed: number;
  /** The view's last good build (this run's when it refreshed). */
  refreshedAt: string;
  /** What this run's refresh did: ok, skipped (another refresh was running) or failed (logged, recorded). */
  refresh: "ok" | "skipped" | "failed";
}

export interface StatsRebuildOptions {
  /** Only these salons (tests); every live salon when left out. */
  tenantIds?: string[];
}

/**
 * The stats pool: a small one of its own, with a long query timeout (a refresh or a big salon's rebuild can outlast
 * the 5 s the other pools allow). main.ts and the tests both build it from here.
 */
export function statsPrismaOptions(url: string): DbOptions {
  return { url, poolMax: 2, queryTimeoutMs: 600_000, applicationName: "salon-crm-stats" };
}

type Refresh = { status: "ok" | "skipped" | "failed"; at?: string; error?: string };

export async function rebuildStats(
  prisma: PrismaClient,
  log: (m: string) => void = console.error,
  o: StatsRebuildOptions = {},
): Promise<StatsRebuildResult> {
  const live = await prisma.$queryRaw<
    Array<{ tenant_id: string }>
  >`SELECT tenant_id FROM app_rpt_tenants()`;
  const tenants = o.tenantIds ? live.filter((t) => o.tenantIds!.includes(t.tenant_id)) : live;
  let clientsFixed = 0;
  let failed = 0;
  for (const t of tenants) {
    try {
      // In the salon's own tenant scope, as withTenant sets it (app.tenant_id, transaction-local), but in one
      // statement: its own transaction, so a long rebuild isn't cut off by an interactive transaction's timeout.
      const [r] = await prisma.$queryRaw<Array<{ n: number }>>`
        WITH scope AS MATERIALIZED (SELECT set_config('app.tenant_id', ${t.tenant_id}, true) AS t)
        SELECT app_rpt_rebuild_client_stats(${t.tenant_id}::uuid) AS n FROM scope`;
      clientsFixed += Number(r?.n ?? 0);
    } catch (err) {
      // One salon's failure doesn't stop the others; the views are still refreshed.
      failed += 1;
      log(`[worker] stats.rebuild: client stats of ${t.tenant_id}: ${String(err)}`);
    }
  }
  const [done] = await prisma.$queryRaw<Array<{ r: Refresh }>>`SELECT app_rpt_refresh() AS r`;
  const refresh = done!.r;
  if (refresh.status === "failed")
    log(
      `[worker] stats.rebuild: refresh of rpt.client_visits failed: ${refresh.error ?? "unknown error"}`,
    );
  let refreshedAt = refresh.status === "ok" ? refresh.at : undefined;
  if (!refreshedAt) {
    const [last] = await prisma.$queryRaw<
      Array<{ at: Date | null }>
    >`SELECT app_rpt_refreshed_at('client_visits') AS at`;
    refreshedAt =
      last?.at && Number.isFinite(last.at.getTime())
        ? last.at.toISOString()
        : new Date(0).toISOString();
  }
  return {
    tenants: tenants.length,
    clientsFixed,
    failed,
    refreshedAt: new Date(refreshedAt).toISOString(),
    refresh: refresh.status,
  };
}
