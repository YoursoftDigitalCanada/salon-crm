// Phase 14's worker queues: meta-leads (a Lead Ads lead to read and save, queued by the API's webhook) and tasks (the
// task-due scan, every minute). Both carry or find their salon (PLAN.md §4).
import { type ConnectionOptions, type Job, Queue, Worker } from "bullmq";
import { META_LEADS_QUEUE, type MetaLeadJob, type TaskJob, TASKS_QUEUE } from "@salon/shared";
import { ingestMetaLead, type MetaLeadDeps } from "./ingest";
import { scanTasksDue } from "./task-due";
import { skipDeletedTenants } from "../tenant-guard";

export const TASK_DUE_EVERY_MS = 60_000;

export function startLeadsWorkers(connection: ConnectionOptions, prefix: string, deps: MetaLeadDeps, log: (m: string) => void = console.error) {
  // Without the API's ENCRYPTION_KEY the Page tokens can't be read: the leads wait in the queue until it is set.
  const leadsWorker = deps.encryptionKey ? new Worker<MetaLeadJob>(META_LEADS_QUEUE, skipDeletedTenants(deps.prisma, META_LEADS_QUEUE, (job: Job<MetaLeadJob>) => ingestMetaLead({ ...deps, log }, job.data), log), { connection, prefix, concurrency: 4 }) : null;
  const tasksQueue = new Queue<TaskJob>(TASKS_QUEUE, { connection, prefix, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 100 } });
  const tasksWorker = new Worker<TaskJob>(
    TASKS_QUEUE,
    async (job) => {
      if (job.data.kind !== "task_due") throw new Error(`Unknown tasks job kind: ${String((job.data as { kind?: unknown }).kind)}`);
      return scanTasksDue(deps.prisma, new Date(), deps.publish);
    },
    { connection, prefix, concurrency: 1 },
  );
  let closing = false;
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log(`[worker] ${what}: ${String(err)}`);
  };
  leadsWorker?.on("error", report("meta-leads worker"));
  leadsWorker?.on("failed", (job, err) => log(`[worker] meta lead ${job?.data.leadgenId ?? "?"} failed (attempt ${job?.attemptsMade ?? "?"}): ${err.message}`));
  tasksQueue.on("error", report("tasks queue"));
  tasksWorker.on("error", report("tasks worker"));
  return {
    leadsWorker,
    tasksQueue,
    tasksWorker,
    async schedule() {
      await tasksQueue.upsertJobScheduler("tasks.task_due", { every: TASK_DUE_EVERY_MS }, { name: "task_due", data: { kind: "task_due" }, opts: { attempts: 1 } });
    },
    async close() {
      closing = true;
      await Promise.allSettled([leadsWorker?.close(), tasksWorker.close()]);
      await tasksQueue.close();
    },
  };
}
