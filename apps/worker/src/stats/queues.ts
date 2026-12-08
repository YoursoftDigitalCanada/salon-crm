// Phase 15's stats queue: stats.rebuild, nightly (PLAN.md §9), on the leads/tasks pattern (one scheduler, one worker).
import { type ConnectionOptions, Queue, Worker } from "bullmq";
import type { PrismaClient } from "@salon/db";
import { STATS_QUEUE, type StatsJob } from "@salon/shared";
import { rebuildStats } from "./rebuild";

/** 03:15 UTC every night: a quiet hour for most salons (to be confirmed per region). */
export const STATS_REBUILD_CRON = "15 3 * * *";

export function startStatsWorkers(
  connection: ConnectionOptions,
  prefix: string,
  deps: { prisma: PrismaClient; tenantIds?: string[] },
  log: (m: string) => void = console.error,
) {
  const statsQueue = new Queue<StatsJob>(STATS_QUEUE, {
    connection,
    prefix,
    defaultJobOptions: { removeOnComplete: 30, removeOnFail: 30 },
  });
  const statsWorker = new Worker<StatsJob>(
    STATS_QUEUE,
    async (job) => {
      if (job.data.kind !== "rebuild")
        throw new Error(`Unknown stats job kind: ${String((job.data as { kind?: unknown }).kind)}`);
      return rebuildStats(deps.prisma, log, { tenantIds: deps.tenantIds });
    },
    { connection, prefix, concurrency: 1 },
  );
  let closing = false;
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log(`[worker] ${what}: ${String(err)}`);
  };
  statsQueue.on("error", report("stats queue"));
  statsWorker.on("error", report("stats worker"));
  statsWorker.on("failed", (_job, err) => log(`[worker] stats.rebuild failed: ${err.message}`));
  return {
    statsQueue,
    statsWorker,
    async schedule() {
      await statsQueue.upsertJobScheduler(
        "stats.rebuild",
        { pattern: STATS_REBUILD_CRON, tz: "UTC" },
        {
          name: "rebuild",
          data: { kind: "rebuild" },
          opts: { attempts: 2, backoff: { type: "fixed", delay: 300_000 } },
        },
      );
    },
    async close() {
      closing = true;
      await statsWorker.close();
      await statsQueue.close();
    },
  };
}
