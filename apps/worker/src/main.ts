import { fakeCallAi } from "@salon/ai-tools";
import { createPrisma } from "@salon/db";
import { EnvError, flushSentry, initSentry, postgresCheck, redisCheck } from "@salon/server-kit";
import { readWorkerEnv } from "./env";
import { connectionFromUrl, startVoiceWorkers, startWorkers } from "./queues";
import { fakeTwilioCalls } from "./voice/dial";
import { fakePushTransport, webPushTransport } from "./push/push";
import { startPushWorkers } from "./push/workers";
import { REALTIME_RELAY_CHANNEL } from "@salon/shared";
import { Redis } from "ioredis";
import { fakeMetaLeadsRead } from "./leads/fake-graph";
import { startLeadsWorkers } from "./leads/queues";
import { backfillLeadPhones } from "./leads/backfill";
import { startStatsWorkers } from "./stats/queues";
import { statsPrismaOptions } from "./stats/rebuild";
import { startBillingWorkers } from "./billing/queues";
import { mailSender } from "./billing/mail";
import { startHealthServer } from "./health";

async function main() {
  const env = readWorkerEnv();
  // Phase 17: Sentry (when SENTRY_DSN is set) gets every console.error, which is where each failed job is reported.
  initSentry({ dsn: env.SENTRY_DSN, service: "worker", environment: env.SENTRY_ENVIRONMENT, release: process.env.RELEASE ?? process.env.npm_package_version, captureConsoleErrors: true });
  const connection = connectionFromUrl(env.REDIS_URL);
  const workers = startWorkers(connection, env.QUEUE_PREFIX);
  await workers.systemQueue.upsertJobScheduler("heartbeat", { every: 60_000 }, { name: "heartbeat", data: { kind: "heartbeat", at: "" } });
  // Phase 13: the voice jobs (voice.dial, voice.post_call and the scans that queue calls).
  const prisma = createPrisma({ url: env.DATABASE_URL, poolMax: 10 });
  const liveFetch = (url: string, init?: Parameters<typeof fetch>[1]) => fetch(url, init);
  const voice = startVoiceWorkers(connection, env.QUEUE_PREFIX, {
    prisma,
    env,
    fetch: env.CHANNELS_MODE === "fake" ? fakeTwilioCalls() : liveFetch,
    ai: env.AI_MODE === "fake" ? { fetch: fakeCallAi(), apiKey: "fake", model: "fake-model" } : { fetch: liveFetch, apiKey: env.OPENAI_API_KEY ?? "", model: env.OPENAI_MODEL, timeoutMs: env.OPENAI_TIMEOUT_MS },
  });
  await voice.schedule();
  // Phase 14: web push (push.send / push.deliver).
  const vapid = env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT ? { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY } : null;
  if (env.CHANNELS_MODE === "live" && !vapid) console.warn("web push is off: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are not all set");
  const push = startPushWorkers(connection, env.QUEUE_PREFIX, {
    prisma,
    transport: env.CHANNELS_MODE === "fake" ? fakePushTransport(vapid, (r) => console.log(`[push:fake] ${r.endpoint} ${r.payload}`)) : vapid ? webPushTransport(vapid) : null,
  });
  // Phase 14 (Dev A): Lead Ads leads (meta-leads) and the task-due scan (tasks); the dashboards hear through the API.
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
  redis.on("error", (err: Error) => console.error(`[worker] redis: ${err.message}`));
  if (!env.ENCRYPTION_KEY) console.warn("Lead Ads leads are not read: ENCRYPTION_KEY is not set");
  const leads = startLeadsWorkers(connection, env.QUEUE_PREFIX, {
    prisma,
    encryptionKey: env.ENCRYPTION_KEY ?? "",
    fetch: env.CHANNELS_MODE === "fake" ? fakeMetaLeadsRead(redis) : (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }),
    publish: async (m) => void (await redis.publish(`${env.QUEUE_PREFIX}:${REALTIME_RELAY_CHANNEL}`, JSON.stringify(m))),
  });
  await leads.schedule();
  // Phase 15 (Dev A): stats.rebuild, nightly; its own small pool, as a refresh can outlast the 5 s query timeout.
  const statsPrisma = createPrisma(statsPrismaOptions(env.DATABASE_URL));
  const stats = startStatsWorkers(connection, env.QUEUE_PREFIX, { prisma: statsPrisma });
  await stats.schedule();
  // Phase 16 (Dev A): billing.dunning, hourly (trial end, grace, read-only, suspension, the emails, usage counters).
  const billing = startBillingWorkers(connection, env.QUEUE_PREFIX, {
    prisma,
    redis,
    sendMail: mailSender(env, redis),
    publish: async (m) => void (await redis.publish(`${env.QUEUE_PREFIX}:${REALTIME_RELAY_CHANNEL}`, JSON.stringify(m))),
    appName: env.APP_NAME,
    webUrl: env.WEB_URL,
  });
  await billing.schedule();
  // Phase 14 review: leads saved before phone_e164 was filled from the salon's country (one-time, idempotent).
  void backfillLeadPhones(prisma)
    .then((r) => r.filled && console.log(`[worker] lead phones backfilled: ${r.filled} of ${r.scanned}`))
    .catch((err: unknown) => console.error(`[worker] lead phone backfill: ${String(err)}`));
  // Phase 17: health, readiness and metrics on the private network (infra/docker-compose.prod.yml checks /ready).
  const health = env.WORKER_HEALTH_PORT
    ? await startHealthServer({ port: env.WORKER_HEALTH_PORT, version: process.env.npm_package_version ?? "0.1.0", checks: { postgres: postgresCheck(env.DATABASE_URL), redis: redisCheck(env.REDIS_URL) } })
    : null;
  console.log("worker started");
  const stop = async () => {
    health?.close();
    await Promise.allSettled([voice.close(), push.close(), leads.close(), stats.close(), billing.close(), workers.close()]);
    redis.disconnect();
    await Promise.allSettled([prisma.$disconnect(), statsPrisma.$disconnect(), flushSentry()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  console.error(err instanceof EnvError ? err.message : err);
  process.exit(1);
});
