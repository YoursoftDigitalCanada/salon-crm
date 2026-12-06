import { z } from "zod";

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
