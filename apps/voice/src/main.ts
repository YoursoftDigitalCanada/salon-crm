import { Logger } from "@nestjs/common";
import { EnvError, initSentry } from "@salon/server-kit";
import { createApp } from "./bootstrap";
import { readEnv } from "./env";

async function main() {
  const env = readEnv();
  // Phase 17: error reports to Sentry when SENTRY_DSN is set (no PII; packages/server-kit/src/observability.ts).
  initSentry({ dsn: env.SENTRY_DSN, service: "voice", environment: env.SENTRY_ENVIRONMENT, release: process.env.RELEASE ?? process.env.npm_package_version });
  const app = await createApp(env);
  await app.listen(env.VOICE_PORT, env.HOST);
  new Logger("voice").log(`listening on http://${env.HOST}:${env.VOICE_PORT}/api/v1`);
}

main().catch((err: unknown) => {
  console.error(err instanceof EnvError ? err.message : err);
  process.exit(1);
});
