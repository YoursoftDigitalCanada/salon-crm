import "reflect-metadata";
import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { configureApp, fastifyOptionsFor, type HealthCheck } from "@salon/server-kit";
import { AppModule } from "./app.module";
import { RealtimeService } from "./common/realtime.service";
import type { Env } from "./env";

export async function createApp(env: Env, opts: { checks?: Record<string, HealthCheck>; logger?: false } = {}) {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env, opts.checks),
    new FastifyAdapter(fastifyOptionsFor({ trustedProxies: env.TRUSTED_PROXIES })),
    { abortOnError: false, rawBody: true, ...(opts.logger === false ? { logger: false } : {}) },
  );
  await app.register(fastifyCookie);
  // Uploads: each route sets its own tighter limits (logo: 2 MB, one file).
  await app.register(fastifyMultipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 10, parts: 11 } });
  await configureApp(app, { corsOrigins: env.CORS_ORIGINS, service: "api" });
  app.get(RealtimeService).attach(app.getHttpServer());
  return app;
}
