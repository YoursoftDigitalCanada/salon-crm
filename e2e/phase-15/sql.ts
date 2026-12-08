// Direct SQL for the Phase 15 (Dev B) specs: rows the dashboard and reports count that the app makes in long flows
// (paid sales, reviews, calls, WhatsApp messages). Same as e2e/support/db.ts, but the database comes from E2E_DB when
// set (a private run's own database), else the suite's salon_crm_e2e.
import os from "node:os";
import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pg = require(require.resolve("pg", { paths: [path.resolve(__dirname, "../../apps/api")] })) as {
  Client: new (o: { connectionString: string }) => { connect(): Promise<void>; query(q: string, p: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
};

export async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const u = new URL(process.env.PG_SUPER_URL ?? `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
  u.pathname = `/${process.env.E2E_DB ?? "salon_crm_e2e"}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return (await c.query(query, params)).rows as T[];
  } finally {
    await c.end();
  }
}
