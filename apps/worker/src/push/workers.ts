// The `push` queue's worker (Phase 14): push.send fans out to one push.deliver per device; deliveries are tried again
// with backoff (pushBackoff) when the push service is busy or down.
import { PUSH_QUEUE, type PushJob } from "@salon/shared";
import { type ConnectionOptions, Queue, Worker } from "bullmq";
import { DELIVER_ATTEMPTS, handlePushJob, type PushDeps, pushBackoff } from "./push";

export function startPushWorkers(
  connection: ConnectionOptions,
  prefix: string,
  deps: Omit<PushDeps, "enqueue">,
  log: (m: string) => void = console.error,
  /** The wait before a device is tried again (tests shorten it). */
  backoff: (attemptsMade: number, err: Error | undefined) => number = pushBackoff,
) {
  const queue = new Queue<PushJob>(PUSH_QUEUE, { connection, prefix, defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 1000 } });
  const enqueue: PushDeps["enqueue"] = async (job, jobId) => {
    await queue.add("deliver", job, { jobId, attempts: DELIVER_ATTEMPTS, backoff: { type: "push" } });
  };
  const worker = new Worker<PushJob>(PUSH_QUEUE, (job) => handlePushJob({ ...deps, enqueue, log }, job), {
    connection,
    prefix,
    concurrency: 8,
    settings: { backoffStrategy: (attemptsMade, _type, err) => backoff(attemptsMade, err) },
  });
  let closing = false;
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log(`[worker] ${what}: ${String(err)}`);
  };
  queue.on("error", report("push queue"));
  worker.on("error", report("push worker"));
  worker.on("failed", (job, err) => log(`[worker] push ${job?.data.kind ?? "?"} failed (try ${job?.attemptsMade ?? "?"}): ${err.message}`));
  return {
    queue,
    worker,
    async close() {
      closing = true;
      await worker.close();
      await queue.close();
    },
  };
}
