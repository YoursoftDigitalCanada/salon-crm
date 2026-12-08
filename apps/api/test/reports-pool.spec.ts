// Phase 15 (Dev A): reports run on their own Prisma client (infra REPORTS_PRISMA / REPORTS_DB) with a 30 s budget.
// - a report-shaped transaction (reportTx: withTenant + SET LOCAL statement_timeout 30s) taking 6 s completes on the
//   reports client, while the same on the main client is still cut at its 5 s;
// - the reports client's tenant scope is withTenant's: app_user, app.tenant_id / app.user_id set, another salon's rows
//   invisible, nothing visible outside a tenant transaction;
// - ReportsService and the insights services (dashboard, calls, WhatsApp) go through it.
import { type PrismaClient, TenantDb } from "@salon/db";
import { PRISMA, REPORTS_DB, REPORTS_PRISMA } from "../src/infra/infra.module";
import { reportTx } from "../src/modules/reports/report-db";
import { salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
let reports: TenantDb;
let main: TenantDb;
beforeAll(async () => {
  h = await openHarness();
  reports = h.app.get<TenantDb>(REPORTS_DB);
  main = new TenantDb(h.app.get<PrismaClient>(PRISMA));
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
async function salon() {
  const s = await salonIn(h);
  const [m] = await q("SELECT user_id FROM memberships WHERE tenant_id = $1 LIMIT 1", [s.tenantId]);
  return { ...s, userId: m.user_id as string };
}

describe("the reports client", () => {
  it("is its own client: a 6 s report query completes there, and is cut at 5 s on the main client", async () => {
    expect(h.app.get(REPORTS_PRISMA)).not.toBe(h.app.get(PRISMA));
    const s = await salon();
    const sleep = (db: TenantDb) =>
      reportTx(db, s, async (tx) => {
        const [r] = await tx.$queryRaw<{ ok: number; budget: string; app: string }[]>`
          SELECT 1 AS ok, current_setting('statement_timeout') AS budget, current_setting('application_name') AS app
            FROM (SELECT pg_sleep(6)) z`;
        return r!;
      });
    const t0 = Date.now();
    await expect(sleep(reports)).resolves.toEqual({
      ok: 1,
      budget: "30s",
      app: "salon-api-reports",
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(6_000);
    // The main client's node-pg query_timeout (5 s) cuts the same statement: "Query read timeout" (the transaction
    // itself ends once the server finishes the sleep and the rollback runs, so only the error is checked, not the time).
    const err = await sleep(main).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(err)).toMatch(/Query read timeout/);
  }, 30_000);

  it("scopes exactly as withTenant: app_user, the salon and user set, another salon's rows hidden", async () => {
    const a = await salon();
    const b = await salon();
    for (const [s, name] of [
      [a, "Only A"],
      [b, "Only B"],
    ] as const)
      expect(
        (await call(h, "POST", "/clients", { token: s.token, body: { firstName: name } })).status,
      ).toBe(201);
    const seen = await reportTx(reports, a, async (tx) => {
      const [ctx] = await tx.$queryRaw<{ who: string; tenant: string; usr: string }[]>`
        SELECT current_user AS who, current_setting('app.tenant_id') AS tenant, current_setting('app.user_id') AS usr`;
      const names = await tx.client.findMany({
        where: { firstName: { in: ["Only A", "Only B"] } },
        select: { firstName: true, tenantId: true },
      });
      const other = await tx.client.count({ where: { tenantId: b.tenantId } });
      return { ctx, names, other };
    });
    expect(seen.ctx).toEqual({ who: "app_user", tenant: a.tenantId, usr: a.userId });
    expect(seen.names).toEqual([{ firstName: "Only A", tenantId: a.tenantId }]);
    expect(seen.other).toBe(0);
    // Outside a tenant transaction the reports client sees no salon's rows (RLS, as on the main client).
    const bare = h.app.get<PrismaClient>(REPORTS_PRISMA);
    expect(await bare.client.count({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } })).toBe(
      0,
    );
  });

  it("ReportsService and the dashboard, calls and WhatsApp reports run on it", async () => {
    const s = await salon();
    const spy = jest.spyOn(reports, "tenant");
    try {
      for (const path of [
        "/reports/revenue",
        "/reports/staff",
        "/reports/dashboard",
        "/reports/calls",
        "/reports/whatsapp",
      ]) {
        spy.mockClear();
        const r = await call(h, "GET", path, { token: s.token });
        expect({ path, status: r.status }).toEqual({ path, status: 200 });
        expect({ path, used: spy.mock.calls.length > 0 }).toEqual({ path, used: true });
        expect(spy.mock.calls[0]![0]).toBe(s.tenantId);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
