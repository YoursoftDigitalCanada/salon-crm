import { type DynamicModule, Global, Inject, Injectable, Module, type OnModuleDestroy } from "@nestjs/common";
import { createPrisma, type PrismaClient, TenantDb } from "@salon/db";
import { Redis } from "ioredis";
import type { Env } from "../env";

export const ENV = Symbol("ENV");
export const PRISMA = Symbol("PRISMA");
export const REDIS = Symbol("REDIS");

@Injectable()
class Closer implements OnModuleDestroy {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([this.prisma.$disconnect(), this.redis.quit()]);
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
        Closer,
      ],
      exports: [ENV, PRISMA, REDIS, TenantDb],
    };
  }
}
