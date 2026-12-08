import { z } from "zod";
import { baseEnvSchema, loadEnv, portSchema } from "@salon/server-kit";

export const envSchema = baseEnvSchema.extend({
  VOICE_PORT: portSchema(4100),
  HOST: baseEnvSchema.shape.NODE_ENV.optional().transform(() => process.env.HOST ?? "0.0.0.0"),
  // The voice service's public address (https://voice.yourcrm.com): phone providers' webhooks and media streams are
  // signed over URLs built from it (the agent's VOICE_WEBHOOK_BASE_URL).
  VOICE_PUBLIC_URL: z.string().url().default("http://localhost:4100"),
  // The platform's phone accounts, as the agent's env.schema.ts: Twilio's Auth Token signs its webhooks and media
  // streams; Exotel's webhook secret (or, without one, its API token) signs its webhooks and stream tokens.
  TWILIO_AUTH_TOKEN: z.string().optional().default(""),
  EXOTEL_WEBHOOK_SECRET: z.string().optional().default(""),
  EXOTEL_API_TOKEN: z.string().optional().default(""),
});
export type Env = ReturnType<typeof envSchema.parse>;
export const readEnv = (source: NodeJS.ProcessEnv = process.env): Env => loadEnv(envSchema, source);
