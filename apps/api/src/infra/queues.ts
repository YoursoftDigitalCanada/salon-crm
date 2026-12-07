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
export function openQueue<T>(env: Pick<Env, "REDIS_URL" | "QUEUE_PREFIX">, name: string, handler: (data: T) => Promise<void>, log: Logger): OpenQueue<T> {
  const connection = connectionFromUrl(env.REDIS_URL);
  const queue = new Queue<T>(name, { connection, prefix: env.QUEUE_PREFIX, defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 } });
  const worker = new Worker<T>(name, (job) => handler(job.data), { connection, prefix: env.QUEUE_PREFIX, concurrency: 1 });
  worker.on("error", (err) => log.error(`${name} worker: ${String(err)}`));
  return {
    queue,
    worker,
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
