import { baseEnvSchema, EnvError, loadEnv } from "@salon/server-kit";
import { connectionFromUrl, startWorkers } from "./queues";

async function main() {
  const env = loadEnv(baseEnvSchema);
  const workers = startWorkers(connectionFromUrl(env.REDIS_URL));
  await workers.systemQueue.upsertJobScheduler("heartbeat", { every: 60_000 }, { name: "heartbeat", data: { kind: "heartbeat", at: "" } });
  console.log("worker started");
  const stop = async () => {
    await workers.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  console.error(err instanceof EnvError ? err.message : err);
  process.exit(1);
});
