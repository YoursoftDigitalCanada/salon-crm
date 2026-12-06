import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/client";

export interface DbOptions {
  /** postgres:// URL. The API/voice/worker connect as app_user (RLS applies); admin paths as app_admin. */
  url: string;
  poolMax?: number;
  queryTimeoutMs?: number;
  applicationName?: string;
}

/** Same adapter settings as the AI agent platform's PrismaService, so ported code behaves the same. */
export function createPrisma(opts: DbOptions): PrismaClient {
  const timeout = opts.queryTimeoutMs ?? 5_000;
  const adapter = new PrismaPg({
    connectionString: opts.url,
    max: opts.poolMax ?? 20,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    query_timeout: timeout,
    statement_timeout: timeout,
    application_name: opts.applicationName ?? "salon-crm",
    // The adapter sends DateTime values without an offset, so Postgres reads them in the session time zone.
    // Pin it to UTC so stored instants are right whatever the server's or machine's zone (caught by the DST test).
    options: "-c TimeZone=UTC",
  });
  return new PrismaClient({ adapter });
}
