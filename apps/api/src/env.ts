import { baseEnvSchema, loadEnv, portSchema } from "@salon/server-kit";
import { z } from "zod";

const secret = (name: string) =>
  z
    .string({ required_error: `${name} is required` })
    .min(32, `${name} must be at least 32 characters`);
const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

export const envSchema = baseEnvSchema.extend({
  API_PORT: portSchema(4000),
  HOST: z.string().default("0.0.0.0"),
  APP_NAME: z.string().default("Salon CRM"),
  /** Dashboard URL: links in emails, OAuth return. */
  WEB_URL: z.string().url().default("http://localhost:5173"),
  /**
   * The platform's own domain (yourcrm.com; the same DOMAIN Caddy reads, from the shared .env). The bot check accepts an
   * answer for it, its subdomains and salons' verified custom domains (captcha.service.ts). Unset (dev, tests): taken
   * from WEB_URL and BOOKING_URL, never a bare public suffix.
   */
  DOMAIN: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i, "DOMAIN must be a domain name (yourcrm.com)").optional()),
  /** The public booking site (client links: manage a booking, review). */
  BOOKING_URL: z.string().url().default("http://localhost:5174"),
  /** Public URL of this API (OAuth redirect_uri). */
  API_PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  JWT_ACCESS_SECRET: secret("JWT_ACCESS_SECRET"),
  REFRESH_TOKEN_PEPPER: secret("REFRESH_TOKEN_PEPPER"),
  /** 32 bytes, base64. Encrypts TOTP secrets (and later provider tokens). */
  ENCRYPTION_KEY: z
    .string({ required_error: "ENCRYPTION_KEY is required" })
    .refine(
      (v) => Buffer.from(v, "base64").length === 32,
      "ENCRYPTION_KEY must be 32 bytes, base64-encoded",
    ),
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
  /** Google Calendar API v3 and token revocation (stylists' calendar sync); from env so tests use a local fake. */
  GOOGLE_CALENDAR_API_URL: z.string().url().default("https://www.googleapis.com/calendar/v3"),
  GOOGLE_REVOKE_URL: z.string().url().default("https://oauth2.googleapis.com/revoke"),
  /**
   * Text messages (booking codes now; reminders later). capture = keep them in Redis for dev/E2E (GET /dev/sms). A real
   * provider (MSG91 / Twilio) comes with notifications: MOCKED until an account exists.
   */
  SMS_TRANSPORT: z.enum(["capture"]).default("capture"),
  /** Turnstile (one of the CAPTCHA_PROVIDER choices). Without a secret the check is skipped (MOCKED until a site is set up). */
  TURNSTILE_SITE_KEY: z.string().optional(),
  TURNSTILE_SECRET: z.string().optional(),
  TURNSTILE_VERIFY_URL: z
    .string()
    .url()
    .default("https://challenges.cloudflare.com/turnstile/v0/siteverify"),
  /**
   * Online payments (booking deposits now; POS links later). Each salon connects its own Stripe or Razorpay account in
   * Settings → Payments. fake = no network: checkout opens a local test page (GET /dev/pay/:id) that signs the webhook
   * the way the provider does; live = the providers' APIs. Default: live in production, fake elsewhere.
   */
  PAYMENTS_MODE: z.enum(["fake", "live"]).optional(),
  /**
   * SaaS billing (Phase 16, Dev A): the PLATFORM's own Stripe account (Razorpay for India salons) where salons pay their
   * subscription, apart from each salon's own payments above. fake = no network: checkout opens a local test page
   * (GET /dev/billing/checkout/:id) and every change answers with the provider's signed webhooks through the real
   * webhook path; live = the providers' APIs. Default: live in production, fake elsewhere.
   */
  BILLING_MODE: z.enum(["fake", "live"]).optional(),
  /** Stripe Dashboard → Developers → API keys (the platform account), and the signing secret of its webhook endpoint
   * POST /api/v1/webhooks/stripe. Unset in live mode: salons can't start paying (409 BILLING_NOT_CONFIGURED). */
  BILLING_STRIPE_SECRET_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/, "BILLING_STRIPE_SECRET_KEY: sk_… or rk_…").optional()),
  BILLING_STRIPE_WEBHOOK_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^whsec_[A-Za-z0-9+/=]{8,}$/, "BILLING_STRIPE_WEBHOOK_SECRET: whsec_…").optional()),
  /** Razorpay Dashboard → Account & Settings → API keys (the platform account), and its webhook's secret for
   * POST /api/v1/webhooks/razorpay. */
  BILLING_RAZORPAY_KEY_ID: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^rzp_(test|live)_[A-Za-z0-9]{8,}$/, "BILLING_RAZORPAY_KEY_ID: rzp_…").optional()),
  BILLING_RAZORPAY_KEY_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(8).optional()),
  BILLING_RAZORPAY_WEBHOOK_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(8).optional()),
  /**
   * Messaging channels each salon connects in Settings → Channels (Telegram and Viber bots, its own Twilio account).
   * fake = no network: a local stand-in answers as the providers do and keeps what was sent (GET /dev/channels);
   * live = the providers' APIs. Default: live in production, fake elsewhere.
   */
  CHANNELS_MODE: z.enum(["fake", "live"]).optional(),
  /**
   * A salon's own SMTP server (Phase 18B email sender): the most one send or check may take in all, the name lookup,
   * connection, greeting, sign-in and message together (ms). Past it the send is given up: as not sent before the
   * message was handed over, else as "may or may not have arrived" (never sent twice).
   */
  SMTP_SEND_DEADLINE_MS: z.coerce.number().int().min(1000, "SMTP_SEND_DEADLINE_MS: at least 1000").max(25_000, "SMTP_SEND_DEADLINE_MS: at most 25000").default(20_000),
  /**
   * The platform's Meta app, for WhatsApp (Phase 11, PLAN.md review log #54): salons connect their own WhatsApp number
   * through Meta's Embedded Signup in Settings → Channels. App id and secret (App Dashboard → App settings → Basic),
   * the Facebook Login for Business configuration id made from the "WhatsApp Embedded Signup" template, and the verify
   * token typed into the app's WhatsApp webhook settings. All four, or WhatsApp can't be connected (with
   * CHANNELS_MODE=fake a local stand-in plays Meta and none are needed).
   */
  META_APP_ID: z.string().regex(/^\d{5,32}$/, "META_APP_ID: digits").optional(),
  META_APP_SECRET: z.string().min(16).optional(),
  META_ES_CONFIG_ID: z.string().regex(/^\d{5,32}$/, "META_ES_CONFIG_ID: digits").optional(),
  WHATSAPP_VERIFY_TOKEN: z.string().min(16).optional(),
  /**
   * Facebook / Instagram Lead Ads (Phase 14, PLAN.md §2F): the verify token typed into the Meta app's Page webhook
   * (field `leadgen`). The same app as WhatsApp (META_APP_ID / META_APP_SECRET): webhooks are signed with its secret.
   * Unset: Lead Ads can't be connected (with CHANNELS_MODE=fake a local stand-in plays Meta and none are needed).
   */
  META_LEADS_VERIFY_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(16).optional()),
  /** Web push (RFC 8292 VAPID): the key pair (base64url, as `npx web-push generate-vapid-keys` prints) and a contact
   * (mailto: or https:) push services may use. Unset: push is off (GET /push/key answers 404; the bell still works). */
  VAPID_PUBLIC_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(80).optional()),
  VAPID_PRIVATE_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(40).optional()),
  VAPID_SUBJECT: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^(mailto:|https:\/\/)/).optional()),
  /** Shared with the voice service: it runs a call's tools here (POST /internal/voice/tools; review log #75). Unset: refused. */
  VOICE_INTERNAL_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(32).optional()),
  /**
   * The voice service's public address (its VOICE_PUBLIC_URL): the dashboard's browser test call connects there (review
   * log #74, step 6). In production it must be set whenever VOICE_INTERNAL_TOKEN is (only then can test calls be made);
   * elsewhere it defaults to http://localhost:4100.
   */
  VOICE_PUBLIC_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  /**
   * Salons' own domains (Settings → Online booking): ownership is checked with a DNS TXT record. fake = no network,
   * records come from POST /dev/dns; live = real DNS. Default: live in production, fake elsewhere.
   */
  DNS_MODE: z.enum(["fake", "live"]).optional(),
  /**
   * The AI that answers clients on WhatsApp when a salon turns it on (Phase 11, PLAN.md review log #62): OpenAI's
   * Responses API, as ai-agent-platform uses it (same variable names and default model). fake = no network: a local
   * stand-in plays OpenAI (scripted answers from POST /dev/ai/script, requests kept at GET /dev/ai/calls); live =
   * api.openai.com with OPENAI_API_KEY. Default: live in production, fake elsewhere. Live without a key: the bot stays
   * quiet and messages wait in the Inbox.
   */
  AI_MODE: z.enum(["fake", "live"]).optional(),
  OPENAI_API_KEY: z.string().min(20).optional(),
  OPENAI_MODEL: z.string().min(1).default("gpt-5.2"),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  /** Voice notes to text for the bot (review log #63), as ai-agent-platform transcribes calls. */
  OPENAI_TRANSCRIPTION_MODEL: z.string().min(1).default("gpt-4o-transcribe-diarize"),
  /**
   * The knowledge base the AI searches (search_knowledge; review log #74 step 5): ai-agent-platform's embedding model
   * and its default (apps/api/src/config/env.schema.ts OPENAI_EMBEDDING_MODEL). Always 1536 dimensions, the agent's
   * default and the size of knowledge_embeddings.embedding. AI_MODE=fake embeds with a local stand-in instead.
   */
  OPENAI_EMBEDDING_MODEL: z.string().min(1).default("text-embedding-3-small"),
  /** How long a call's knowledge search may take, as the agent's REALTIME_RAG_TIMEOUT_MS (same default and limit). */
  REALTIME_RAG_TIMEOUT_MS: z.coerce.number().int().positive().max(2000).default(350),
  /**
   * After services, hours, branches or booking rules are saved, the knowledge base is rebuilt at the end of a window
   * this long (ms); saves within one window share one rebuild. At least 1 s, so a burst of saves never queues one each.
   */
  KNOWLEDGE_SYNC_DELAY_MS: z.coerce.number().int().min(1000, "KNOWLEDGE_SYNC_DELAY_MS: at least 1000").max(600_000).default(5_000),
  /** What a salon's domain points at with a CNAME (default: the booking site's host). */
  CUSTOM_DOMAIN_TARGET: z.string().regex(/^[a-z0-9.-]+$/i, "CUSTOM_DOMAIN_TARGET: a host name").optional(),
  /** For a bare domain (glowstudio.ca, which can't have a CNAME): the server's IPv4 address for an A record. */
  CUSTOM_DOMAIN_IPV4: z.string().ip({ version: "v4" }).optional(),
  /** Redis key prefix for BullMQ queues; every process that shares the queues must share the database and storage. */
  QUEUE_PREFIX: z
    .string()
    .regex(/^[a-z0-9:_-]{1,40}$/i, "QUEUE_PREFIX: letters, digits, : _ -")
    .default("salon"),
  /**
   * Uploaded files (logos, photos, documents, import/export files). local = a folder on this machine, served at
   * /api/v1/files (dev, tests); s3 = any S3-compatible object store (the Canadian server provider's storage, AWS S3,
   * MinIO, Wasabi, Cloudflare R2 …; PLAN.md review log #80). r2 is kept as an alias of s3 for existing installs.
   */
  STORAGE_DRIVER: z.enum(["local", "s3", "r2"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default(".data/uploads"),
  /** Public base URL for stored files. s3: the public bucket's URL. local: defaults to API_PUBLIC_URL/api/v1/files. */
  STORAGE_PUBLIC_URL: z.string().url().optional(),
  /**
   * The provider's S3 endpoint, e.g. https://s3.ca-central-1.example.com; unset for AWS itself. The R2_* names are read
   * only when no S3_* variable is set at all (s3Settings).
   */
  S3_ENDPOINT: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  /** The provider's region name (as it documents it). Required for s3; for the r2 alias it defaults to "auto". */
  S3_REGION: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  S3_ACCESS_KEY_ID: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  S3_SECRET_ACCESS_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  /** Bucket for public files (logos): readable at STORAGE_PUBLIC_URL. */
  S3_BUCKET: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  /** Bucket for private files (client photos, consent forms): no public access, read only through the API. */
  S3_PRIVATE_BUCKET: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  /** Path-style URLs (endpoint/bucket/key). Default: on with an S3_ENDPOINT (S3-compatible services), off without (AWS). */
  S3_FORCE_PATH_STYLE: z.preprocess((v) => (v === "" ? undefined : v), bool.optional()),
  /** Older names of the S3_* variables (STORAGE_DRIVER=r2 installs); ignored as soon as any S3_* variable is set. */
  R2_ENDPOINT: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  R2_BUCKET: z.string().optional(),
  R2_PRIVATE_BUCKET: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  /**
   * Bot check on the public booking page and on signup (PLAN.md §2 security, review log #80): turnstile (default, so a
   * missing secret keeps today's "skipped" behaviour) | hcaptcha | none. Each provider has a site key (given to the
   * browser), a secret (server only) and a verify URL (from env so tests use a local fake). Without the chosen provider's
   * secret the check is skipped (dev, tests).
   */
  CAPTCHA_PROVIDER: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["turnstile", "hcaptcha", "none"]).default("turnstile")),
  HCAPTCHA_SITE_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  HCAPTCHA_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  /** hCaptcha's siteverify endpoint (docs.hcaptcha.com: POST https://api.hcaptcha.com/siteverify). */
  HCAPTCHA_VERIFY_URL: z.string().url().default("https://api.hcaptcha.com/siteverify"),
  /**
   * Phase 16: the super-admin panel's own connection (PLAN.md §4: "a separate platform connection role with BYPASSRLS,
   * only on /v1/admin/*"), as role app_platform (packages/db/scripts/setup-local.mjs). Used by the admin module only.
   * Unset: every /admin route answers 503 ADMIN_DISABLED (after the platform-admin check).
   */
  DATABASE_PLATFORM_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().refine((v) => /^postgres(ql)?:\/\//.test(v), "DATABASE_PLATFORM_URL must start with postgres:// or postgresql://").optional(),
  ),
  /** Phase 17: days a deleted salon can still be restored by its owner before it is erased for good (DELETE /tenant). */
  TENANT_PURGE_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * Phase 17 review (D50): the salon export / purge jobs run inside the API process ("true"; the default outside
   * production) or only in the tenant jobs runner (dist/ops/tenant-jobs-cli.js, compose service `tenant-worker`).
   */
  TENANT_JOBS_IN_API: bool.optional(),
  /**
   * Phase 17 review (D51): the worker's login (role app_worker), used by the tenant jobs for the cross-salon steps (the
   * daily sweep, the purge's clean-up of people with no salon left). Unset: those steps are skipped with a warning.
   */
  DATABASE_WORKER_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().refine((v) => /^postgres(ql)?:\/\//.test(v), "DATABASE_WORKER_URL must start with postgres:// or postgresql://").optional(),
  ),
});

export type Env = Omit<z.infer<typeof envSchema>, "VOICE_PUBLIC_URL"> & {
  VOICE_PUBLIC_URL: string;
  COOKIE_SECURE: boolean;
  PAYMENTS_MODE: "fake" | "live";
  BILLING_MODE: "fake" | "live";
  CHANNELS_MODE: "fake" | "live";
  DNS_MODE: "fake" | "live";
  AI_MODE: "fake" | "live";
};

export const readEnv = (source: NodeJS.ProcessEnv = process.env): Env => {
  const env = loadEnv(envSchema, source);
  if (env.MAIL_TRANSPORT === "resend" && !env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is required when MAIL_TRANSPORT=resend");
  }
  if (env.STORAGE_DRIVER !== "local") {
    // r2 (the alias) names the old variables in its message, s3 the new ones; either name of a value satisfies both.
    const s3 = s3Settings(env);
    const r2 = env.STORAGE_DRIVER === "r2";
    const need: [string, unknown][] = [
      // AWS S3 itself needs no endpoint (the SDK works it out from the region); R2 always does.
      ...(r2 ? ([["R2_ENDPOINT", s3.endpoint]] as [string, unknown][]) : ([["S3_REGION", s3.region]] as [string, unknown][])),
      [r2 ? "R2_BUCKET" : "S3_BUCKET", s3.bucket],
      [r2 ? "R2_PRIVATE_BUCKET" : "S3_PRIVATE_BUCKET", s3.privateBucket],
      [r2 ? "R2_ACCESS_KEY_ID" : "S3_ACCESS_KEY_ID", s3.accessKeyId],
      [r2 ? "R2_SECRET_ACCESS_KEY" : "S3_SECRET_ACCESS_KEY", s3.secretAccessKey],
      ["STORAGE_PUBLIC_URL", env.STORAGE_PUBLIC_URL],
    ];
    const missing = need.filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) throw new Error(`${missing.join(", ")} required when STORAGE_DRIVER=${env.STORAGE_DRIVER}`);
    // Private files (client files, signatures, exports) must never land in the bucket served to the public.
    if (s3.bucket === s3.privateBucket)
      throw new Error(`${r2 ? "R2_BUCKET and R2_PRIVATE_BUCKET" : "S3_BUCKET and S3_PRIVATE_BUCKET"} must be different buckets (the private one is never public)`);
  }
  const production = env.NODE_ENV === "production";
  if (production && env.PAYMENTS_MODE === "fake")
    throw new Error("PAYMENTS_MODE=fake is for development and tests only");
  if (production && env.BILLING_MODE === "fake") throw new Error("BILLING_MODE=fake is for development and tests only");
  if (production && env.CHANNELS_MODE === "fake") throw new Error("CHANNELS_MODE=fake is for development and tests only");
  if (production && env.DNS_MODE === "fake") throw new Error("DNS_MODE=fake is for development and tests only");
  if (production && env.AI_MODE === "fake") throw new Error("AI_MODE=fake is for development and tests only");
  // Phase 17 review (finding 6): a production bot check that silently skips itself (no secret) is no check. Either
  // configure the chosen provider fully or say CAPTCHA_PROVIDER=none (which logs a warning at every start).
  if (production && env.CAPTCHA_PROVIDER !== "none") {
    const [secret, site] = env.CAPTCHA_PROVIDER === "hcaptcha" ? (["HCAPTCHA_SECRET", "HCAPTCHA_SITE_KEY"] as const) : (["TURNSTILE_SECRET", "TURNSTILE_SITE_KEY"] as const);
    const missing = [secret, site].filter((k) => !env[k]);
    if (missing.length)
      throw new Error(`${missing.join(", ")} required in production when CAPTCHA_PROVIDER=${env.CAPTCHA_PROVIDER} (or set CAPTCHA_PROVIDER=none; GO_LIVE.md row 9)`);
  }
  if (production && env.VOICE_INTERNAL_TOKEN && !env.VOICE_PUBLIC_URL)
    throw new Error("VOICE_PUBLIC_URL is required in production when VOICE_INTERNAL_TOKEN is set (the browser test call connects there)");
  return {
    ...env,
    COOKIE_SECURE: env.COOKIE_SECURE ?? production,
    PAYMENTS_MODE: env.PAYMENTS_MODE ?? (production ? "live" : "fake"),
    BILLING_MODE: env.BILLING_MODE ?? (production ? "live" : "fake"),
    CHANNELS_MODE: env.CHANNELS_MODE ?? (production ? "live" : "fake"),
    DNS_MODE: env.DNS_MODE ?? (production ? "live" : "fake"),
    AI_MODE: env.AI_MODE ?? (production ? "live" : "fake"),
    VOICE_PUBLIC_URL: env.VOICE_PUBLIC_URL ?? "http://localhost:4100",
  };
};

/**
 * Phase 17 review (D32): production keeps files and backups in object storage, never in a folder on the server (lost
 * with the server, and not in the Canadian bucket of review log #80). Checked at start-up by main.ts and by the ops
 * commands, not inside readEnv, so the many env unit tests that read a production config without storage keep working.
 */
export function assertProductionStorage(env: { NODE_ENV?: string; STORAGE_DRIVER?: string }): void {
  if (env.NODE_ENV === "production" && (env.STORAGE_DRIVER ?? "local") === "local")
    throw new Error("STORAGE_DRIVER=local is not allowed in production: set STORAGE_DRIVER=s3 and the S3_* settings (GO_LIVE.md row 8)");
}

/** The S3 settings in effect: the S3_* variables, or (only when none is set) their older R2_* names (review log #80). */
export interface S3Settings {
  endpoint?: string;
  region?: string;
  bucket?: string;
  privateBucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
}

type S3Source = Partial<Record<"STORAGE_DRIVER" | "S3_ENDPOINT" | "S3_REGION" | "S3_BUCKET" | "S3_PRIVATE_BUCKET" | "S3_ACCESS_KEY_ID" | "S3_SECRET_ACCESS_KEY" | "R2_ENDPOINT" | "R2_BUCKET" | "R2_PRIVATE_BUCKET" | "R2_ACCESS_KEY_ID" | "R2_SECRET_ACCESS_KEY", string | undefined>> & {
  S3_FORCE_PATH_STYLE?: boolean | string;
};

export function s3Settings(env: S3Source): S3Settings {
  const set = (v?: string) => (v?.trim() ? v : undefined);
  // Phase 17 review (finding 12): one family or the other, never a mix. Once any S3_* value is set, every R2_* one is
  // ignored, so a half-migrated .env can't point the endpoint at one provider and the keys or buckets at another.
  const s3 = [env.S3_ENDPOINT, env.S3_REGION, env.S3_BUCKET, env.S3_PRIVATE_BUCKET, env.S3_ACCESS_KEY_ID, env.S3_SECRET_ACCESS_KEY].some((v) => set(v)) || (env.S3_FORCE_PATH_STYLE !== undefined && env.S3_FORCE_PATH_STYLE !== "");
  const pick = (a?: string, b?: string) => set(a) ?? (s3 ? undefined : set(b));
  const endpoint = pick(env.S3_ENDPOINT, env.R2_ENDPOINT);
  const fps = env.S3_FORCE_PATH_STYLE;
  return {
    endpoint,
    // R2 documents "auto"; an r2-alias install that never set a region keeps working. Every other provider names its own.
    region: pick(env.S3_REGION, undefined) ?? (env.STORAGE_DRIVER === "r2" && !s3 ? "auto" : undefined),
    bucket: pick(env.S3_BUCKET, env.R2_BUCKET),
    privateBucket: pick(env.S3_PRIVATE_BUCKET, env.R2_PRIVATE_BUCKET),
    accessKeyId: pick(env.S3_ACCESS_KEY_ID, env.R2_ACCESS_KEY_ID),
    secretAccessKey: pick(env.S3_SECRET_ACCESS_KEY, env.R2_SECRET_ACCESS_KEY),
    // AWS itself (no endpoint) wants virtual-hosted style; every S3-compatible endpoint (MinIO, R2, …) is safest with
    // path style. S3_FORCE_PATH_STYLE overrides either way.
    forcePathStyle: fps === undefined || fps === "" ? Boolean(endpoint) : fps === true || fps === "true" || fps === "1",
  };
}
