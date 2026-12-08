import { type DynamicModule, Module } from "@nestjs/common";
import { HEALTH_OPTIONS, HealthController, postgresCheck, redisCheck, type HealthCheck } from "@salon/server-kit";
import { createPrisma } from "@salon/db";
import { Redis } from "ioredis";
import { CALLS_CLOSE, MediaStreamsHost, VOICE_PUBLIC_URL } from "./calls/calls.module";
import { INCOMING_CALLS, IncomingCallController } from "./calls/incoming-call.controller";
import { type CallStarter, IncomingCalls } from "./calls/incoming-calls";
import { redisStreamTokens } from "./calls/stream-tokens";
import type { Env } from "./env";

export interface VoiceOverrides {
  /** Starts the AI on a connected call. Wired with the receptionist's prompt and the salon's data (next steps). */
  starter?: CallStarter;
}

export const SERVICE_NAME = "voice";
export const VERSION = process.env.npm_package_version ?? "0.1.0";

@Module({})
export class AppModule {
  /** `checks` can be overridden in tests to simulate a dependency outage. */
  static forRoot(env: Env, checks?: Record<string, HealthCheck>, overrides: VoiceOverrides = {}): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, IncomingCallController],
      providers: [
        MediaStreamsHost,
        { provide: VOICE_PUBLIC_URL, useValue: env.VOICE_PUBLIC_URL },
        {
          provide: "VOICE_CLIENTS",
          useFactory: () => ({
            prisma: createPrisma({ url: env.DATABASE_URL, applicationName: "salon-voice" }),
            redis: new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 }),
          }),
        },
        {
          provide: INCOMING_CALLS,
          inject: ["VOICE_CLIENTS"],
          useFactory: (c: { prisma: ReturnType<typeof createPrisma>; redis: Redis }) =>
            new IncomingCalls({
              prisma: c.prisma,
              tokens: redisStreamTokens(c.redis),
              publicBaseUrl: env.VOICE_PUBLIC_URL,
              twilioAuthToken: env.TWILIO_AUTH_TOKEN,
              exotelSecret: env.EXOTEL_WEBHOOK_SECRET || env.EXOTEL_API_TOKEN,
              starter: overrides.starter,
            }),
        },
        {
          provide: CALLS_CLOSE,
          inject: ["VOICE_CLIENTS"],
          useFactory: (c: { prisma: ReturnType<typeof createPrisma>; redis: Redis }) => async () => {
            await c.prisma.$disconnect();
            c.redis.disconnect();
          },
        },
        {
          provide: HEALTH_OPTIONS,
          useValue: {
            service: SERVICE_NAME,
            version: VERSION,
            checks: checks ?? { postgres: postgresCheck(env.DATABASE_URL), redis: redisCheck(env.REDIS_URL) },
          },
        },
      ],
    };
  }
}
