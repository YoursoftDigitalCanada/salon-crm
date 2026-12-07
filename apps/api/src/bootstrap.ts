import "reflect-metadata";
import fastifyCookie from "@fastify/cookie";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { configureApp, fastifyOptions, type HealthCheck } from "@salon/server-kit";
import { AppModule } from "./app.module";
import { RealtimeService } from "./common/realtime.service";
import type { Env } from "./env";

export async function createApp(env: Env, opts: { checks?: Record<string, HealthCheck>; logger?: false } = {}) {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env, opts.checks),
    new FastifyAdapter(fastifyOptions),
    { abortOnError: false, rawBody: true, ...(opts.logger === false ? { logger: false } : {}) },
  );
  await app.register(fastifyCookie);
  await configureApp(app, { corsOrigins: env.CORS_ORIGINS });
  app.get(RealtimeService).attach(app.getHttpServer());
  return app;
}
