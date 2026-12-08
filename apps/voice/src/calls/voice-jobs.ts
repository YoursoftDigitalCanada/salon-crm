// Phase 13: what the voice service hands on when a call needs more than the call itself (PLAN.md §9): the worker's
// post-call pipeline (voice.post_call) and the API's messages about calls ("sorry we missed you", voicemail follow-up).
// Both are BullMQ queues on the shared Redis, under the API's QUEUE_PREFIX. Tests pass a recorder instead.
import { type CallSegment, VOICE_MESSAGES_QUEUE, VOICE_QUEUE, type VoiceJob, type VoiceMessageJob } from "@salon/shared";
import { type ConnectionOptions, Queue } from "bullmq";

export interface VoiceJobs {
  message(job: VoiceMessageJob): Promise<void>;
  postCall(job: { tenantId: string; callId: string; segments: CallSegment[] }): Promise<void>;
  close?(): Promise<void>;
}

/**
 * Never throws: a lost job is logged; the call itself is already saved. The queues open on first use (a process that
 * never hands anything on holds no Redis connection for them), and wait to be open before closing (as the API's
 * openQueue: closing a connection still being opened throws past every listener).
 */
export function bullVoiceJobs(connection: ConnectionOptions, prefix: string, log: (m: string) => void = console.warn): VoiceJobs {
  let messages: Queue<VoiceMessageJob> | undefined;
  let voice: Queue<VoiceJob> | undefined;
  const opts = { attempts: 3, backoff: { type: "exponential" as const, delay: 5_000 }, removeOnComplete: 1000, removeOnFail: 1000 };
  const messagesQ = () => {
    if (!messages) {
      messages = new Queue<VoiceMessageJob>(VOICE_MESSAGES_QUEUE, { connection, prefix, defaultJobOptions: opts });
      messages.on("error", (e) => log(`voice-messages queue: ${String(e)}`));
    }
    return messages;
  };
  const voiceQ = () => {
    if (!voice) {
      voice = new Queue<VoiceJob>(VOICE_QUEUE, { connection, prefix, defaultJobOptions: opts });
      voice.on("error", (e) => log(`voice queue: ${String(e)}`));
    }
    return voice;
  };
  return {
    async message(job) {
      // One job per dedupe key: the notification log's key makes the message go once anyway.
      await messagesQ()
        .add("message", job, { jobId: `msg-${job.tenantId}-${job.dedupeKey}`.replace(/:/g, "_") })
        .then(() => undefined, (e: unknown) => log(`message ${job.dedupeKey} not queued: ${String(e)}`));
    },
    async postCall(job) {
      await voiceQ()
        .add("post_call", { kind: "post_call", ...job }, { jobId: `post_call-${job.callId}` })
        .then(() => undefined, (e: unknown) => log(`post_call ${job.callId} not queued: ${String(e)}`));
    },
    async close() {
      const open = [messages, voice].filter((q): q is Queue => Boolean(q));
      await Promise.allSettled(open.map((q) => q.waitUntilReady()));
      await Promise.allSettled(open.map((q) => q.close()));
    },
  };
}

/** For tests and for running without Redis queues: remembers what would have been queued. */
export class RecordedVoiceJobs implements VoiceJobs {
  readonly messages: VoiceMessageJob[] = [];
  readonly postCalls: Array<{ tenantId: string; callId: string; segments: CallSegment[] }> = [];
  async message(job: VoiceMessageJob) {
    this.messages.push(job);
  }
  async postCall(job: { tenantId: string; callId: string; segments: CallSegment[] }) {
    this.postCalls.push(job);
  }
}
