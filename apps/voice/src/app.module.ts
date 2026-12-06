import { type DynamicModule, Module } from "@nestjs/common";
import { HEALTH_OPTIONS, HealthController, postgresCheck, redisCheck, type HealthCheck } from "@salon/server-kit";
import type { Env } from "./env";

export const SERVICE_NAME = "voice";
export const VERSION = process.env.npm_package_version ?? "0.1.0";

@Module({})
export class AppModule {
  /** `checks` can be overridden in tests to simulate a dependency outage. */
  static forRoot(env: Env, checks?: Record<string, HealthCheck>): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController],
      providers: [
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
