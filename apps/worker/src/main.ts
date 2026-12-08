import { fakeCallAi } from "@salon/ai-tools";
import { createPrisma } from "@salon/db";
import { EnvError } from "@salon/server-kit";
import { readWorkerEnv } from "./env";
import { connectionFromUrl, startVoiceWorkers, startWorkers } from "./queues";
import { fakeTwilioCalls } from "./voice/dial";

async function main() {
  const env = readWorkerEnv();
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
  console.log("worker started");
  const stop = async () => {
    await Promise.allSettled([voice.close(), workers.close()]);
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  console.error(err instanceof EnvError ? err.message : err);
  process.exit(1);
});
