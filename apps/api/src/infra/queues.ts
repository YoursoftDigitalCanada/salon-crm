import type { Logger } from "@nestjs/common";
import { type ConnectionOptions, Queue, Worker } from "bullmq";
import type { Env } from "../env";

/**
 * BullMQ connection settings from a redis:// URL (the same function as apps/worker/src/queues.ts).
 * maxRetriesPerRequest must be null for a BullMQ worker's blocking reads.
 */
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

export interface OpenQueue<T> {
  queue: Queue<T>;
  worker: Worker<T>;
  close(): Promise<void>;
}

/**
 * A queue plus the worker that runs it in this process, one job at a time. Jobs are tried once: a job that fails marks
 * its own row failed, and a stalled one is picked up again by the next worker.
 */
export function openQueue<T>(
  env: Pick<Env, "REDIS_URL" | "QUEUE_PREFIX">,
  name: string,
  handler: (data: T) => Promise<void>,
  log: Logger,
): OpenQueue<T> {
  const connection = connectionFromUrl(env.REDIS_URL);
  const queue = new Queue<T>(name, {
    connection,
    prefix: env.QUEUE_PREFIX,
    defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 },
  });
  const worker = new Worker<T>(name, (job) => handler(job.data), {
    connection,
    prefix: env.QUEUE_PREFIX,
    concurrency: 1,
  });
  let closing = false;
  // Both emit "error" for connection problems; an EventEmitter with no listener turns that into a crash. Closing while
  // the connection is still being opened (a short-lived process or test) reports "Connection is closed": expected then.
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log.error(`${name} ${what}: ${String(err)}`);
  };
  worker.on("error", report("worker"));
  queue.on("error", report("queue"));
  return {
    queue,
    worker,
    async close() {
      closing = true;
      // Closing a connection that is still being opened makes ioredis throw "Connection is closed" from a socket
      // callback, past every listener; a harness that opens and shuts at once hit that. Let both finish opening first.
      await Promise.allSettled([worker.waitUntilReady(), queue.waitUntilReady()]);
      await worker.close();
      await queue.close();
    },
  };
}
