import { Queue, Worker, type Job, type ConnectionOptions } from "bullmq";
import { VOICE_MESSAGES_QUEUE, VOICE_QUEUE, type VoiceJob, type VoiceMessageJob } from "@salon/shared";
import { type DialDeps, dialDue } from "./voice/dial";
import { postCall, type PostCallDeps } from "./voice/post-call";
import { callClientsOfAbsentStaff, callUnansweredWaitlistOffers, escalateUnansweredReminders } from "./voice/scans";
import { skipDeletedTenants } from "./tenant-guard";

/** Queue names. Every job payload that touches tenant data must carry `tenantId` (PLAN.md §4). */
export const QUEUES = { system: "system", voice: VOICE_QUEUE } as const;

/** How often the dialler and the scans run (Phase 13). */
export const VOICE_SCHEDULES = { dial: 30_000, reminder_escalate: 5 * 60_000, staff_absence: 5 * 60_000, waitlist_call: 60_000 } as const;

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

/** What the voice jobs need (Phase 13): the database, Twilio and OpenAI (or their stand-ins). */
export type VoiceDeps = Omit<DialDeps, "log"> & Omit<PostCallDeps, "message" | "log">;

/** Runs one voice job. The scheduled ones (dial, scans) carry no salon: they find the salons with work. */
export async function handleVoiceJob(deps: VoiceDeps & { message: PostCallDeps["message"]; log?: (m: string) => void }, job: Pick<Job<VoiceJob>, "data">): Promise<unknown> {
  const d = job.data;
  switch (d.kind) {
    case "dial":
      return dialDue(deps);
    case "post_call":
      return postCall(deps, d);
    case "reminder_escalate":
      return escalateUnansweredReminders(deps.prisma, deps.now?.());
    case "staff_absence":
      return callClientsOfAbsentStaff(deps.prisma, deps.now?.());
    case "waitlist_call":
      return callUnansweredWaitlistOffers(deps.prisma, deps.now?.());
    default:
      throw new Error(`Unknown voice job kind: ${String((d as { kind?: unknown }).kind)}`);
  }
}

/** The voice queue's worker, its schedules, and the producer of messages about calls (the API sends them). */
export function startVoiceWorkers(connection: ConnectionOptions, prefix: string, deps: VoiceDeps, log: (m: string) => void = console.error) {
  const opts = { attempts: 3, backoff: { type: "exponential" as const, delay: 5_000 }, removeOnComplete: 1000, removeOnFail: 1000 };
  const voiceQueue = new Queue<VoiceJob>(QUEUES.voice, { connection, prefix, defaultJobOptions: opts });
  const messages = new Queue<VoiceMessageJob>(VOICE_MESSAGES_QUEUE, { connection, prefix, defaultJobOptions: opts });
  const message = async (job: VoiceMessageJob) => {
    // The same job id as the voice service's: one job per dedupe key (the notification log's key makes it go once).
    await messages.add("message", job, { jobId: `msg-${job.tenantId}-${job.dedupeKey}`.replace(/:/g, "_") });
  };
  // The dialler runs one at a time per worker (the salon locks make several workers safe); post-call jobs in parallel.
  // Phase 17 review: a job for a deleted salon is skipped (tenant-guard.ts).
  const voiceWorker = new Worker<VoiceJob>(QUEUES.voice, skipDeletedTenants(deps.prisma, QUEUES.voice, (job: Job<VoiceJob>) => handleVoiceJob({ ...deps, message, log }, job), log), { connection, prefix, concurrency: 4 });
  let closing = false;
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log(`[worker] ${what}: ${String(err)}`);
  };
  voiceQueue.on("error", report("voice queue"));
  messages.on("error", report("voice-messages queue"));
  voiceWorker.on("error", report("voice worker"));
  voiceWorker.on("failed", (job, err) => log(`[worker] voice ${job?.data.kind ?? "?"} failed: ${err.message}`));
  return {
    voiceQueue,
    voiceWorker,
    messages,
    async schedule() {
      for (const [kind, every] of Object.entries(VOICE_SCHEDULES) as Array<[Exclude<VoiceJob["kind"], "post_call">, number]>)
        await voiceQueue.upsertJobScheduler(`voice.${kind}`, { every }, { name: kind, data: { kind }, opts: { attempts: 1 } });
    },
    async close() {
      closing = true;
      await voiceWorker.close();
      await Promise.allSettled([voiceQueue.close(), messages.close()]);
    },
  };
}
