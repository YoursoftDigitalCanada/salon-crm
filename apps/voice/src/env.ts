import { baseEnvSchema, loadEnv, portSchema } from "@salon/server-kit";

export const envSchema = baseEnvSchema.extend({
  VOICE_PORT: portSchema(4100),
  HOST: baseEnvSchema.shape.NODE_ENV.optional().transform(() => process.env.HOST ?? "0.0.0.0"),
});
export type Env = ReturnType<typeof envSchema.parse>;
export const readEnv = (source: NodeJS.ProcessEnv = process.env): Env => loadEnv(envSchema, source);
