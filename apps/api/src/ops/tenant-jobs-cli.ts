// Phase 17 review (Dev B; p17-devB-decisions.md D50-D56): the tenant jobs runner, the `tenant-worker` compose service
// (the API image, so storage is the API's own StorageModule and billing the API's own provider adapters):
//   node dist/ops/tenant-jobs-cli.js run              salon data exports, salon purges and the daily sweep, until stopped;
//                                                     health and metrics on TENANT_JOBS_HEALTH_PORT (private network)
//   node dist/ops/tenant-jobs-cli.js purge <tenantId> purge one deleted salon now, if its restore window is over
//   node dist/ops/tenant-jobs-cli.js sweep            the daily sweep now (overdue purges, old exports, old invoices)
// It logs in as the worker (DATABASE_WORKER_URL, role app_worker): the sweep's and the purge's cross-salon steps need it.
import "reflect-metadata";
import { createPrisma } from "@salon/db";
import { captureError, flushSentry, holdDefaultMetrics, initSentry, metricsGauge, postgresCheck, redisCheck, startHealthServer } from "@salon/server-kit";
import { REALTIME_RELAY_CHANNEL } from "@salon/shared";
import { Redis } from "ioredis";
import { assertProductionStorage, type Env, readEnv } from "../env";
import { connectionFromUrl } from "../infra/queues";
import { RazorpayBilling, StripeBilling } from "../modules/billing/providers";
import { openStorage } from "./backup-cli";
import { startTenantJobWorkers, TenantJobs } from "./tenant-jobs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ends a platform subscription at its provider, as BillingService.cancelForPurge does in the API. Live: the same Stripe
 * and Razorpay adapters, from the same settings. Fake mode (development) has no provider: nothing to end, logged.
 */
export function subscriptionCanceller(env: Env, log: (m: string) => void) {
  if (env.BILLING_MODE === "fake") {
    return async (provider: string, id: string) => log(`[tenant-jobs] fake billing: subscription ${provider} ${id} treated as ended`);
  }
  const adapters = {
    stripe: new StripeBilling({ secretKey: env.BILLING_STRIPE_SECRET_KEY ?? "", webhookSecret: env.BILLING_STRIPE_WEBHOOK_SECRET ?? "" }),
    razorpay: new RazorpayBilling({ keyId: env.BILLING_RAZORPAY_KEY_ID ?? "", keySecret: env.BILLING_RAZORPAY_KEY_SECRET ?? "", webhookSecret: env.BILLING_RAZORPAY_WEBHOOK_SECRET ?? "" }),
  };
  return async (provider: string, id: string) => {
    if (provider !== "stripe" && provider !== "razorpay") throw new Error(`unknown billing provider ${provider}`);
    await adapters[provider].cancelNow(id);
  };
}

async function main() {
  const cmd = process.argv[2] ?? "";
  const arg = process.argv[3];
  if (!["run", "purge", "sweep"].includes(cmd) || (cmd === "purge" && !UUID.test(arg ?? ""))) {
    console.error("usage: tenant-jobs-cli.js run | purge <tenantId> | sweep");
    process.exit(2);
  }
  const env = readEnv();
  const release = process.env.RELEASE ?? process.env.npm_package_version ?? "dev";
  initSentry({ dsn: env.SENTRY_DSN, service: "tenant-worker", environment: env.SENTRY_ENVIRONMENT, release });
  assertProductionStorage(env);
  const workerUrl = env.DATABASE_WORKER_URL;
  if (!workerUrl && env.NODE_ENV === "production") {
    console.error("[tenant-jobs] DATABASE_WORKER_URL is required (the worker's login, role app_worker)");
    process.exit(1);
  }
  const log = { log: (m: string) => console.log(m), warn: (m: string) => console.warn(m), error: (m: string) => console.error(m) };
  const prisma = createPrisma({ url: env.DATABASE_URL, poolMax: 3, applicationName: "salon-tenant-jobs" });
  const bulk = createPrisma({ url: workerUrl ?? env.DATABASE_URL, queryTimeoutMs: 300_000, poolMax: 2, applicationName: "salon-tenant-jobs-bulk" });
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 3 });
  redis.on("error", (err) => console.error(`[tenant-jobs] redis: ${String(err)}`));
  const { storage, close: closeStorage } = await openStorage(env);
  const jobs = new TenantJobs({
    prisma,
    bulk,
    storage,
    purgeDays: env.TENANT_PURGE_DAYS,
    encryptionKey: env.ENCRYPTION_KEY,
    googleRevokeUrl: env.GOOGLE_REVOKE_URL,
    cancelSubscription: subscriptionCanceller(env, console.log),
    // The dashboards hear it through the API (the realtime relay, as the worker's own changes).
    publish: async (tenantId, event, payload) => void (await redis.publish(`${env.QUEUE_PREFIX}:${REALTIME_RELAY_CHANNEL}`, JSON.stringify({ tenantId, event, payload }))),
    log,
  });
  const shutdown = async () => {
    await closeStorage().catch(() => undefined);
    await Promise.allSettled([prisma.$disconnect(), bulk.$disconnect()]);
    redis.disconnect();
    await flushSentry();
  };

  if (cmd !== "run") {
    try {
      if (cmd === "purge") {
        const r = await jobs.purge(arg!);
        console.log(r.purged ? `[tenant-jobs] salon ${arg} purged (${r.files} files)` : `[tenant-jobs] salon ${arg} not purged: not deleted, already gone, or its restore window isn't over`);
      } else console.log(`[tenant-jobs] sweep: ${JSON.stringify(await jobs.sweep())}`);
    } catch (err) {
      console.error(`[tenant-jobs] ${cmd} failed: ${err instanceof Error ? err.message : String(err)}`);
      captureError(err, { job: `tenant.${cmd}` });
      process.exitCode = 1;
    } finally {
      await shutdown();
    }
    return;
  }

  // Salons past their purge by more than a day (alert TenantPurgeOverdue, infra/prometheus/alerts.yml).
  const overdue = metricsGauge({ name: "salon_tenants_purge_overdue", help: "Deleted salons more than a day past their purge date and still not purged" });
  const holdMetrics = holdDefaultMetrics("tenant-worker");
  const w = startTenantJobWorkers(connectionFromUrl(env.REDIS_URL), env.QUEUE_PREFIX, jobs, { maintenance: true, onOverdue: (n) => overdue.set(n), log: console.error });
  await w.ready;
  overdue.set(await jobs.overdueCount().catch(() => 0));
  const port = Number(process.env.TENANT_JOBS_HEALTH_PORT ?? 4300);
  const health = await startHealthServer({
    service: "tenant-worker",
    port,
    version: release,
    checks: { postgres: postgresCheck(workerUrl ?? env.DATABASE_URL), redis: redisCheck(env.REDIS_URL) },
  });
  console.log(`[tenant-jobs] running (exports, purges, daily sweep); health on :${port}`);
  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[tenant-jobs] ${sig}: finishing the current job, then stopping`);
    await w.close();
    await new Promise<void>((r) => health.close(() => r()));
    holdMetrics();
    await shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

if (require.main === module)
  void main().catch((err: unknown) => {
    console.error(`[tenant-jobs] ${err instanceof Error ? err.stack : String(err)}`);
    process.exit(1);
  });
