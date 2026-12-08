// Phase 15 review (Dev A): the report functions app_user can call (migration 20261210000200_reports_review).
// - after migrate + seed the lifetime view rpt.client_visits has rows (a row per client) and a successful build noted;
// - app_rpt_rebuild_client_stats rebuilds only the salon of the session (another salon, or none, is refused);
// - a rebuild racing a sale being paid keeps the sale (the clients are locked first, then the stats computed);
// - app_rpt_refresh runs once at a time (a second caller is "skipped") and a failed refresh is written down;
// - app_rpt_tenants answers ids only.
import { randomUUID } from "node:crypto";
import { createPrisma } from "../src/client";
import { DEMO } from "../src/seed/demo";
import { closeHarness, expectPgError, openHarness, type Harness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ seed: true, poolMax: 6 });
});
afterAll(() => closeHarness(h));

type Refresh = { status: string; at?: string; error?: string };
const state = async () =>
  (
    await h.admin.$queryRaw<
      { refreshed_at: Date; last_attempt_at: Date | null; ok: boolean; error: string | null }[]
    >`SELECT * FROM app_rpt_refresh_state('client_visits')`
  )[0]!;

/** A salon of the test's own with a client (admin: RLS off). */
async function salon() {
  const id = randomUUID();
  await h.admin
    .$executeRaw`INSERT INTO tenants (id, name, slug) VALUES (${id}::uuid, ${`RF ${id.slice(0, 6)}`}, ${`rf-${id}`})`;
  const [b] = await h.admin.$queryRaw<
    { id: string }[]
  >`INSERT INTO branches (tenant_id, name, is_default) VALUES (${id}::uuid, 'Main', true) RETURNING id`;
  const c = await h.admin.client.create({
    data: { tenantId: id, firstName: `RF ${id.slice(0, 6)}` },
  });
  return { tenantId: id, branchId: b!.id, clientId: c.id };
}
/** One statement in the salon's tenant scope (as the worker calls it). */
const rebuild = (tenant: string, target = tenant) =>
  h.app.$queryRaw<{ n: number }[]>`
    WITH scope AS MATERIALIZED (SELECT set_config('app.tenant_id', ${tenant}, true) AS t)
    SELECT app_rpt_rebuild_client_stats(${target}::uuid) AS n FROM scope`;

describe("after migrate + seed", () => {
  it("rpt.client_visits has a row for every demo client and a successful build is noted", async () => {
    const n = await h.admin.$queryRaw<{ view: number; clients: number }[]>`
      SELECT (SELECT count(*)::int FROM rpt.client_visits WHERE tenant_id IN (${DEMO.glow.id}::uuid, ${DEMO.urban.id}::uuid)) AS view,
             (SELECT count(*)::int FROM clients WHERE tenant_id IN (${DEMO.glow.id}::uuid, ${DEMO.urban.id}::uuid)) AS clients`;
    expect(n[0]!.view).toBeGreaterThan(0);
    expect(n[0]!.view).toBe(n[0]!.clients);
    const s = await state();
    expect(s.ok).toBe(true);
    expect(s.error).toBeNull();
    expect(Number.isFinite(s.refreshed_at.getTime())).toBe(true);
  });
});

describe("app_rpt_rebuild_client_stats as app_user", () => {
  it("rebuilds the session's own salon only: another salon's id, or no salon in the session, is refused", async () => {
    const a = await salon();
    const b = await salon();
    await expect(rebuild(a.tenantId)).resolves.toEqual([{ n: expect.any(Number) }]);
    await expectPgError(rebuild(a.tenantId, b.tenantId), "42501");
    await expectPgError(
      h.app.$queryRaw`SELECT app_rpt_rebuild_client_stats(${b.tenantId}::uuid)`,
      "42501",
    );
    await expectPgError(h.app.$queryRaw`SELECT app_rpt_rebuild_client_stats(NULL::uuid)`, "42501");
  });

  it("a rebuild that races a sale being paid keeps the sale (it waits for the sale, then counts it)", async () => {
    const s = await salon();
    // Drift the client so the rebuild has something to write.
    await h.admin.client.update({
      where: { id: s.clientId },
      data: { visitsCount: 9, totalSpent: 1 },
    });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inserted!: () => void;
    const ready = new Promise<void>((r) => (inserted = r));
    // The sale's transaction: paid, its client's stats recomputed by the sales trigger (which locks the client row), held open.
    const sale = h.admin.$transaction(
      async (tx) => {
        await tx.sale.create({
          data: {
            tenantId: s.tenantId,
            branchId: s.branchId,
            clientId: s.clientId,
            status: "paid",
            subtotal: 42,
            total: 42,
            paidTotal: 42,
            closedAt: new Date(),
          },
        });
        inserted();
        await held;
      },
      { timeout: 20_000 },
    );
    await ready;
    let finished = false;
    const run = rebuild(s.tenantId).then((r) => ((finished = true), r));
    await new Promise((r) => setTimeout(r, 400));
    expect(finished).toBe(false); // waiting for the sale's lock
    release();
    await sale;
    await run;
    const c = await h.admin.client.findUniqueOrThrow({
      where: { id: s.clientId },
      select: { visitsCount: true, totalSpent: true },
    });
    expect({ visits: c.visitsCount, spent: c.totalSpent.toFixed(2) }).toEqual({
      visits: 1,
      spent: "42.00",
    });
  });
});

// Phase 17 review (finding 10): app_rpt_refresh is the worker's (app_worker), no longer app_user's. Same checks, run as
// the worker's login; app_user is refused.
describe("app_rpt_refresh as the worker (app_worker)", () => {
  let worker: ReturnType<typeof createPrisma>;
  beforeAll(() => {
    worker = createPrisma({ url: process.env.TEST_WORKER_URL! });
  });
  afterAll(() => worker.$disconnect());

  it("app_user may not refresh every salon's report views (42501)", async () => {
    await expectPgError(h.app.$queryRaw`SELECT app_rpt_refresh() AS r`, "42501");
  });

  it("one refresh at a time: a second caller while one runs returns 'skipped' at once", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first!: (r: Refresh) => void;
    const firstDone = new Promise<Refresh>((r) => (first = r));
    const tx = worker.$transaction(
      async (t) => {
        const [r] = await t.$queryRaw<{ r: Refresh }[]>`SELECT app_rpt_refresh() AS r`;
        first(r!.r);
        await held; // the advisory lock is held until this transaction ends
      },
      { timeout: 20_000 },
    );
    expect((await firstDone).status).toBe("ok");
    const started = Date.now();
    const [second] = await worker.$queryRaw<{ r: Refresh }[]>`SELECT app_rpt_refresh() AS r`;
    expect(second!.r).toEqual({ status: "skipped" });
    expect(Date.now() - started).toBeLessThan(2_000);
    release();
    await tx;
    // Free again.
    const [third] = await worker.$queryRaw<{ r: Refresh }[]>`SELECT app_rpt_refresh() AS r`;
    expect(third!.r.status).toBe("ok");
  });

  it("a failed refresh is recorded (ok = false, the error) and keeps the last good build's time", async () => {
    const good = await state();
    // Someone holds a table the view is built from (as a migration or a stuck job would), and this refresh may wait
    // only 200 ms for it.
    await h.owner.query("BEGIN");
    await h.owner.query("LOCK TABLE sale_items IN ACCESS EXCLUSIVE MODE");
    let r: Refresh;
    try {
      r = await worker.$transaction(async (t) => {
        await t.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
        return (await t.$queryRaw<{ r: Refresh }[]>`SELECT app_rpt_refresh() AS r`)[0]!.r;
      });
    } finally {
      await h.owner.query("ROLLBACK");
    }
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/lock timeout/);
    const s = await state();
    expect(s.ok).toBe(false);
    expect(s.error).toMatch(/lock timeout/);
    expect(s.refreshed_at.getTime()).toBe(good.refreshed_at.getTime());
    expect(s.last_attempt_at!.getTime()).toBeGreaterThan(good.refreshed_at.getTime());
    // The next good refresh clears it.
    expect(
      (await worker.$queryRaw<{ r: Refresh }[]>`SELECT app_rpt_refresh() AS r`)[0]!.r.status,
    ).toBe("ok");
    expect(await state()).toMatchObject({ ok: true, error: null });
  });

  it("app_rpt_tenants answers live salon ids only, to the worker's login (app_worker); app_user is refused (Phase 17)", async () => {
    await expectPgError(h.app.$queryRaw`SELECT * FROM app_rpt_tenants()`, "42501");
    const worker = createPrisma({ url: process.env.TEST_WORKER_URL! });
    try {
      const rows = await worker.$queryRaw<Record<string, unknown>[]>`SELECT * FROM app_rpt_tenants()`;
      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(Object.keys(rows[0]!)).toEqual(["tenant_id"]);
    } finally {
      await worker.$disconnect();
    }
  });
});
