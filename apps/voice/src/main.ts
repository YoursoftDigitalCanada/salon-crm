import { Logger } from "@nestjs/common";
import { EnvError } from "@salon/server-kit";
import { createApp } from "./bootstrap";
import { readEnv } from "./env";

async function main() {
  const env = readEnv();
  const app = await createApp(env);
  await app.listen(env.VOICE_PORT, env.HOST);
  new Logger("voice").log(`listening on http://${env.HOST}:${env.VOICE_PORT}/api/v1`);
}

main().catch((err: unknown) => {
  console.error(err instanceof EnvError ? err.message : err);
  process.exit(1);
});
