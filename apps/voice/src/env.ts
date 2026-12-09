import { z } from "zod";
import { baseEnvSchema, EnvError, loadEnv, portSchema } from "@salon/server-kit";
import { parseVadPresets } from "./realtime/vad-presets";

export const envSchema = baseEnvSchema.extend({
  VOICE_PORT: portSchema(4100),
  HOST: baseEnvSchema.shape.NODE_ENV.optional().transform(() => process.env.HOST ?? "0.0.0.0"),
  // The voice service's public address (https://voice.yourcrm.com): phone providers' webhooks and media streams are
  // signed over URLs built from it (the agent's VOICE_WEBHOOK_BASE_URL), and the dashboard's browser test call connects
  // to it. Must be set in production (the default is only right on a developer's machine; a local compose stack sets
  // its own, http://localhost:8100); elsewhere it defaults to http://localhost:4100.
  VOICE_PUBLIC_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  // The platform's phone accounts, as the agent's env.schema.ts: Twilio's Auth Token signs its webhooks and media
  // streams; Exotel's webhook secret (or, without one, its API token) signs its webhooks and stream tokens.
  TWILIO_AUTH_TOKEN: z.string().optional().default(""),
  // The account's SID (console.twilio.com → Account info), with the Auth Token: puts a caller through to the salon.
  TWILIO_ACCOUNT_SID: z.string().optional().default(""),
  // Phase 18A: the API's ENCRYPTION_KEY (32 bytes, base64), to read a salon's own Twilio account (Settings → Channels →
  // Phone calls): its Auth Token checks the webhooks of the salon's own numbers and its keys put their calls through.
  // Unset: only the platform's numbers can be answered (a salon's own numbers are refused, as an unsigned call is).
  ENCRYPTION_KEY: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .refine((v) => Buffer.from(v, "base64").length === 32, "ENCRYPTION_KEY must be 32 bytes, base64-encoded")
      .optional(),
  ),
  EXOTEL_WEBHOOK_SECRET: z.string().optional().default(""),
  EXOTEL_API_TOKEN: z.string().optional().default(""),
  // The call's tools run in the API (PLAN.md review log #75): its address on the internal network, and the token both
  // services share (the API's VOICE_INTERNAL_TOKEN). Without the token, calls aren't answered by the AI.
  API_INTERNAL_URL: z.string().url().default("http://localhost:4000"),
  VOICE_INTERNAL_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(32).optional()),
  // The AI's voice (the agent's env.schema.ts): live = OpenAI Realtime with OPENAI_API_KEY; fake = a local stand-in
  // that answers with silence, for development and tests. Default: live in production, fake elsewhere. Live without a
  // key: calls aren't answered by the AI.
  AI_MODE: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["fake", "live"]).optional()),
  OPENAI_API_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(20).optional()),
  OPENAI_REALTIME_MODEL: z.string().min(1).default("gpt-realtime-2"),
  OPENAI_REALTIME_TRANSCRIPTION_MODEL: z.string().min(1).default("gpt-4o-mini-transcribe"),
  // Phase 13: the BullMQ key prefix the API and the worker use (the API's QUEUE_PREFIX): the post-call pipeline and
  // messages about calls are handed to them on the shared Redis.
  QUEUE_PREFIX: z.string().regex(/^[a-z0-9:_-]{1,40}$/i, "QUEUE_PREFIX: letters, digits, : _ -").default("salon"),
  // Phase 13: Twilio's answering machine detection on the calls the AI places (MachineDetection, as the agent's
  // twilio.service.ts startOutboundCall): Enable or DetectMessageEnd, and its timeout in seconds (3–59). Review item 9:
  // DetectMessageEnd with Twilio's default 30 s (the agent: Enable, 3 s), as the worker (twilio.com/docs/voice/answering-machine-detection).
  TWILIO_MACHINE_DETECTION: z.enum(["Enable", "DetectMessageEnd"]).default("DetectMessageEnd"),
  TWILIO_MACHINE_DETECTION_TIMEOUT: z.coerce.number().int().min(3).max(59).default(30),
  // Phase 17: turn detection per call language (realtime/vad-presets.ts), as JSON keyed by locale or language, e.g.
  // {"fr-CA":{"mode":"server_vad","silenceDurationMs":600}}. Empty: the built-in table (the agent repo's defaults).
  // An agent's own setting (AI Agent page) still wins.
  VOICE_VAD_PRESETS: z
    .string()
    .optional()
    .default("")
    .superRefine((v, ctx) => {
      try {
        parseVadPresets(v);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `VOICE_VAD_PRESETS: ${e instanceof Error ? e.message : "invalid"}` });
      }
    }),
});
export type Env = Omit<ReturnType<typeof envSchema.parse>, "VOICE_PUBLIC_URL"> & { VOICE_PUBLIC_URL: string };

export const readEnv = (source: NodeJS.ProcessEnv = process.env): Env => {
  const env = loadEnv(envSchema, source);
  if (env.NODE_ENV === "production" && !env.VOICE_PUBLIC_URL) throw new EnvError(["VOICE_PUBLIC_URL: set it to the voice service's public address in production"]);
  return { ...env, VOICE_PUBLIC_URL: env.VOICE_PUBLIC_URL ?? "http://localhost:4100" };
};
