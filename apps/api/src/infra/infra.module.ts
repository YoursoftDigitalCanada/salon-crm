import { type DynamicModule, Global, Inject, Injectable, Module, type OnModuleDestroy } from "@nestjs/common";
import { createPrisma, type PrismaClient, TenantDb } from "@salon/db";
import { Redis } from "ioredis";
import type { Env } from "../env";

export const ENV = Symbol("ENV");
export const PRISMA = Symbol("PRISMA");
export const REDIS = Symbol("REDIS");
/** Reports' own client (Phase 15): a 30 s query budget instead of the main pool's 5 s, in a small pool of its own. */
export const REPORTS_PRISMA = Symbol("REPORTS_PRISMA");
/** withTenant on REPORTS_PRISMA: the same RLS scope (app_user, app.tenant_id / app.user_id) as TenantDb. */
export const REPORTS_DB = Symbol("REPORTS_DB");

@Injectable()
class Closer implements OnModuleDestroy {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(REPORTS_PRISMA) private readonly reports: PrismaClient,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([this.prisma.$disconnect(), this.reports.$disconnect(), this.redis.quit()]);
  }
}

/** Process-wide clients: Prisma as app_user (RLS applies), Redis, and the validated env. */
@Global()
@Module({})
export class InfraModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: InfraModule,
      providers: [
        { provide: ENV, useValue: env },
        { provide: PRISMA, useFactory: () => createPrisma({ url: env.DATABASE_URL, applicationName: "salon-api" }) },
        { provide: REDIS, useFactory: () => new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false }) },
        { provide: TenantDb, useFactory: (prisma: PrismaClient) => new TenantDb(prisma), inject: [PRISMA] },
        {
          provide: REPORTS_PRISMA,
          useFactory: () => createPrisma({ url: env.DATABASE_URL, queryTimeoutMs: 30_000, poolMax: 5, applicationName: "salon-api-reports" }),
        },
        { provide: REPORTS_DB, useFactory: (prisma: PrismaClient) => new TenantDb(prisma), inject: [REPORTS_PRISMA] },
        Closer,
      ],
      exports: [ENV, PRISMA, REDIS, TenantDb, REPORTS_PRISMA, REPORTS_DB],
    };
  }
}
