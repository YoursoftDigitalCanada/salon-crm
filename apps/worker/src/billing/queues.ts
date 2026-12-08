// Phase 16's billing queue: billing.dunning, hourly (PLAN.md §9), on the stats/leads pattern (one scheduler, one worker).
import { type ConnectionOptions, Queue, Worker } from "bullmq";
import { BILLING_QUEUE, BILLING_SYNC_QUEUE, type BillingJob, type BillingSyncJob } from "@salon/shared";
import { type DunningDeps, runDunning } from "./dunning";

/** Minute 7 of every hour (UTC): trial ends and grace periods are counted in days, so an hour late is fine. */
export const BILLING_DUNNING_CRON = "7 * * * *";

export function startBillingWorkers(connection: ConnectionOptions, prefix: string, deps: DunningDeps, log: (m: string) => void = console.error) {
  const billingQueue = new Queue<BillingJob>(BILLING_QUEUE, { connection, prefix, defaultJobOptions: { removeOnComplete: 30, removeOnFail: 30 } });
  // Review item 17: the API pushes the quantities (it holds the provider keys); this run only asks it to, once an hour
  // at most per salon (the job id).
  const syncQueue = new Queue<BillingSyncJob>(BILLING_SYNC_QUEUE, { connection, prefix, defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 } });
  const resync = async (tenantId: string) => {
    await syncQueue.add("sync", { tenantId }, { jobId: `billing-sync-${tenantId}-${Math.floor(Date.now() / 3_600_000)}` });
  };
  deps = { resync, ...deps };
  const billingWorker = new Worker<BillingJob>(
    BILLING_QUEUE,
    async (job) => {
      if (job.data.kind !== "dunning") throw new Error(`Unknown billing job kind: ${String((job.data as { kind?: unknown }).kind)}`);
      return runDunning(deps, job.data.at ? new Date(job.data.at) : new Date(), log);
    },
    { connection, prefix, concurrency: 1 },
  );
  let closing = false;
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log(`[worker] ${what}: ${String(err)}`);
  };
  billingQueue.on("error", report("billing queue"));
  syncQueue.on("error", report("billing sync queue"));
  billingWorker.on("error", report("billing worker"));
  billingWorker.on("failed", (_job, err) => log(`[worker] billing.dunning failed: ${err.message}`));
  return {
    billingQueue,
    billingWorker,
    async schedule() {
      await billingQueue.upsertJobScheduler("billing.dunning", { pattern: BILLING_DUNNING_CRON, tz: "UTC" }, { name: "dunning", data: { kind: "dunning" }, opts: { attempts: 2, backoff: { type: "fixed", delay: 300_000 } } });
    },
    async close() {
      closing = true;
      await billingWorker.close();
      await billingQueue.close();
      await syncQueue.close();
    },
  };
}
