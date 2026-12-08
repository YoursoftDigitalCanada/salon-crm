import { isIP } from "node:net";
import { z } from "zod";

/** "10.0.0.0/8", "fd00::/8" or a single address. */
function isCidr(v: string): boolean {
  const [addr, bits, ...rest] = v.split("/");
  const kind = isIP(addr ?? "");
  if (!kind || rest.length) return false;
  if (bits === undefined) return true;
  return /^\d{1,3}$/.test(bits) && Number(bits) <= (kind === 4 ? 32 : 128);
}

/** Variables every server process (api, voice, worker) needs. */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required")
    .refine((v) => /^postgres(ql)?:\/\//.test(v), "DATABASE_URL must start with postgres:// or postgresql://"),
  REDIS_URL: z
    .string()
    .min(1, "REDIS_URL is required")
    .refine((v) => /^rediss?:\/\//.test(v), "REDIS_URL must start with redis:// or rediss://"),
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  /**
   * Proxies allowed to set X-Forwarded-For (comma-separated CIDRs or addresses). Empty: loopback and private ranges
   * (http.ts DEFAULT_TRUSTED_PROXIES). Anyone else's header is ignored: the peer address is the client's.
   */
  TRUSTED_PROXIES: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .refine((list) => list.every(isCidr), "TRUSTED_PROXIES must be comma-separated IP addresses or CIDRs (10.0.0.0/8, fd00::/8)"),
  /** Phase 17: Sentry project DSN for this service (api, voice, worker each have their own). Unset: no error reporting. */
  SENTRY_DSN: z.preprocess((v) => (v === "" ? undefined : v), z.string().url("SENTRY_DSN must be a URL").optional()),
  /** The environment shown in Sentry (production, staging). Default: NODE_ENV. */
  SENTRY_ENVIRONMENT: z.preprocess((v) => (v === "" ? undefined : v), z.string().max(64).optional()),
});

export class EnvError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment:\n - ${issues.join("\n - ")}`);
    this.name = "EnvError";
  }
}

/** Parse and validate env once at startup; fail fast with every problem listed. */
export function loadEnv<S extends z.ZodTypeAny>(schema: S, source: NodeJS.ProcessEnv = process.env): z.infer<S> {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new EnvError(result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  }
  return result.data;
}

/** A port number from a string, with a default. */
export const portSchema = (fallback: number) =>
  z.coerce.number().int().min(1).max(65535).default(fallback);
