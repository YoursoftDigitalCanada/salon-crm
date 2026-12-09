// Phase 16 (Dev B): the super-admin's database role (PLAN.md §4 "Super-admin": a separate platform connection role
// with BYPASSRLS, only on /v1/admin/*). It reads across salons, never a secret, and writes only platform rows; the
// application's own role still sees one salon at a time.
import { createPrisma } from "../src/client";
import { withTenant, withUser } from "../src/tenant";
import type { PrismaClient } from "../generated/client";
import { closeHarness, expectPgError, openHarness, type Harness } from "./support";

let h: Harness;
let platform: PrismaClient;
beforeAll(async () => {
  h = await openHarness();
  const url = process.env.TEST_PLATFORM_URL;
  if (!url) throw new Error("TEST_PLATFORM_URL missing: jest globalSetup did not run");
  platform = createPrisma({ url, poolMax: 2, queryTimeoutMs: 20_000 });
});
afterAll(async () => {
  await platform?.$disconnect();
  await closeHarness(h);
});

describe("app_platform role", () => {
  it("bypasses RLS, is not a superuser, owns nothing", async () => {
    const r = await h.owner.query(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_platform'`);
    expect(r.rows).toEqual([{ rolsuper: false, rolbypassrls: true }]);
    const o = await h.owner.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner = 'app_platform'`);
    expect(o.rows[0].n).toBe(0);
  });

  it("reads every salon's rows, while app_user (no tenant set) reads none and (one tenant set) only that one", async () => {
    const all = await platform.client.count({ where: { tenantId: { in: [h.ids.glow.tenantId, h.ids.urban.tenantId] } } });
    expect(all).toBe(h.ids.glow.clientIds.length + h.ids.urban.clientIds.length);
    const tenants = await platform.tenant.count({ where: { id: { in: [h.ids.glow.tenantId, h.ids.urban.tenantId] } } });
    expect(tenants).toBe(2);

    expect(await h.app.client.count()).toBe(0);
    const glowOnly = await withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.client.findMany({ select: { tenantId: true } }));
    expect(new Set(glowOnly.map((c) => c.tenantId))).toEqual(new Set([h.ids.glow.tenantId]));
    expect(await withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.client.count({ where: { tenantId: h.ids.urban.tenantId } }))).toBe(0);
    expect(await withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.tenant.count())).toBe(1);
  });

  it("never reads a password, 2FA secret, session or email token", async () => {
    const r = await h.owner.query(
      `SELECT has_column_privilege('app_platform','users','password_hash','SELECT') AS pw,
              has_column_privilege('app_platform','users','totp_secret_enc','SELECT') AS totp,
              has_column_privilege('app_platform','users','email','SELECT') AS email,
              has_table_privilege('app_platform','refresh_tokens','SELECT') AS rt,
              has_table_privilege('app_platform','auth_tokens','SELECT') AS at,
              has_table_privilege('app_platform','oauth_accounts','SELECT') AS oa`,
    );
    expect(r.rows[0]).toEqual({ pw: false, totp: false, email: true, rt: false, at: false, oa: false });
    // Prisma's default select names every column: it is refused, only an explicit safe select works.
    await expectPgError(platform.user.findFirst({ where: { email: "glow.owner@demo.test" } }), "42501");
    const u = await platform.user.findFirst({ where: { email: "glow.owner@demo.test" }, select: { id: true, email: true, isPlatformAdmin: true } });
    expect(u).toMatchObject({ email: "glow.owner@demo.test", isPlatformAdmin: false });
    await expectPgError(platform.$queryRawUnsafe(`SELECT password_hash FROM users LIMIT 1`), "42501");
    await expectPgError(platform.$queryRawUnsafe(`SELECT token_hash FROM refresh_tokens LIMIT 1`), "42501");
  });

  it("can't change a salon's data or a user, only platform rows", async () => {
    await expectPgError(platform.client.updateMany({ where: { tenantId: h.ids.glow.tenantId }, data: { firstName: "X" } }), "42501");
    await expectPgError(platform.tenant.updateMany({ where: { id: h.ids.glow.tenantId }, data: { status: "suspended" } }), "42501");
    await expectPgError(platform.$executeRawUnsafe(`UPDATE users SET name = 'x' WHERE email = 'glow.owner@demo.test'`), "42501");
    await expectPgError(platform.$executeRawUnsafe(`DELETE FROM audit_logs`), "42501");
    const a = await platform.announcement.create({ data: { title: "Maintenance", body: "Tonight", startsAt: new Date() }, select: { id: true } });
    await platform.announcement.delete({ where: { id: a.id } });
    await platform.auditLog.createMany({ data: [{ tenantId: h.ids.glow.tenantId, userId: h.ids.platformAdminId, action: "admin.test", entity: "tenant", entityId: h.ids.glow.tenantId }] });
  });

  it("grants SELECT on tables added by later migrations too (app_secure_all re-applies it)", async () => {
    // Review fix: a table with a secret column is readable column by column (all but the secret ones), any other
    // table as a whole. So: every table is readable in some way, and whole-table SELECT is missing only where a
    // secret column is.
    const r = await h.owner.query<{ t: string }>(
      `SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','v')
         AND c.relname NOT IN ('_prisma_migrations','users','refresh_tokens','auth_tokens','oauth_accounts')
         AND NOT (has_table_privilege('app_platform', c.oid, 'SELECT')
                  OR (has_any_column_privilege('app_platform', c.oid, 'SELECT')
                      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND app_secret_column(a.attname))))`,
    );
    expect(r.rows).toEqual([]);
    // And every non-secret column of such a table is readable (the panel isn't starved by the column grants).
    const starved = await h.owner.query<{ t: string; c: string }>(
      `SELECT c.relname AS t, a.attname AS c FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','v')
          AND c.relname NOT IN ('_prisma_migrations','users','refresh_tokens','auth_tokens','oauth_accounts')
          AND NOT app_secret_column(a.attname) AND NOT has_column_privilege('app_platform', c.oid, a.attname, 'SELECT')`,
    );
    expect(starved.rows).toEqual([]);
  });

  it("never reads a provider secret either: column grants built from the column names (review fix)", async () => {
    const secrets: Array<[string, string]> = [
      ["channel_accounts", "config_enc"],
      ["webhooks_out", "secret_enc"], // Phase 17: renamed from secret (encrypted at rest); channel_accounts.webhook_secret dropped
      ["integrations", "config_enc"],
      ["wa_accounts", "access_token_enc"],
      ["wa_accounts", "flow_key_enc"],
      ["wa_accounts", "own_app_enc"],
      ["staff", "gcal_refresh_token_enc"],
      ["staff", "ics_token_hash"],
      ["staff", "gcal_channel_token_hash"],
      ["push_subscriptions", "keys"],
      ["api_keys", "key_hash"],
      ["invitations", "token_hash"],
      ["appointments", "manage_token_hash"],
      ["team_whatsapp", "code_hash"],
    ];
    const readable: string[] = [];
    for (const [t, c] of secrets) {
      const r = await h.owner.query(`SELECT has_column_privilege('app_platform', $1, $2, 'SELECT') AS ok`, [t, c]);
      if (r.rows[0].ok) readable.push(`${t}.${c}`);
    }
    expect(readable).toEqual([]);
    // Every column whose name marks a secret, in any table: none readable.
    const swept = await h.owner.query<{ t: string; c: string }>(
      `SELECT c.relname AS t, a.attname AS c FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m')
          AND (a.attname ~ '(password|secret|_enc$|_hash$|token)' OR a.attname IN ('pin','otp','api_key','keys'))
          AND a.attname NOT IN ('token_count','tokens_in','tokens_out','input_tokens','output_tokens')
          AND has_column_privilege('app_platform', c.oid, a.attname, 'SELECT')`,
    );
    expect(swept.rows).toEqual([]);
    await expectPgError(platform.$queryRawUnsafe(`SELECT * FROM staff LIMIT 1`), "42501");
    await expectPgError(platform.$queryRawUnsafe(`SELECT to_jsonb(w) FROM wa_accounts w LIMIT 1`), "42501");
    // The safe columns of the same tables still read.
    const st = await platform.staff.findFirst({ where: { tenantId: h.ids.glow.tenantId }, select: { id: true, tenantId: true } });
    expect(st?.tenantId).toBe(h.ids.glow.tenantId);
  });

  it("the seed has one platform admin with no salon", async () => {
    const u = await platform.user.findUniqueOrThrow({ where: { id: h.ids.platformAdminId }, select: { isPlatformAdmin: true, email: true } });
    expect(u).toEqual({ isPlatformAdmin: true, email: "platform.admin@demo.test" });
    expect(await platform.membership.count({ where: { userId: h.ids.platformAdminId } })).toBe(0);
  });
});

describe("platform tables and RLS (review log #22)", () => {
  it("announcement dismissals: each user sees and writes only their own", async () => {
    const a = await platform.announcement.create({ data: { title: "Hello", body: "World", startsAt: new Date() }, select: { id: true } });
    const glowOwner = h.ids.userIds.glowOwner;
    const urbanOwner = h.ids.userIds.urbanOwner;
    await withUser(h.app, glowOwner, (tx) => tx.announcementDismissal.create({ data: { announcementId: a.id, userId: glowOwner } }));
    await expectPgError(withUser(h.app, glowOwner, (tx) => tx.announcementDismissal.create({ data: { announcementId: a.id, userId: urbanOwner } })), "42501");
    expect(await withUser(h.app, urbanOwner, (tx) => tx.announcementDismissal.count())).toBe(0);
    expect(await withUser(h.app, glowOwner, (tx) => tx.announcementDismissal.count({ where: { announcementId: a.id } }))).toBe(1);
    expect(await h.app.announcementDismissal.count()).toBe(0);
    await platform.announcement.delete({ where: { id: a.id } });
  });

  it("impersonation sessions: salon-scoped for the app, never deletable by it", async () => {
    const s = await platform.impersonationSession.create({
      data: { tenantId: h.ids.glow.tenantId, adminUserId: h.ids.platformAdminId, targetUserId: h.ids.userIds.glowOwner, reason: "support ticket", expiresAt: new Date(Date.now() + 60_000) },
      select: { id: true },
    });
    expect(await withTenant(h.app, h.ids.urban.tenantId, (tx) => tx.impersonationSession.count())).toBe(0);
    expect(await withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.impersonationSession.count({ where: { id: s.id } }))).toBe(1);
    await expectPgError(withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.impersonationSession.deleteMany({ where: { id: s.id } })), "42501");
    await expectPgError(platform.impersonationSession.delete({ where: { id: s.id } }), "42501");
    // Review fix: the application's roles read the sessions and may only end one (ended_at, end_reason); neither
    // creates, edits or erases one; deleting a user with a session is refused (the record outlives them).
    const priv = await h.owner.query(
      `SELECT r.role,
              has_table_privilege(r.role, 'impersonation_sessions', 'SELECT') AS s, has_table_privilege(r.role, 'impersonation_sessions', 'INSERT') AS i,
              has_table_privilege(r.role, 'impersonation_sessions', 'DELETE') AS d, has_column_privilege(r.role, 'impersonation_sessions', 'reason', 'UPDATE') AS u_reason,
              has_column_privilege(r.role, 'impersonation_sessions', 'ended_at', 'UPDATE') AS u_end,
              has_table_privilege(r.role, 'announcements', 'SELECT') AS a_s, has_table_privilege(r.role, 'announcements', 'INSERT') AS a_i,
              has_table_privilege(r.role, 'announcements', 'UPDATE') AS a_u, has_table_privilege(r.role, 'announcements', 'DELETE') AS a_d,
              has_table_privilege(r.role, 'audit_logs', 'UPDATE') AS l_u, has_table_privilege(r.role, 'audit_logs', 'DELETE') AS l_d
         FROM (VALUES ('app_user'), ('app_admin')) AS r(role) ORDER BY 1`,
    );
    const want = { s: true, i: false, d: false, u_reason: false, u_end: true, a_s: true, a_i: false, a_u: false, a_d: false, l_u: false, l_d: false };
    expect(priv.rows).toEqual([{ role: "app_admin", ...want }, { role: "app_user", ...want }]);
    const ended = await withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.impersonationSession.updateMany({ where: { id: s.id }, data: { endedAt: new Date(), endReason: "stopped" } }));
    expect(ended.count).toBe(1);
    await expectPgError(withTenant(h.app, h.ids.glow.tenantId, (tx) => tx.impersonationSession.updateMany({ where: { id: s.id }, data: { reason: "rewritten" } })), "42501");
    const fk = await h.owner.query(
      `SELECT confdeltype FROM pg_constraint WHERE conrelid = 'impersonation_sessions'::regclass AND contype = 'f' AND confrelid = 'users'::regclass ORDER BY conname`,
    );
    expect(fk.rows).toEqual([{ confdeltype: "a" }, { confdeltype: "a" }]);
    const del = await h.owner.query(`DELETE FROM users WHERE id = $1`, [h.ids.userIds.glowOwner]).then(() => "ok", (e: { code?: string }) => e.code);
    expect(del).toBe("23503");
    // An admin can't impersonate themselves; expiry after start.
    await expectPgError(
      platform.impersonationSession.create({ data: { tenantId: h.ids.glow.tenantId, adminUserId: h.ids.platformAdminId, targetUserId: h.ids.platformAdminId, reason: "self", expiresAt: new Date(Date.now() + 60_000) } }),
      "23514",
    );
  });

  it("the app roles' limits survive the grant functions, in any order, and an app_grant_all() redefined without the platform step (review)", async () => {
    const limits = async () =>
      (
        await h.owner.query(
          `SELECT r.role,
                  has_table_privilege(r.role, 'impersonation_sessions', 'DELETE') AS imp_d,
                  has_table_privilege(r.role, 'impersonation_sessions', 'TRUNCATE') AS imp_t,
                  has_column_privilege(r.role, 'impersonation_sessions', 'reason', 'UPDATE') AS imp_u,
                  has_table_privilege(r.role, 'audit_logs', 'UPDATE') AS log_u,
                  has_table_privilege(r.role, 'audit_logs', 'DELETE') AS log_d,
                  has_table_privilege(r.role, 'audit_logs', 'INSERT') AS log_i
             FROM (VALUES ('app_user'), ('app_admin')) AS r(role) ORDER BY 1`,
        )
      ).rows;
    const want = { imp_d: false, imp_t: false, imp_u: false, log_u: false, log_d: false, log_i: true };
    const expected = [{ role: "app_admin", ...want }, { role: "app_user", ...want }];
    // Inside a transaction that is rolled back: the grants (and the redefinition below) never outlive the test.
    await h.owner.query("BEGIN");
    try {
      for (const fn of ["app_grant_all", "app_secure_all", "app_grant_platform", "app_grant_all"]) {
        await h.owner.query(`SELECT ${fn}()`);
        expect([fn, await limits()]).toEqual([fn, expected]);
      }
      // A later migration that copies the older app_grant_all() body (no platform step), then ends with app_secure_all().
      await h.owner.query(`CREATE OR REPLACE FUNCTION app_grant_all() RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          GRANT USAGE ON SCHEMA public TO app_user, app_admin;
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user, app_admin;
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user, app_admin;
          REVOKE UPDATE, DELETE ON audit_logs FROM app_user;
          REVOKE ALL ON _prisma_migrations FROM app_user, app_admin;
        END $$`);
      await h.owner.query("SELECT app_secure_all()");
      expect(await limits()).toEqual(expected);
      // And the statements themselves, as app_admin (the worker's role): refused.
      for (const sql of ["DELETE FROM impersonation_sessions", "UPDATE audit_logs SET action = action", "DELETE FROM audit_logs"]) {
        await h.owner.query("SAVEPOINT probe");
        await h.owner.query("SET LOCAL ROLE app_admin");
        const code = await h.owner.query(sql).then(() => "ok", (e: { code?: string }) => e.code);
        await h.owner.query("ROLLBACK TO SAVEPOINT probe");
        expect([sql, code]).toEqual([sql, "42501"]);
      }
    } finally {
      await h.owner.query("ROLLBACK");
    }
  });
});
