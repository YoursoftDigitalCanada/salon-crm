import { Queue, Worker, type Job, type ConnectionOptions } from "bullmq";

/** Queue names. Every job payload that touches tenant data must carry `tenantId` (PLAN.md §4). */
export const QUEUES = { system: "system" } as const;

export type SystemJob = { kind: "heartbeat"; at: string };

export function connectionFromUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.protocol === "rediss:" ? { tls: {} } : {}),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    maxRetriesPerRequest: null,
  };
}

/** Pure handler, easy to unit test. */
export async function handleSystemJob(
  job: Pick<Job<SystemJob>, "data">,
): Promise<{ ok: true; kind: string }> {
  if (job.data.kind !== "heartbeat")
    throw new Error(`Unknown system job kind: ${String((job.data as { kind?: unknown }).kind)}`);
  return { ok: true, kind: job.data.kind };
}

export function startWorkers(connection: ConnectionOptions, prefix = "salon") {
  const systemQueue = new Queue<SystemJob>(QUEUES.system, { connection, prefix });
  const systemWorker = new Worker<SystemJob>(QUEUES.system, handleSystemJob, {
    connection,
    prefix,
    concurrency: 1,
  });
  let closing = false;
  // An "error" event with no listener would crash the process; a Redis blip should only be logged.
  // Closing while the connection is still opening reports "Connection is closed": expected then.
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    console.error(`[worker] ${QUEUES.system} ${what}: ${String(err)}`);
  };
  systemQueue.on("error", report("queue"));
  systemWorker.on("error", report("worker"));
  return {
    systemQueue,
    systemWorker,
    async close() {
      closing = true;
      await systemWorker.close();
      await systemQueue.close();
    },
  };
}
