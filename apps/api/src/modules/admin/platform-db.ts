// Phase 16 (Dev B): the super-admin's own database connection (PLAN.md §4 "Super-admin": a separate platform
// connection role with BYPASSRLS, only on /v1/admin/*). Role app_platform reads every salon's rows but no password,
// 2FA secret or token, and writes only platform rows (announcements, impersonation sessions, audit rows): see
// packages/db/prisma/migrations/20261211000500_super_admin. Used by this module only.
import { Inject, Injectable, type OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import { createPrisma, type PrismaClient } from "@salon/db";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";

@Injectable()
export class PlatformDb implements OnModuleDestroy {
  private readonly client: PrismaClient | null;

  constructor(@Inject(ENV) env: Env) {
    this.client = env.DATABASE_PLATFORM_URL
      ? createPrisma({ url: env.DATABASE_PLATFORM_URL, poolMax: 5, queryTimeoutMs: 15_000, applicationName: "salon-api-platform" })
      : null;
  }

  get configured(): boolean {
    return this.client !== null;
  }

  /** Without DATABASE_PLATFORM_URL every admin route is refused (503). */
  assertConfigured(): void {
    if (!this.client) throw new ServiceUnavailableException({ code: "ADMIN_DISABLED", message: "The admin panel isn't set up on this server (DATABASE_PLATFORM_URL)" });
  }

  /** The platform client (throws 503 when it isn't set up). */
  get db(): PrismaClient {
    this.assertConfigured();
    return this.client!;
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.$disconnect();
  }
}
