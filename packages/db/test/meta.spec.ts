// Structural guarantees. These fail when a new table or FK is added without the isolation rules,
// so later phases cannot forget them (call app_secure_all() at the end of every migration).
import { closeHarness, openHarness, PLATFORM_TABLES, tenantColumnTables, type Harness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ seed: false });
});
afterAll(() => closeHarness(h));

describe("schema meta-checks", () => {
  it("has the expected number of tables (137 models: Phase 14 adds meta_lead_pages and task_due_notices; Phase 16 super-admin adds impersonation_sessions and announcement_dismissals; Phase 16 billing adds tenant_billing, billing_addons, billing_events and billing_notices; Phase 17 adds team_telegram and channel_opt_outs; Phase 18D adds knowledge_uploads, website_sources, website_pages and knowledge_notes) and every migration applied", async () => {
    const t = await h.owner.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> '_prisma_migrations'`);
    expect(t.rows[0].n).toBe(137);
    const m = await h.owner.query(`SELECT count(*)::int AS n FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`);
    expect(m.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it("forces row-level security with a tenant policy on every tenant table", async () => {
    const tables = (await tenantColumnTables(h.owner)).filter((t) => !PLATFORM_TABLES.includes(t));
    expect(tables.length).toBeGreaterThan(90);
    const r = await h.owner.query<{ relname: string; on: boolean; forced: boolean; qual: string | null; check: string | null }>(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced, p.qual, p.with_check AS check
       FROM pg_class c LEFT JOIN pg_policies p ON p.tablename = c.relname AND p.policyname = 'tenant_isolation'
       WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)`,
      [tables],
    );
    const bad = r.rows.filter((x) => !x.on || !x.forced || !x.qual?.includes("app_current_tenant()") || !x.check?.includes("app_current_tenant()"));
    expect(bad.map((x) => x.relname)).toEqual([]);
    expect(r.rows).toHaveLength(tables.length);
  });

  it("isolates the tenants table itself", async () => {
    const r = await h.owner.query(`SELECT relrowsecurity AND relforcerowsecurity AS ok FROM pg_class WHERE relname = 'tenants'`);
    expect(r.rows[0].ok).toBe(true);
  });

  it("references tenants(id) from every tenant_id column", async () => {
    const tables = await tenantColumnTables(h.owner);
    const r = await h.owner.query<{ t: string }>(
      `SELECT DISTINCT c.relname AS t FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
       WHERE k.contype = 'f' AND k.confrelid = 'public.tenants'::regclass`,
    );
    const withFk = new Set(r.rows.map((x) => x.t));
    expect(tables.filter((t) => !withFk.has(t))).toEqual([]);
  });

  it("pairs every FK between tenant tables with a composite (tenant_id, x) FK", async () => {
    const tables = (await tenantColumnTables(h.owner)).filter((t) => !PLATFORM_TABLES.includes(t));
    const r = await h.owner.query<{ child: string; col: string; parent: string }>(
      `SELECT ch.relname AS child, a.attname AS col, pa.relname AS parent
       FROM pg_constraint k JOIN pg_class ch ON ch.oid = k.conrelid JOIN pg_class pa ON pa.oid = k.confrelid
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
       WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1 AND a.attname <> 'tenant_id'
         AND ch.relname = ANY($1) AND pa.relname = ANY($1)
         AND NOT EXISTS (
           SELECT 1 FROM pg_constraint k2 JOIN pg_attribute a1 ON a1.attrelid = k2.conrelid AND a1.attnum = k2.conkey[1]
           JOIN pg_attribute a2 ON a2.attrelid = k2.conrelid AND a2.attnum = k2.conkey[2]
           WHERE k2.conrelid = k.conrelid AND k2.confrelid = k.confrelid AND k2.contype = 'f'
             AND array_length(k2.conkey, 1) = 2 AND a1.attname = 'tenant_id' AND a2.attname = a.attname)`,
      [tables],
    );
    expect(r.rows).toEqual([]);
  });

  it("has no ON DELETE RESTRICT between tenant tables (a tenant delete must cascade cleanly)", async () => {
    const r = await h.owner.query(`SELECT conname FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'r'`);
    expect(r.rows).toEqual([]);
  });

  it("keeps updated_at current via trigger on every table that has it", async () => {
    const r = await h.owner.query<{ t: string }>(
      `SELECT c.table_name AS t FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND c.column_name = 'updated_at'
         AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgname = 'trg_touch_updated_at' AND g.tgrelid = format('public.%I', c.table_name)::regclass)`,
    );
    expect(r.rows).toEqual([]);
  });

  it("app_user cannot bypass RLS; app_admin can; neither is superuser", async () => {
    const r = await h.owner.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('app_user','app_admin') ORDER BY 1`,
    );
    expect(r.rows).toEqual([
      { rolname: "app_admin", rolsuper: false, rolbypassrls: true },
      { rolname: "app_user", rolsuper: false, rolbypassrls: false },
    ]);
  });

  it("app_user owns no tables (owners could disable RLS)", async () => {
    const r = await h.owner.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner IN ('app_user','app_admin')`);
    expect(r.rows[0].n).toBe(0);
  });

  it("lookup functions are SECURITY DEFINER, owned by app_admin, with a fixed search_path", async () => {
    const r = await h.owner.query<{ proname: string; secdef: boolean; owner: string; cfg: string[] | null }>(
      `SELECT p.proname, p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS cfg
       FROM pg_proc p WHERE p.proname LIKE 'app\\_tenant\\_by\\_%' ORDER BY 1`,
    );
    expect(r.rows.map((x) => x.proname)).toEqual([
      "app_tenant_by_billing_ref",
      "app_tenant_by_gcal_channel",
      "app_tenant_by_host",
      "app_tenant_by_ics_token",
      "app_tenant_by_invitation",
      "app_tenant_by_manage_token",
      "app_tenant_by_meta_page",
      "app_tenant_by_phone_number",
      "app_tenant_by_slug",
      "app_tenant_by_wa_phone_id",
      "app_tenant_by_waba_id",
    ]);
    for (const row of r.rows) {
      expect(row.secdef).toBe(true);
      expect(row.owner).toBe("app_admin");
      expect(row.cfg?.join(",")).toContain("search_path=public, pg_temp");
    }
  });

  it("the look-alike names search is SECURITY DEFINER, owned by app_admin, pinned to the trigram index, and runs only for app_user/app_admin", async () => {
    const r = await h.owner.query<{ secdef: boolean; owner: string; cfg: string[] | null; pub: boolean; app: boolean }>(
      `SELECT p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS cfg,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub, has_function_privilege('app_user', p.oid, 'EXECUTE') AS app
       FROM pg_proc p WHERE p.proname = 'app_client_name_pairs'`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ secdef: true, owner: "app_admin", pub: false, app: true });
    expect(r.rows[0]!.cfg).toEqual(expect.arrayContaining(["search_path=public, pg_temp", "enable_seqscan=off"]));
  });

  it("hides migration bookkeeping from the application", async () => {
    const r = await h.owner.query(`SELECT has_table_privilege('app_user', '_prisma_migrations', 'SELECT') AS can`);
    expect(r.rows[0].can).toBe(false);
  });
});
