import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { configureApp, fastifyOptionsFor, type HealthCheck } from "@salon/server-kit";
import { AppModule } from "./app.module";
import type { Env } from "./env";
import type { VoiceOverrides } from "./app.module";

export async function createApp(env: Env, opts: { checks?: Record<string, HealthCheck>; logger?: false } & VoiceOverrides = {}) {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env, opts.checks, { starter: opts.starter, browserTestMaxMs: opts.browserTestMaxMs, jobs: opts.jobs }),
    new FastifyAdapter(fastifyOptionsFor({ trustedProxies: env.TRUSTED_PROXIES })),
    { abortOnError: false, rawBody: true, ...(opts.logger === false ? { logger: false } : {}) },
  );
  await configureApp(app, { corsOrigins: env.CORS_ORIGINS, service: "voice" });
  return app;
}
