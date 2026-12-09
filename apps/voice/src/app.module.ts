import { type DynamicModule, Module } from "@nestjs/common";
import { HEALTH_OPTIONS, HealthController, postgresCheck, redisCheck, type HealthCheck } from "@salon/server-kit";
import { createPrisma } from "@salon/db";
import { Redis } from "ioredis";
import { BROWSER_TEST, CALLS_CLOSE, MediaStreamsHost, VOICE_PUBLIC_URL } from "./calls/calls.module";
import { INCOMING_CALLS, IncomingCallController } from "./calls/incoming-call.controller";
import { type CallStarter, IncomingCalls } from "./calls/incoming-calls";
import { apiTools, receptionistStarter } from "./calls/receptionist";
import { redisStreamTokens } from "./calls/stream-tokens";
import { twilioUpdateCall } from "@salon/channels";
import { openAiRealtime } from "./realtime/connector";
import { dialTwiml } from "./telephony/twiml";
import { FakeRealtime } from "./realtime/fake-realtime";
import { parseVadPresets } from "./realtime/vad-presets";
import type { Env } from "./env";
import type { ConnectionOptions } from "bullmq";
import { bullVoiceJobs, type VoiceJobs } from "./calls/voice-jobs";

export interface VoiceOverrides {
  /** Starts the AI on a connected call (tests); otherwise the receptionist, as the settings allow (defaultStarter). */
  starter?: CallStarter;
  /** The browser test call's time limit (tests); otherwise telephony/browser-test.ts BROWSER_TEST_MAX_MS. */
  browserTestMaxMs?: number;
  /** Phase 13: where post-call and message jobs go (tests: a recorder); otherwise BullMQ queues on REDIS_URL. */
  jobs?: VoiceJobs;
}

/** BullMQ connection settings from a redis:// URL (the same function as apps/worker/src/queues.ts). */
export function connectionFromUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.protocol === "rediss:" ? { tls: {} } : {}),
    ...(u.pathname.length > 1 ? { db: Number(u.pathname.slice(1)) } : {}),
    maxRetriesPerRequest: null,
  };
}

/**
 * The salon's AI receptionist, when the settings allow it: the API's tools need VOICE_INTERNAL_TOKEN, and the AI's
 * voice needs OPENAI_API_KEY (AI_MODE=live, the default in production) or the local stand-in (AI_MODE=fake, the default
 * elsewhere). Without them, calls are answered "unable to take your call".
 */
export function defaultStarter(env: Env, prisma: ReturnType<typeof createPrisma>): CallStarter | undefined {
  const production = env.NODE_ENV === "production";
  const mode = env.AI_MODE ?? (production ? "live" : "fake");
  if (production && mode === "fake") throw new Error("AI_MODE=fake is for development and tests only");
  if (!env.VOICE_INTERNAL_TOKEN) return undefined;
  if (mode === "live" && !env.OPENAI_API_KEY) return undefined;
  const key = env.OPENAI_API_KEY ?? "";
  return receptionistStarter({
    prisma,
    connector: () => (mode === "live" ? openAiRealtime({ apiKey: key, model: env.OPENAI_REALTIME_MODEL }) : new FakeRealtime().connector),
    tools: apiTools(env.API_INTERNAL_URL, env.VOICE_INTERNAL_TOKEN),
    transcriptionModel: env.OPENAI_REALTIME_TRANSCRIPTION_MODEL,
    vadPresets: parseVadPresets(env.VOICE_VAD_PRESETS),
    // Phase 18A: with the keys of the account the call is on (the salon's own Twilio, or the platform's; IncomingCalls
    // resolves it when the call starts). A call on an account that isn't there isn't offered the transfer.
    transfer: {
      twilio: (sid, to, ctx) => {
        if (!ctx.twilioAccount) throw new Error("No Twilio account for this call");
        return twilioUpdateCall(fetch, ctx.twilioAccount, sid, dialTwiml(to));
      },
    },
  });
}

interface VoiceClients {
  prisma: ReturnType<typeof createPrisma>;
  redis: Redis;
  jobs: VoiceJobs;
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
        { provide: BROWSER_TEST, useValue: { allowedOrigins: env.CORS_ORIGINS, maxDurationMs: overrides.browserTestMaxMs } },
        {
          provide: "VOICE_CLIENTS",
          useFactory: () => ({
            prisma: createPrisma({ url: env.DATABASE_URL, applicationName: "salon-voice" }),
            redis: new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 }),
            jobs: overrides.jobs ?? bullVoiceJobs(connectionFromUrl(env.REDIS_URL), env.QUEUE_PREFIX),
          }),
        },
        {
          provide: INCOMING_CALLS,
          inject: ["VOICE_CLIENTS"],
          useFactory: (c: VoiceClients) =>
            new IncomingCalls({
              prisma: c.prisma,
              tokens: redisStreamTokens(c.redis),
              publicBaseUrl: env.VOICE_PUBLIC_URL,
              twilioAuthToken: env.TWILIO_AUTH_TOKEN,
              // Phase 18A: a salon's own Twilio account (its numbers' signatures, its transfers).
              twilioAccountSid: env.TWILIO_ACCOUNT_SID,
              encryptionKey: env.ENCRYPTION_KEY,
              exotelSecret: env.EXOTEL_WEBHOOK_SECRET || env.EXOTEL_API_TOKEN,
              starter: overrides.starter ?? defaultStarter(env, c.prisma),
              internalToken: env.VOICE_INTERNAL_TOKEN,
              jobs: c.jobs,
            }),
        },
        {
          provide: CALLS_CLOSE,
          inject: ["VOICE_CLIENTS"],
          useFactory: (c: VoiceClients) => async () => {
            await c.prisma.$disconnect();
            c.redis.disconnect();
            await c.jobs.close?.();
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
