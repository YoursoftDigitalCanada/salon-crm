// The worker's settings (Phase 13 adds the voice jobs: voice.dial places the AI's calls through Twilio, voice.post_call
// summarizes them with OpenAI). The base (DATABASE_URL, REDIS_URL) is every service's; the rest as the API and the voice
// service name them, so one .env serves all three.
import { baseEnvSchema, loadEnv } from "@salon/server-kit";
import { z } from "zod";

const blank = (v: unknown) => (v === "" ? undefined : v);

export const workerEnvSchema = baseEnvSchema.extend({
  /** The BullMQ key prefix shared with the API and the voice service. */
  QUEUE_PREFIX: z.string().regex(/^[a-z0-9:_-]{1,40}$/i, "QUEUE_PREFIX: letters, digits, : _ -").default("salon"),
  /** The voice service's public address: Twilio asks it what to do when a call the AI placed is answered. */
  VOICE_PUBLIC_URL: z.preprocess(blank, z.string().url().optional()),
  /** The platform's Twilio account that places the AI's calls (the voice service checks Twilio's signatures with it). */
  TWILIO_ACCOUNT_SID: z.string().optional().default(""),
  TWILIO_AUTH_TOKEN: z.string().optional().default(""),
  /**
   * Answering machine detection. Review item 9: DetectMessageEnd (changed from the agent's Enable), so on a machine
   * Twilio waits for the greeting's end (AnsweredBy machine_end_beep / machine_end_silence / machine_end_other) and
   * the voicemail is left after the beep; the timeout is Twilio's default, 30 s (the agent's 3 s would cut most
   * greetings short). Twilio's AMD page, twilio.com/docs/voice/answering-machine-detection, read 2026-12-08.
   */
  TWILIO_MACHINE_DETECTION: z.enum(["Enable", "DetectMessageEnd"]).default("DetectMessageEnd"),
  TWILIO_MACHINE_DETECTION_TIMEOUT: z.coerce.number().int().min(3).max(59).default(30),
  /** Calls the AI may have going at once for one salon (PLAN.md §2 "per-tenant concurrency (2–5 lines)"). */
  VOICE_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(5).default(2),
  /** fake: Twilio is a local stand-in (no account, no calls). Default: live in production, fake elsewhere. */
  CHANNELS_MODE: z.enum(["fake", "live"]).optional(),
  /** fake: summaries and memory facts from a deterministic local stand-in. Default: live in production, fake elsewhere. */
  AI_MODE: z.enum(["fake", "live"]).optional(),
  OPENAI_API_KEY: z.preprocess(blank, z.string().min(20).optional()),
  OPENAI_MODEL: z.string().min(1).default("gpt-5.2"),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
});

export type WorkerEnv = Omit<z.infer<typeof workerEnvSchema>, "CHANNELS_MODE" | "AI_MODE" | "VOICE_PUBLIC_URL"> & {
  CHANNELS_MODE: "fake" | "live";
  AI_MODE: "fake" | "live";
  VOICE_PUBLIC_URL: string;
};

export function readWorkerEnv(source: Record<string, string | undefined> = process.env): WorkerEnv {
  const env = loadEnv(workerEnvSchema, source);
  const production = env.NODE_ENV === "production";
  if (production && env.CHANNELS_MODE === "fake") throw new Error("CHANNELS_MODE=fake is for development and tests only");
  if (production && env.AI_MODE === "fake") throw new Error("AI_MODE=fake is for development and tests only");
  return {
    ...env,
    CHANNELS_MODE: env.CHANNELS_MODE ?? (production ? "live" : "fake"),
    AI_MODE: env.AI_MODE ?? (production ? "live" : "fake"),
    VOICE_PUBLIC_URL: env.VOICE_PUBLIC_URL ?? "http://localhost:4100",
  };
}
