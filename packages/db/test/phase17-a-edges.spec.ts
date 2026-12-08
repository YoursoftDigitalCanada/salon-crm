// Phase 17 QA (Dev A's security pass), database side: the functions moved to app_worker, what app_worker can and can't
// do (no RLS bypass, no other roles, nothing without the tenant setting), SECURITY DEFINER hygiene, the
// 20261212000700_security_pass guard on webhooks_out, and secrets at rest. Probes print with a "PROBE" prefix.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { DEMO } from "../src/seed/demo";
import { closeHarness, openHarness, tenantColumnTables, type Harness } from "./support";

const probe = (msg: string, data?: unknown) => console.log(`PROBE ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);

let h: Harness | undefined;
let app: pg.Client | undefined;
let worker: pg.Client | undefined;
beforeAll(async () => {
  h = await openHarness();
  app = new pg.Client({ connectionString: process.env.TEST_APP_URL });
  worker = new pg.Client({ connectionString: process.env.TEST_WORKER_URL });
  await Promise.all([app.connect(), worker.connect()]);
});
afterAll(async () => {
  await Promise.all([app?.end(), worker?.end()]);
  await closeHarness(h);
  h = undefined;
  app = undefined;
  worker = undefined;
});

/** A raw pg query that must fail with this SQLSTATE (support.ts's expectPgError reads Prisma errors only). */
async function expectPgError(p: Promise<unknown>, code: string): Promise<void> {
  let err: { code?: string; message?: string } | undefined;
  try {
    await p;
  } catch (e) {
    err = e as { code?: string; message?: string };
  }
  if (!err) throw new Error(`expected SQLSTATE ${code}, but the query succeeded`);
  if (err.code !== code) throw new Error(`expected SQLSTATE ${code}, got ${err.code}: ${err.message}`);
}

const rows = async <T>(sql: string, params: unknown[] = []) => (await h!.owner.query(sql, params)).rows as T[];
/** Run as a role inside a transaction with the salon setting (as withTenant does), then roll back. */
async function asTenant<T>(c: pg.Client, tenantId: string | null, fn: () => Promise<T>): Promise<T> {
  await c.query("BEGIN");
  try {
    if (tenantId) await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    return await fn();
  } finally {
    await c.query("ROLLBACK");
  }
}

describe("functions moved to app_worker (review finding 10)", () => {
  const MOVED = ["app_rpt_tenants()", "app_rpt_refresh()", "app_rpt_refreshed_at('rpt_client_visits')"];

  it("app_user gets 42501 for each; app_worker runs each", async () => {
    for (const call of MOVED) {
      await expectPgError(app!.query(`SELECT * FROM ${call}`), "42501");
      await expect(worker!.query(`SELECT * FROM ${call}`)).resolves.toBeDefined();
    }
  });

  it("PUBLIC has no EXECUTE on them (so no other login gets them by default)", async () => {
    const r = await rows<{ f: string; pub: boolean; platform: boolean }>(
      `SELECT p.oid::regprocedure::text AS f,
              EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS pub,
              has_function_privilege('app_platform', p.oid, 'EXECUTE') AS platform
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('app_rpt_tenants', 'app_rpt_refresh', 'app_rpt_refreshed_at') ORDER BY 1`,
    );
    expect(r.length).toBe(3);
    expect(r.filter((x) => x.pub || x.platform)).toEqual([]);
  });

  it("the functions kept for app_user because the API calls them are still app_user's (no regression for the API)", async () => {
    for (const f of ["app_wa_cost_tenants", "app_team_whatsapp_tenants", "app_rpt_refresh_state"]) {
      const ok = (await rows<{ ok: boolean }>(`SELECT bool_and(has_function_privilege('app_user', p.oid, 'EXECUTE')) AS ok FROM pg_proc p WHERE p.proname = $1`, [f]))[0]!.ok;
      expect([f, ok]).toEqual([f, true]);
    }
  });

  it("a worker-only cross-salon function that returns personal data (app_leads_phone_backfill: every salon's lead phones) is not app_user's", async () => {
    // Salon B has a lead whose phone isn't normalised yet (what the backfill is for).
    const B = (await rows<{ id: string }>("SELECT id FROM tenants WHERE id <> $1 AND deleted_at IS NULL ORDER BY id LIMIT 1", [DEMO.glow.id]))[0]!.id;
    const phone = `+1514555${String(Date.now() % 10_000).padStart(4, "0")}`;
    const lead = (await rows<{ id: string }>("INSERT INTO leads (tenant_id, name, phone, phone_e164) VALUES ($1, 'QA Lead', $2, NULL) RETURNING id", [B, phone]))[0]!.id;
    try {
      // app_user (the API's and voice service's login) with salon A set, or with no salon at all.
      const leak = await asTenant(app!, DEMO.glow.id, async () => {
        try {
          return (await app!.query("SELECT tenant_id, phone FROM app_leads_phone_backfill(NULL, 1000)")).rows.filter((r: { phone: string }) => r.phone === phone);
        } catch (e) {
          return (e as { code?: string }).code;
        }
      });
      probe("app_user (salon A set) SELECT app_leads_phone_backfill: salon B's lead phone", { result: leak });
      expect(leak).toBe("42501");
    } finally {
      await h!.owner.query("DELETE FROM leads WHERE id = $1", [lead]);
    }
  });

  it("PROBE: app_user-executable cross-salon functions that only the worker calls (by source search)", async () => {
    const ROOT = resolve(__dirname, "../../..");
    const fns = (await rows<{ f: string }>(`SELECT DISTINCT p.proname AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND has_function_privilege('app_user', p.oid, 'EXECUTE') ORDER BY 1`)).map((x) => x.f);
    const { execFileSync } = await import("node:child_process");
    const grep = (f: string, dirs: string[]) => {
      try {
        return execFileSync("grep", ["-rlw", f, ...dirs.map((d) => resolve(ROOT, d))], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    };
    const workerOnly = fns.filter((f) => grep(f, ["apps/api/src", "apps/voice/src", "packages/db/src", "packages/domain/src"]) === 0 && grep(f, ["apps/worker/src"]) > 0);
    probe("app_user may run these, but only apps/worker calls them", workerOnly);
    expect(Array.isArray(workerOnly)).toBe(true);
  });
});

describe("app_worker's own rights", () => {
  it("is NOBYPASSRLS, not superuser, and holds no role beyond app_user (no admin, platform or pg_* data roles)", async () => {
    const [r] = await rows<{ bypass: boolean; sup: boolean; inherit: boolean }>("SELECT rolbypassrls AS bypass, rolsuper AS sup, rolinherit AS inherit FROM pg_roles WHERE rolname = 'app_worker'");
    expect([r!.bypass, r!.sup]).toEqual([false, false]);
    const held = await rows<{ r: string }>(
      `SELECT b.rolname AS r FROM pg_roles b WHERE pg_has_role('app_worker', b.oid, 'MEMBER') AND b.rolname <> 'app_worker' ORDER BY 1`,
    );
    expect(held.map((x) => x.r)).toEqual(["app_user"]);
    const members = await rows<{ r: string }>(`SELECT m.rolname AS r FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member WHERE a.roleid = 'app_worker'::regrole ORDER BY 1`);
    probe("roles that are members of app_worker", members.map((x) => x.r));
    expect(members.map((x) => x.r)).not.toContain("app_user");
  });

  it("can't become app_admin or app_platform, and can't switch row security off to read past the policies", async () => {
    for (const role of ["app_admin", "app_platform"]) await expectPgError(worker!.query(`SET ROLE ${role}`), "42501");
    await worker!.query("RESET ROLE");
    await worker!.query("SET row_security = off");
    try {
      await expectPgError(worker!.query("SELECT count(*) FROM clients"), "42501");
    } finally {
      await worker!.query("RESET row_security");
    }
  });

  it("without the salon setting it reads no row of any salon table (exactly what app_user sees)", async () => {
    const tables = await tenantColumnTables(h!.owner);
    expect(tables.length).toBeGreaterThan(50);
    const seen: Array<[string, number, number]> = [];
    for (const t of tables) {
      const w = Number((await worker!.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n);
      const a = Number((await app!.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n);
      if (w !== 0 || a !== 0) seen.push([t, w, a]);
    }
    expect(seen).toEqual([]);
  });

  it("with salon A set it sees none of B's rows in any salon table, and can't write a row for B", async () => {
    const A = DEMO.glow.id;
    const tables = await tenantColumnTables(h!.owner);
    const leaks = await asTenant(worker!, A, async () => {
      const out: string[] = [];
      for (const t of tables) {
        const n = Number((await worker!.query(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id <> $1::uuid`, [A])).rows[0].n);
        if (n) out.push(`${t}:${n}`);
      }
      return out;
    });
    expect(leaks).toEqual([]);
    const B = (await rows<{ id: string }>("SELECT id FROM tenants WHERE id <> $1 AND deleted_at IS NULL LIMIT 1", [A]))[0]!.id;
    await worker!.query("BEGIN");
    try {
      await worker!.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      await expectPgError(worker!.query("INSERT INTO clients (tenant_id, first_name) VALUES ($1, 'Mallory')", [B]), "42501");
    } finally {
      await worker!.query("ROLLBACK");
    }
  });
});

describe("SECURITY DEFINER hygiene", () => {
  it("every SECURITY DEFINER function app_user or app_worker may run pins its search_path", async () => {
    const r = await rows<{ f: string }>(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
          AND (has_function_privilege('app_user', p.oid, 'EXECUTE') OR has_function_privilege('app_worker', p.oid, 'EXECUTE'))
          AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
        ORDER BY 1`,
    );
    expect(r.map((x) => x.f)).toEqual([]);
  });

  it("neither app_user nor app_worker may create objects in schema public (or anywhere on a definer's search_path)", async () => {
    const r = await rows<{ role: string; pub: boolean; db: boolean }>(
      `SELECT r AS role, has_schema_privilege(r, 'public', 'CREATE') AS pub, has_database_privilege(r, current_database(), 'CREATE') AS db FROM unnest(ARRAY['app_user', 'app_worker']) r`,
    );
    probe("CREATE rights", r);
    expect(r.filter((x) => x.pub)).toEqual([]);
  });

  it("app_worker owns nothing and no SECURITY DEFINER function is owned by it", async () => {
    expect(await rows("SELECT p.proname FROM pg_proc p WHERE p.proowner = 'app_worker'::regrole")).toEqual([]);
    expect(await rows("SELECT c.relname FROM pg_class c WHERE c.relowner = 'app_worker'::regrole")).toEqual([]);
  });
});

describe("20261212000700_security_pass: the webhooks_out guard", () => {
  const sql = readFileSync(resolve(__dirname, "../prisma/migrations/20261212000700_security_pass/migration.sql"), "utf8");
  const guard = /DO \$\$\s*BEGIN\s*IF EXISTS \(SELECT 1 FROM webhooks_out\)[\s\S]*?END\s*\$\$;/.exec(sql)?.[0];

  it("raises over a table with rows and passes over an empty one (run in a scratch schema)", async () => {
    expect(guard).toBeDefined();
    const o = h!.owner;
    await o.query("DROP SCHEMA IF EXISTS qa17a_guard CASCADE; CREATE SCHEMA qa17a_guard; CREATE TABLE qa17a_guard.webhooks_out (id int, secret text)");
    try {
      await o.query("SET search_path = qa17a_guard");
      await expect(o.query(guard!)).resolves.toBeDefined();
      await o.query("INSERT INTO qa17a_guard.webhooks_out VALUES (1, 'whsec_plain')");
      await expect(o.query(guard!)).rejects.toThrow(/webhooks_out has rows/);
    } finally {
      await o.query("RESET search_path");
      await o.query("DROP SCHEMA qa17a_guard CASCADE");
    }
  });

  it("the guard comes before the rename in the file (it can't run after the damage)", () => {
    expect(sql.indexOf("IF EXISTS (SELECT 1 FROM webhooks_out)")).toBeLessThan(sql.indexOf("RENAME COLUMN secret TO secret_enc"));
  });

  it("webhooks_out.secret_enc keeps the column privileges the plaintext one had (app_platform still can't read it)", async () => {
    const r = await rows<{ p: boolean }>("SELECT has_column_privilege('app_platform', 'webhooks_out', 'secret_enc', 'SELECT') AS p");
    expect(r[0]!.p).toBe(false);
  });
});

describe("secrets at rest (seeded database)", () => {
  it("every *_enc column is text and every value has encrypt()'s shape", async () => {
    const cols = await rows<{ t: string; c: string; d: string }>("SELECT table_name AS t, column_name AS c, data_type AS d FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%\\_enc' ORDER BY 1, 2");
    const bad: string[] = [];
    let n = 0;
    for (const { t, c, d } of cols) {
      if (!/text|character/.test(d)) {
        bad.push(`${t}.${c}:${d}`);
        continue;
      }
      for (const { v } of await rows<{ v: string }>(`SELECT "${c}" AS v FROM "${t}" WHERE "${c}" IS NOT NULL`)) {
        n++;
        const b = Buffer.from(v, "base64");
        if (b.toString("base64") !== v || b.length < 29) bad.push(`${t}.${c}`);
      }
    }
    probe("*_enc in the seeded db", { columns: cols.length, values: n });
    expect(bad).toEqual([]);
  });

  it("PROBE: credential-like column names that are neither *_enc nor *_hash (wider net than the reviewed regex)", async () => {
    const r = await rows<{ c: string }>(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name ~ '(secret|token|passw|key|credential|cookie|otp_code|pin_code|iban|card_number|account_number|webhook_url|signing)'
          AND column_name !~ '(_enc|_hash|_id|_ids)$' ORDER BY 1`,
    );
    probe("credential-like plaintext columns", r.map((x) => x.c));
    expect(Array.isArray(r)).toBe(true);
  });
});
