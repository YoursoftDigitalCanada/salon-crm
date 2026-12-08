// Direct SQL on the E2E database, for rows the app can't make yet (products before inventory, Phase 9). Connects as
// the local superuser, as packages/db/scripts/test-db.cjs does (PG_SUPER_URL, else your OS user on localhost).
import os from "node:os";
import path from "node:path";

// pg lives in the API's dependencies, as in start-api.cjs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pg = require(require.resolve("pg", { paths: [path.resolve(__dirname, "../../apps/api")] })) as {
  Client: new (o: { connectionString: string }) => { connect(): Promise<void>; query(q: string, p: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
};

export async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const u = new URL(process.env.PG_SUPER_URL ?? `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
  // E2E_DB: a private run's own database (parallel agents); the suite itself always uses salon_crm_e2e.
  u.pathname = `/${process.env.E2E_DB ?? "salon_crm_e2e"}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return (await c.query(query, params)).rows as T[];
  } finally {
    await c.end();
  }
}
