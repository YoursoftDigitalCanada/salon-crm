import { baseEnvSchema, loadEnv, portSchema } from "@salon/server-kit";
import { z } from "zod";

const secret = (name: string) => z.string({ required_error: `${name} is required` }).min(32, `${name} must be at least 32 characters`);
const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

export const envSchema = baseEnvSchema.extend({
  API_PORT: portSchema(4000),
  HOST: z.string().default("0.0.0.0"),
  APP_NAME: z.string().default("Salon CRM"),
  /** Dashboard URL: links in emails, OAuth return. */
  WEB_URL: z.string().url().default("http://localhost:5173"),
  /** Public URL of this API (OAuth redirect_uri). */
  API_PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  JWT_ACCESS_SECRET: secret("JWT_ACCESS_SECRET"),
  REFRESH_TOKEN_PEPPER: secret("REFRESH_TOKEN_PEPPER"),
  /** 32 bytes, base64. Encrypts TOTP secrets (and later provider tokens). */
  ENCRYPTION_KEY: z
    .string({ required_error: "ENCRYPTION_KEY is required" })
    .refine((v) => Buffer.from(v, "base64").length === 32, "ENCRYPTION_KEY must be 32 bytes, base64-encoded"),
  COOKIE_SECURE: bool.optional(),
  /** capture = keep mails in Redis for dev/E2E (GET /dev/mail); resend = send through Resend. */
  MAIL_TRANSPORT: z.enum(["capture", "resend"]).default("capture"),
  MAIL_FROM: z.string().default("Salon CRM <no-reply@localhost>"),
  RESEND_API_KEY: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_AUTH_URL: z.string().url().default("https://accounts.google.com/o/oauth2/v2/auth"),
  GOOGLE_TOKEN_URL: z.string().url().default("https://oauth2.googleapis.com/token"),
  GOOGLE_USERINFO_URL: z.string().url().default("https://openidconnect.googleapis.com/v1/userinfo"),
});

export type Env = z.infer<typeof envSchema> & { COOKIE_SECURE: boolean };

export const readEnv = (source: NodeJS.ProcessEnv = process.env): Env => {
  const env = loadEnv(envSchema, source);
  if (env.MAIL_TRANSPORT === "resend" && !env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is required when MAIL_TRANSPORT=resend");
  }
  return { ...env, COOKIE_SECURE: env.COOKIE_SECURE ?? env.NODE_ENV === "production" };
};
