// QA edge cases for Phase 16 (Dev B): the app_platform role (the super-admin's BYPASSRLS connection) and the new tables.
// Brief: it never reads a password hash, a TOTP secret, a refresh/auth token, an OAuth account or an encrypted provider
// secret (integration configs, WhatsApp tokens and PIN, calendar tokens) — neither by naming the column nor by SELECT *;
// it writes nothing but announcements, impersonation_sessions and audit_logs; app_user still sees one salon; and
// re-running the setup and the grant functions (as every later migration does) changes nothing.
import { execFileSync } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { withTenant, withUser } from "../src/tenant";
import { closeHarness, expectPgError, openHarness, type Harness } from "./support";

let h: Harness;
let pf: pg.Client;

/** Runs as app_platform; resolves to the SQLSTATE on failure, "ok" on success. */
async function as(c: pg.Client, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await c.query(sql, params);
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

/** Columns that hold a credential or a provider secret (encrypted or hashed), as [table, column]. */
const SECRET_COLUMNS: Array<[string, string]> = [
  ["users", "password_hash"],
  ["users", "totp_secret_enc"],
  ["integrations", "config_enc"],
  ["channel_accounts", "config_enc"],
  ["webhooks_out", "secret_enc"], // Phase 17: renamed from secret (encrypted at rest); channel_accounts.webhook_secret dropped
  ["wa_accounts", "access_token_enc"], // the WhatsApp token and the number's 2-step PIN (JSON, encrypted)
  ["wa_accounts", "flow_key_enc"],
  ["wa_accounts", "own_app_enc"], // Phase 18C: the salon's own Meta app secret and webhook verify token (JSON, encrypted)
  ["staff", "gcal_refresh_token_enc"],
  ["staff", "gcal_channel_token_hash"],
  ["staff", "ics_token_hash"],
  ["api_keys", "key_hash"],
  ["appointments", "manage_token_hash"],
  ["team_whatsapp", "code_hash"],
];
const NO_ACCESS_TABLES = ["refresh_tokens", "auth_tokens", "oauth_accounts", "_prisma_migrations"];
const WRITABLE: Record<string, string[]> = {
  announcements: ["INSERT", "UPDATE", "DELETE"],
  impersonation_sessions: ["INSERT", "UPDATE"],
  audit_logs: ["INSERT"],
};

beforeAll(async () => {
  h = await openHarness();
  pf = new pg.Client({ connectionString: process.env.TEST_PLATFORM_URL });
  await pf.connect();
});
afterAll(async () => {
  await pf?.end();
  await closeHarness(h);
});

describe("app_platform never reads a secret", () => {
  it("no SELECT on any secret column (column grants)", async () => {
    const readable: string[] = [];
    for (const [t, c] of SECRET_COLUMNS) {
      const r = await h.owner.query(`SELECT has_column_privilege('app_platform', $1, $2, 'SELECT') AS ok`, [t, c]);
      if (r.rows[0].ok) readable.push(`${t}.${c}`);
    }
    expect(readable).toEqual([]);
  });

  it("no access at all to sessions, email tokens, OAuth accounts, migrations", async () => {
    for (const t of NO_ACCESS_TABLES) {
      const r = await h.owner.query(
        `SELECT has_table_privilege('app_platform', $1, 'SELECT') AS s, has_table_privilege('app_platform', $1, 'INSERT') AS i,
                has_table_privilege('app_platform', $1, 'UPDATE') AS u, has_table_privilege('app_platform', $1, 'DELETE') AS d`,
        [t],
      );
      expect([t, r.rows[0]]).toEqual([t, { s: false, i: false, u: false, d: false }]);
      expect([t, await as(pf, `SELECT count(*) FROM ${t}`)]).toEqual([t, "42501"]);
    }
  });

  it("SELECT * on every table holding a secret is refused; naming a secret column is refused", async () => {
    const tables = [...new Set(SECRET_COLUMNS.map(([t]) => t))];
    const got = [] as Array<[string, string]>;
    for (const t of tables) got.push([`SELECT * FROM ${t}`, await as(pf, `SELECT * FROM ${t} LIMIT 1`)]);
    for (const [t, c] of SECRET_COLUMNS) got.push([`SELECT ${c} FROM ${t}`, await as(pf, `SELECT ${c} FROM ${t} LIMIT 1`)]);
    // Sneakier ways to reach a whole row: row-to-json, a table-valued reference, a join.
    got.push(["row_to_json(users)", await as(pf, `SELECT row_to_json(u) FROM users u LIMIT 1`)]);
    got.push(["users.* in a join", await as(pf, `SELECT u.* FROM memberships m JOIN users u ON u.id = m.user_id LIMIT 1`)]);
    got.push(["to_jsonb(wa_accounts)", await as(pf, `SELECT to_jsonb(w) FROM wa_accounts w LIMIT 1`)]);
    expect(got.filter(([, code]) => code !== "42501")).toEqual([]);
  });

  it("sweep: no table or view column whose name looks like a credential is SELECT-able", async () => {
    const r = await h.owner.query<{ t: string; c: string }>(
      `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
        WHERE c.table_schema = 'public'
          AND (c.column_name ~ '(password|secret|_enc$|_hash$|token)' OR c.column_name IN ('pin', 'otp', 'api_key'))
          AND c.column_name NOT IN ('token_count', 'tokens_in', 'tokens_out', 'input_tokens', 'output_tokens')
          AND has_column_privilege('app_platform', format('%I', c.table_name), c.column_name, 'SELECT')
        ORDER BY 1, 2`,
    );
    expect(r.rows.map((x) => `${x.t}.${x.c}`)).toEqual([]);
  });

  it("the safe user columns still work (the panel needs them), and a seeded secret isn't reachable through them", async () => {
    await h.owner.query(`UPDATE users SET totp_secret_enc = 'qa16-secret' WHERE id = $1`, [h.ids.userIds.glowOwner]);
    try {
      const r = await pf.query(`SELECT id, email, name, phone, is_platform_admin, deleted_at FROM users WHERE id = $1`, [h.ids.userIds.glowOwner]);
      expect(r.rows).toHaveLength(1);
      expect(JSON.stringify(r.rows)).not.toContain("qa16-secret");
    } finally {
      await h.owner.query(`UPDATE users SET totp_secret_enc = NULL WHERE id = $1`, [h.ids.userIds.glowOwner]);
    }
  });
});

describe("app_platform writes only platform rows", () => {
  it("per table: only announcements (I/U/D), impersonation_sessions (I/U) and audit_logs (I) are writable; TRUNCATE/REFERENCES/TRIGGER nowhere", async () => {
    const r = await h.owner.query<{ t: string; p: string }>(
      `SELECT c.relname AS t, p.priv AS p FROM pg_class c
         CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(priv)
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m')
          AND has_table_privilege('app_platform', c.oid, p.priv)
        ORDER BY 1, 2`,
    );
    const got: Record<string, string[]> = {};
    for (const x of r.rows) (got[x.t] ??= []).push(x.p);
    const want = Object.fromEntries(Object.entries(WRITABLE).map(([t, ps]) => [t, [...ps].sort()]));
    expect(got).toEqual(want);
    // Column-level write grants anywhere (e.g. UPDATE (status) on tenants) would slip past the table check.
    const cols = await h.owner.query(
      `SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges
        WHERE grantee = 'app_platform' AND privilege_type <> 'SELECT' AND table_name NOT IN ('announcements','impersonation_sessions','audit_logs')`,
    );
    expect(cols.rows).toEqual([]);
  });

  it("real write attempts are refused", async () => {
    const g = h.ids.glow.tenantId;
    const tries: Array<[string, string, unknown[]?]> = [
      ["insert tenant", `INSERT INTO tenants (name, slug, timezone) VALUES ('x', 'qa16-x', 'UTC')`],
      ["update tenant flags", `UPDATE tenants SET feature_flags = '{"early_access": true}' WHERE id = $1`, [g]],
      ["update tenant status", `UPDATE tenants SET status = 'suspended' WHERE id = $1`, [g]],
      ["update membership", `UPDATE memberships SET role = 'owner' WHERE tenant_id = $1`, [g]],
      ["update user", `UPDATE users SET is_platform_admin = true WHERE id = $1`, [h.ids.userIds.glowOwner]],
      ["delete client", `DELETE FROM clients WHERE tenant_id = $1`, [g]],
      ["insert subscription", `INSERT INTO subscriptions (tenant_id, provider, status) VALUES ($1, 'stripe', 'active')`, [g]],
      ["update audit", `UPDATE audit_logs SET action = 'x' WHERE tenant_id = $1`, [g]],
      ["delete audit", `DELETE FROM audit_logs WHERE tenant_id = $1`, [g]],
      ["truncate audit", `TRUNCATE audit_logs`],
      ["delete impersonation", `DELETE FROM impersonation_sessions`],
      ["truncate announcements", `TRUNCATE announcements`],
      ["insert dismissal", `INSERT INTO announcement_dismissals (announcement_id, user_id) SELECT id, $1 FROM announcements LIMIT 1`, [h.ids.userIds.glowOwner]],
      ["create table", `CREATE TABLE qa16_x (id int)`],
      ["create function", `CREATE FUNCTION qa16_f() RETURNS int LANGUAGE sql AS 'SELECT 1'`],
      ["insert refresh token", `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES ($1, gen_random_uuid(), 'x', now())`, [h.ids.userIds.glowOwner]],
    ];
    const got = [] as Array<[string, string]>;
    for (const [label, sql, params] of tries) got.push([label, await as(pf, sql, params)]);
    expect(got.filter(([, code]) => code !== "42501")).toEqual([]);
  });

  it("no role membership, no SET ROLE to the app's roles, no schema CREATE, no sequence UPDATE, no writing SECURITY DEFINER function", async () => {
    const m = await h.owner.query(`SELECT r.rolname FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles u ON u.oid = a.member WHERE u.rolname = 'app_platform'`);
    expect(m.rows).toEqual([]);
    for (const role of ["app_user", "app_admin", "postgres"]) expect([role, await as(pf, `SET ROLE ${role}`)]).toEqual([role, expect.stringMatching(/^(42501|22023|42704)$/)]);
    await as(pf, "RESET ROLE");
    const s = await h.owner.query(`SELECT has_schema_privilege('app_platform', 'public', 'CREATE') AS c`);
    expect(s.rows[0].c).toBe(false);
    const seqs = await h.owner.query(`SELECT c.relname FROM pg_class c WHERE c.relkind = 'S' AND c.relnamespace = 'public'::regnamespace AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('app_platform', c.oid, 'UPDATE') ELSE false END`);
    expect(seqs.rows).toEqual([]);
    const definers = await h.owner.query(
      `SELECT p.proname, p.provolatile AS v FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND has_function_privilege('app_platform', p.oid, 'EXECUTE') ORDER BY 1`,
    );
    // Changed after the billing review: app_plan_subscribers (STABLE, read-only counts) is granted to app_platform on
    // purpose. What matters is that no SECURITY DEFINER function it may run can write (VOLATILE).
    expect(definers.rows.filter((x) => x.v === "v")).toEqual([]);
    expect(definers.rows.map((x) => x.proname)).toEqual(["app_plan_subscribers"]);
  });

  it("calling the grant functions as app_platform doesn't widen its own rights", async () => {
    for (const f of ["app_grant_platform", "app_grant_all", "app_secure_all"]) await as(pf, `SELECT ${f}()`);
    expect(await as(pf, `UPDATE tenants SET status = 'suspended' WHERE id = $1`, [h.ids.glow.tenantId])).toBe("42501");
    expect(await as(pf, `SELECT password_hash FROM users LIMIT 1`)).toBe("42501");
  });

  it("its own writes are checked: an impersonation can't target the admin, end before it starts, or carry a 2-char reason", async () => {
    const base = [h.ids.glow.tenantId, h.ids.platformAdminId, h.ids.userIds.glowOwner];
    expect(await as(pf, `INSERT INTO impersonation_sessions (tenant_id, admin_user_id, target_user_id, reason, expires_at) VALUES ($1, $2, $3, 'ab', now() + interval '15 minutes')`, base)).toBe("23514");
    expect(await as(pf, `INSERT INTO impersonation_sessions (tenant_id, admin_user_id, target_user_id, reason, started_at, expires_at) VALUES ($1, $2, $3, 'fine', now(), now() - interval '1 minute')`, base)).toBe("23514");
    expect(await as(pf, `INSERT INTO impersonation_sessions (tenant_id, admin_user_id, target_user_id, reason, expires_at, end_reason) VALUES ($1, $2, $3, 'fine', now() + interval '1 minute', 'whatever')`, base)).toBe("23514");
    expect(await as(pf, `INSERT INTO announcements (title, body, starts_at) VALUES ('', 'b', now())`)).toBe("23514");
    expect(await as(pf, `INSERT INTO announcements (title, body, starts_at) VALUES ($1, 'b', now())`, ["t".repeat(121)])).toBe("23514");
    expect(await as(pf, `INSERT INTO announcements (title, body, starts_at, ends_at) VALUES ('t', 'b', now(), now())`)).toBe("23514");
  });
});

describe("app_user still sees one salon; the new tables don't leak", () => {
  it("impersonation sessions: another salon's are invisible, can't be made for another salon, can't be deleted", async () => {
    const g = h.ids.glow.tenantId;
    const u = h.ids.urban.tenantId;
    const r = await pf.query(
      `INSERT INTO impersonation_sessions (tenant_id, admin_user_id, target_user_id, reason, expires_at) VALUES ($1, $2, $3, 'qa16 urban', now() + interval '10 minutes') RETURNING id`,
      [u, h.ids.platformAdminId, h.ids.userIds.urbanOwner],
    );
    const id = r.rows[0].id as string;
    expect(await withTenant(h.app, g, (tx) => tx.impersonationSession.count({ where: { id } }))).toBe(0);
    expect(await withTenant(h.app, g, (tx) => tx.impersonationSession.updateMany({ where: { id }, data: { endedAt: new Date(), endReason: "stopped" } }))).toEqual({ count: 0 });
    await expectPgError(
      withTenant(h.app, g, (tx) =>
        tx.impersonationSession.create({ data: { tenantId: u, adminUserId: h.ids.platformAdminId, targetUserId: h.ids.userIds.urbanOwner, reason: "cross", expiresAt: new Date(Date.now() + 60_000) } }),
      ),
      "42501",
    );
    expect(await h.app.impersonationSession.count()).toBe(0);
    await expectPgError(withTenant(h.app, u, (tx) => tx.impersonationSession.deleteMany({ where: { id } })), "42501");
    expect((await h.owner.query(`SELECT ended_at FROM impersonation_sessions WHERE id = $1`, [id])).rows[0].ended_at).toBeNull();
  });

  it("the platform's tenant-less audit rows (admin.viewed about a salon) are invisible to that salon's people", async () => {
    const g = h.ids.glow.tenantId;
    await pf.query(`INSERT INTO audit_logs (tenant_id, user_id, action, entity, entity_id, diff) VALUES (NULL, $1, 'admin.viewed', 'tenant', $2, '{"route":"/api/v1/admin/tenants/:id"}')`, [h.ids.platformAdminId, g]);
    const seen = await withTenant(h.app, g, (tx) => tx.auditLog.count({ where: { action: "admin.viewed" } }), { userId: h.ids.userIds.glowOwner });
    expect(seen).toBe(0);
    expect(await withUser(h.app, h.ids.userIds.glowOwner, (tx) => tx.auditLog.count({ where: { action: "admin.viewed" } }))).toBe(0);
    // The admin themself, through the app's own role, would see them (their own tenant-less rows): by design.
    expect(await withUser(h.app, h.ids.platformAdminId, (tx) => tx.auditLog.count({ where: { action: "admin.viewed" } }))).toBeGreaterThan(0);
  });

  it("app_user with one salon set sees no other salon's rows in any tenant table (sample of the big ones)", async () => {
    const g = h.ids.glow.tenantId;
    for (const t of ["clients", "appointments", "sales", "staff", "audit_logs", "memberships", "subscriptions", "platform_invoices", "wa_accounts", "integrations", "impersonation_sessions"]) {
      const n = await withTenant(h.app, g, async (tx) => (await tx.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id IS DISTINCT FROM $1::uuid AND tenant_id IS NOT NULL`, g))[0]!.n);
      expect([t, n]).toEqual([t, 0]);
    }
  });

  it("probe: app_admin (the app's other BYPASSRLS role) can't erase impersonation sessions or audit rows either", async () => {
    const r = await h.owner.query(
      `SELECT has_table_privilege('app_admin', 'impersonation_sessions', 'DELETE') AS imp_del,
              has_table_privilege('app_admin', 'audit_logs', 'DELETE') AS audit_del,
              has_table_privilege('app_admin', 'audit_logs', 'UPDATE') AS audit_upd`,
    );
    expect(r.rows[0]).toEqual({ imp_del: false, audit_del: false, audit_upd: false });
  });
});

describe("re-running setup and grants is idempotent", () => {
  async function snapshot(): Promise<string> {
    const t = await h.owner.query(
      `SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee IN ('app_platform','app_user','app_admin') AND table_schema = 'public' ORDER BY 1, 2, 3`,
    );
    const c = await h.owner.query(
      `SELECT grantee, table_name, column_name, privilege_type FROM information_schema.column_privileges
        WHERE grantee = 'app_platform' AND table_schema = 'public' ORDER BY 1, 2, 3, 4`,
    );
    const pol = await h.owner.query(`SELECT tablename, policyname, qual, with_check FROM pg_policies WHERE tablename IN ('announcement_dismissals','impersonation_sessions','audit_logs') ORDER BY 1, 2`);
    const con = await h.owner.query(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid IN ('impersonation_sessions'::regclass, 'announcements'::regclass, 'announcement_dismissals'::regclass) ORDER BY 1`);
    const role = await h.owner.query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'app_platform'`);
    return JSON.stringify({ t: t.rows, c: c.rows, pol: pol.rows, con: con.rows, role: role.rows });
  }

  it("app_secure_all() and the role DO block twice, then setup-local and prisma migrate deploy again: nothing changes", async () => {
    const before = await snapshot();
    for (let i = 0; i < 2; i++) {
      await h.owner.query(`SELECT app_secure_all()`);
      await h.owner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_platform') THEN CREATE ROLE app_platform NOLOGIN BYPASSRLS; END IF; END $$`);
    }
    expect(await snapshot()).toEqual(before);

    const ownerUrl = new URL(process.env.TEST_OWNER_URL!);
    const dbName = ownerUrl.pathname.slice(1);
    const superUrl = new URL(ownerUrl.toString());
    superUrl.pathname = "/postgres";
    const root = path.resolve(__dirname, "..");
    execFileSync("node", ["scripts/setup-local.mjs"], { cwd: root, env: { ...process.env, SETUP_URL: superUrl.toString(), SETUP_DATABASES: dbName }, stdio: "pipe" });
    const out = execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], { cwd: root, env: { ...process.env, DATABASE_OWNER_URL: ownerUrl.toString() }, stdio: "pipe" }).toString();
    expect(out).toMatch(/No pending migrations|already in sync|0 migrations/i);
    expect(await snapshot()).toEqual(before);
    // And the role still works as itself afterwards (setup-local re-set its password to the same local value).
    const again = new pg.Client({ connectionString: process.env.TEST_PLATFORM_URL });
    await again.connect();
    try {
      expect((await again.query(`SELECT current_user::text AS u`)).rows[0].u).toBe("app_platform");
      expect(await as(again, `SELECT password_hash FROM users LIMIT 1`)).toBe("42501");
    } finally {
      await again.end();
    }
  });

  it("the app still can't delete an impersonation session after the re-grants (app_grant_all grants DELETE on all tables first)", async () => {
    const r = await h.owner.query(`SELECT has_table_privilege('app_user', 'impersonation_sessions', 'DELETE') AS d, has_table_privilege('app_user', 'audit_logs', 'DELETE') AS a`);
    expect(r.rows[0]).toEqual({ d: false, a: false });
  });
});
