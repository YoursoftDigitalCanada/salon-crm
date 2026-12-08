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
  /**
   * Phase 14 (Dev A): the API's ENCRYPTION_KEY (32 bytes, base64), to read a salon's Lead Ads Page token. Unset: the
   * meta-leads jobs are not run (the task-due scan still is).
   */
  ENCRYPTION_KEY: z.preprocess(blank, z.string().refine((v) => Buffer.from(v, "base64").length === 32, "ENCRYPTION_KEY must be 32 bytes, base64-encoded").optional()),
  /**
   * Web push (Phase 14; RFC 8292 VAPID), the same three as the API's: the key pair (base64url, as
   * `npx web-push generate-vapid-keys` prints) and a contact (mailto: or https:). Unset in live mode: push is off.
   * With CHANNELS_MODE=fake nothing is sent (a local stand-in keeps the pushes) and a throwaway pair is used if unset.
   */
  VAPID_PUBLIC_KEY: z.preprocess(blank, z.string().min(80).optional()),
  VAPID_PRIVATE_KEY: z.preprocess(blank, z.string().min(40).optional()),
  VAPID_SUBJECT: z.preprocess(blank, z.string().regex(/^(mailto:|https:\/\/)/, "VAPID_SUBJECT: a mailto: or https: URI").optional()),
  /**
   * Phase 16 (Dev A): the billing job's emails (trial ending, payment failed, read-only, suspended), sent as the API
   * sends mail, with the API's settings: capture (into the dev mailbox) or resend. WEB_URL and APP_NAME for the links
   * and the sender's name.
   */
  MAIL_TRANSPORT: z.enum(["capture", "resend"]).default("capture"),
  MAIL_FROM: z.string().default("Salon CRM <no-reply@localhost>"),
  RESEND_API_KEY: z.preprocess(blank, z.string().optional()),
  WEB_URL: z.string().url().default("http://localhost:5173"),
  APP_NAME: z.string().default("Salon CRM"),
  /**
   * Phase 17 security pass (SECURITY.md): the worker's own database login, role app_worker (app_user plus the
   * worker-only cross-salon list app_rpt_tenants()). Used instead of DATABASE_URL when set; required in production.
   */
  DATABASE_WORKER_URL: z.preprocess(blank, z.string().refine((v) => /^postgres(ql)?:\/\//.test(v), "DATABASE_WORKER_URL must start with postgres:// or postgresql://").optional()),
  /** Phase 17: the worker's own health, readiness and metrics server (/api/v1/health, /ready, /metrics); 0 = off. */
  WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(4200),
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
  if (env.MAIL_TRANSPORT === "resend" && !env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is required when MAIL_TRANSPORT=resend");
  if (production && !env.DATABASE_WORKER_URL) throw new Error("DATABASE_WORKER_URL (role app_worker) is required in production");
  return {
    ...env,
    DATABASE_URL: env.DATABASE_WORKER_URL ?? env.DATABASE_URL,
    CHANNELS_MODE: env.CHANNELS_MODE ?? (production ? "live" : "fake"),
    AI_MODE: env.AI_MODE ?? (production ? "live" : "fake"),
    VOICE_PUBLIC_URL: env.VOICE_PUBLIC_URL ?? "http://localhost:4100",
  };
}
