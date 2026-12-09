// Phase 17 security pass (Dev A; SECURITY.md): the database side.
// - app_worker: the worker's own login. A member of app_user (same row-level security), no bypass, owns nothing; the
//   only one besides app_admin that may list every salon (app_rpt_tenants).
// - Secrets at rest: every column whose name says it holds a secret, token or password is *_enc (AES-256-GCM) or
//   *_hash; channel_accounts.webhook_secret is gone and webhooks_out keeps its secret as secret_enc.
// - Cross-salon functions app_user may run are a reviewed list: a new one fails here until it is looked at.
import pg from "pg";
import { withTenant } from "../src/tenant";
import { DEMO } from "../src/seed/demo";
import { createPrisma } from "../src/client";
import { closeHarness, openHarness, type Harness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => closeHarness(h));

const rows = async <T>(sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows as T[];

describe("app_worker", () => {
  it("is a plain login inside app_user: no superuser, no RLS bypass, no tables of its own", async () => {
    const [r] = await rows<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean; rolcreaterole: boolean; member: boolean }>(
      "SELECT rolsuper, rolbypassrls, rolcanlogin, rolcreaterole, pg_has_role('app_worker', 'app_user', 'MEMBER') AS member FROM pg_roles WHERE rolname = 'app_worker'",
    );
    expect(r).toEqual({ rolsuper: false, rolbypassrls: false, rolcanlogin: true, rolcreaterole: false, member: true });
    expect(await rows("SELECT relname FROM pg_class WHERE relowner = 'app_worker'::regrole")).toEqual([]);
    // app_user is not a member of app_worker: the API's login can't take the worker's rights.
    expect((await rows<{ m: boolean }>("SELECT pg_has_role('app_user', 'app_worker', 'MEMBER') AS m"))[0]!.m).toBe(false);
  });

  it("sees one salon at a time under withTenant, exactly as app_user", async () => {
    const worker = createPrisma({ url: process.env.TEST_WORKER_URL! });
    try {
      const A = DEMO.glow.id;
      const r = await withTenant(worker, A, async (tx) => ({
        tenants: (await tx.tenant.findMany({ select: { id: true } })).map((t) => t.id),
        others: await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM clients WHERE tenant_id <> ${A}::uuid`,
      }));
      expect(r.tenants).toEqual([A]);
      expect(r.others[0]!.n).toBe(0);
      expect(await worker.client.count()).toBe(0);
      expect((await worker.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM app_rpt_tenants()`)[0]!.n).toBeGreaterThanOrEqual(2);
    } finally {
      await worker.$disconnect();
    }
  });

  it("app_user may not list every salon; app_worker and app_admin may", async () => {
    const can = async (role: string) => (await rows<{ ok: boolean }>(`SELECT has_function_privilege('${role}', 'app_rpt_tenants()', 'EXECUTE') AS ok`))[0]!.ok;
    expect([await can("app_user"), await can("app_worker"), await can("app_admin"), await can("app_platform")]).toEqual([false, true, true, false]);
    const app = new pg.Client({ connectionString: process.env.TEST_APP_URL });
    await app.connect();
    try {
      await expect(app.query("SELECT * FROM app_rpt_tenants()")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.end();
    }
  });
});

describe("secrets at rest", () => {
  it("every secret, token or password column is encrypted (*_enc) or hashed (*_hash)", async () => {
    const cols = await rows<{ c: string }>(
      `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name ~ '(secret|token|password|passwd|api_?key|private_key)'
          AND column_name !~ '(_enc|_hash)$' AND column_name <> 'token_count' ORDER BY 1`,
    );
    expect(cols.map((x) => x.c)).toEqual([]);
  });

  it("the plaintext webhook-secret slots are gone: channel_accounts.webhook_secret dropped, webhooks_out.secret is secret_enc", async () => {
    const cols = await rows<{ c: string }>(
      "SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('channel_accounts', 'webhooks_out') AND column_name LIKE '%secret%' ORDER BY 1",
    );
    expect(cols.map((x) => x.c)).toEqual(["webhooks_out.secret_enc"]);
  });
});

/** Every value in every *_enc column, and whether it has encrypt()'s shape: base64 of iv (12) | tag (16) | ciphertext (1+). */
const ENC_SHAPE_SQL = `
  SELECT c.table_name || '.' || c.column_name AS col FROM information_schema.columns c
   WHERE c.table_schema = 'public' AND c.column_name LIKE '%\\_enc' ORDER BY 1`;

describe("encrypted columns hold encrypt()'s shape", () => {
  it("every non-null *_enc value is base64(iv 12 | tag 16 | ciphertext), never plaintext", async () => {
    // A few real ones first, so the check has something to look at in a fresh database.
    const user = (await rows<{ id: string }>("SELECT id FROM users ORDER BY created_at LIMIT 1"))[0]!.id;
    const prev = (await rows<{ v: string | null }>("SELECT totp_secret_enc AS v FROM users WHERE id = $1", [user]))[0]!.v;
    await h.owner.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [user, Buffer.concat([Buffer.alloc(12, 1), Buffer.alloc(16, 2), Buffer.from("JBSWY3DPEHPK3PXP")]).toString("base64")]);
    try {
      const bad = await badEncrypted(h.owner);
      expect(bad).toEqual([]);
      // And the check does catch plaintext.
      await h.owner.query("UPDATE users SET totp_secret_enc = 'JBSWY3DPEHPK3PXP' WHERE id = $1", [user]);
      expect(await badEncrypted(h.owner)).toEqual(["users.totp_secret_enc"]);
    } finally {
      await h.owner.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [user, prev]);
    }
  });
});

/** The *_enc columns holding at least one value that isn't encrypt()'s output (crypto.ts in the API). */
async function badEncrypted(owner: pg.Client): Promise<string[]> {
  const cols = (await owner.query<{ col: string }>(ENC_SHAPE_SQL)).rows.map((r) => r.col);
  const bad: string[] = [];
  for (const col of cols) {
    const [t, c] = col.split(".") as [string, string];
    const r = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${t}" WHERE "${c}" IS NOT NULL
         AND CASE WHEN "${c}" ~ '^[A-Za-z0-9+/]+={0,2}$' AND length("${c}") % 4 = 0 THEN length(decode("${c}", 'base64')) < 29 ELSE true END`,
    );
    if (r.rows[0]!.n > 0) bad.push(col);
  }
  return bad;
}

describe("cross-salon functions app_user may run (reviewed list)", () => {
  // Each is SECURITY DEFINER and answers across salons. Reviewed in Phase 17 (SECURITY.md "Cross-salon functions"):
  // the lookups take a secret or public key (slug, host, token hash, provider id) and answer one salon; the *_due /
  // *_waiting / *_wake lists are the API's and worker's schedulers and answer only rows with work due. A function added
  // later fails this test until it is reviewed and listed here.
  const REVIEWED = [
    "app_campaigns_due", "app_client_name_pairs", "app_conversations_wake", "app_daily_workflows", "app_my_tenants",
    "app_notifications_waiting", "app_plan_subscribers", "app_release_unverified_domain", "app_reminders_due",
    "app_rpt_client_visits", "app_rpt_rebuild_client_stats", "app_rpt_refresh_state",
    "app_team_whatsapp_tenants", "app_tenant_by_billing_ref", "app_tenant_by_gcal_channel", "app_tenant_by_host",
    "app_tenant_by_ics_token", "app_tenant_by_invitation", "app_tenant_by_manage_token", "app_tenant_by_meta_page", "app_tenant_by_phone_number",
    "app_tenant_by_slug", "app_tenant_by_wa_phone_id", "app_tenant_by_waba_id", "app_wa_cost_tenants", "app_workflow_runs_due",
    // Phase 18C (migration 20261213000300_wa_own_app): the WhatsApp hook's routing, as app_tenant_by_wa_phone_id /
    // app_tenant_by_waba_id plus how the salon connected (a public provider id in, one salon's id and method out).
    "app_wa_route_by_phone_id", "app_wa_route_by_waba_id",
  ];
  it("matches the reviewed list (and app_rpt_tenants is not on it)", async () => {
    const fns = await rows<{ f: string }>(
      `SELECT DISTINCT p.proname AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
          AND has_function_privilege('app_user', p.oid, 'EXECUTE') ORDER BY 1`,
    );
    expect(fns.map((x) => x.f)).toEqual([...REVIEWED].sort());
    expect(REVIEWED).not.toContain("app_rpt_tenants");
  });

  // Review finding 10: cross-salon functions whose only caller is the worker belong to app_worker, not app_user. Those
  // the API also calls stay on the list above: app_wa_cost_tenants (wa-costs.service.ts, wa-catalog.service.ts),
  // app_team_whatsapp_tenants (team-bot.service.ts), app_rpt_refresh_state (reports.service.ts).
  // Phase 17 QA (migration 20261212002200_worker_only_functions): the lead-phone backfill (every salon's lead phones)
  // and the worker's voice and task scans, whose only callers are in apps/worker. app_rpt_rebuild_client_stats stays:
  // it refuses any salon but the session's own.
  it("the worker-only ones (every salon's report refresh, its time; the billing scan; the worker's scans) are app_worker's, not app_user's", async () => {
    const can = async (role: string, fn: string) => (await rows<{ ok: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, fn]))[0]!.ok;
    const workerOnly = [
      "app_rpt_tenants()", "app_rpt_refresh()", "app_rpt_refreshed_at(text)",
      "app_leads_phone_backfill(uuid, integer)", "app_outbound_due(timestamptz, integer)", "app_outbound_stuck(timestamptz, timestamptz, integer)",
      "app_reminders_unanswered(timestamptz, integer)", "app_staff_absence_due(timestamptz, integer)", "app_waitlist_unanswered(timestamptz, integer)",
      "app_tasks_due(timestamptz, interval, integer)",
    ];
    for (const fn of workerOnly)
      expect([fn, await can("app_user", fn), await can("app_worker", fn), await can("app_admin", fn)]).toEqual([fn, false, true, true]);
    expect(await can("app_user", "app_billing_scan(uuid, integer)")).toBe(false);
    const app = new pg.Client({ connectionString: process.env.TEST_APP_URL });
    await app.connect();
    try {
      await expect(app.query("SELECT app_rpt_refresh()")).rejects.toMatchObject({ code: "42501" });
      await expect(app.query("SELECT * FROM app_leads_phone_backfill(NULL, 10)")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.end();
    }
    const worker = new pg.Client({ connectionString: process.env.TEST_WORKER_URL });
    await worker.connect();
    try {
      await worker.query("SELECT app_rpt_refresh()");
      await worker.query("SELECT * FROM app_leads_phone_backfill(NULL, 10)");
      await worker.query("SELECT * FROM app_tasks_due(now(), interval '1 hour', 10)");
      expect((await worker.query("SELECT app_rpt_refreshed_at('client_visits') AS at")).rows[0].at).toBeInstanceOf(Date);
    } finally {
      await worker.end();
    }
  });
});
