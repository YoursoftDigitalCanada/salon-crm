import pg from "pg";
import { createPrisma } from "../src/client";
import { pgErrorCode } from "../src/errors";
import { seedDemo, type DemoIds } from "../src/seed/demo";
import type { PrismaClient } from "../generated/client";

export interface Harness {
  /** app_user: RLS applies. What the API, voice service and worker use. */
  app: PrismaClient;
  /** app_admin: BYPASSRLS. Super-admin paths only. */
  admin: PrismaClient;
  /** superuser/owner, plain pg, for catalog checks and setup. */
  owner: pg.Client;
  ids: DemoIds;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} missing: jest globalSetup did not run`);
  return v;
}

export async function openHarness(opts: { seed?: boolean; poolMax?: number } = {}): Promise<Harness> {
  const app = createPrisma({ url: env("TEST_APP_URL"), poolMax: opts.poolMax ?? 10, queryTimeoutMs: 20_000 });
  const admin = createPrisma({ url: env("TEST_ADMIN_URL"), poolMax: 4, queryTimeoutMs: 20_000 });
  const owner = new pg.Client({ connectionString: env("TEST_OWNER_URL") });
  await owner.connect();
  const ids = opts.seed === false ? (undefined as unknown as DemoIds) : await seedDemo(admin, app);
  return { app, admin, owner, ids };
}

export async function closeHarness(h: Harness | undefined): Promise<void> {
  if (!h) return;
  await Promise.all([h.app.$disconnect(), h.admin.$disconnect(), h.owner.end()]);
}

/** Await a promise that must fail with the given Postgres SQLSTATE. */
export async function expectPgError(p: Promise<unknown>, code: string): Promise<void> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  if (err === undefined) throw new Error(`expected SQLSTATE ${code}, but the query succeeded`);
  const got = pgErrorCode(err);
  if (got !== code) throw new Error(`expected SQLSTATE ${code}, got ${got}: ${String((err as Error).message).slice(-400)}`);
}

/** Tables with a tenant_id column, as the database sees them (the source of truth for the meta-tests). */
export async function tenantColumnTables(owner: pg.Client): Promise<string[]> {
  const r = await owner.query<{ t: string }>(
    `SELECT c.table_name AS t FROM information_schema.columns c
     JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
     WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE' ORDER BY 1`,
  );
  return r.rows.map((x) => x.t);
}

/** tenant_id tables with hand-written policies instead of the standard tenant_isolation one. */
export const PLATFORM_TABLES = ["memberships", "audit_logs"];

export function at(base: Date, minutes: number): Date {
  return new Date(base.getTime() + minutes * 60_000);
}
