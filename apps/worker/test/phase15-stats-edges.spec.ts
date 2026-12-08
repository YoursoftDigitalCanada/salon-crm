// QA edge cases for Phase 15's stats.rebuild (Dev A): the first refresh on an empty database, two rebuilds at once,
// a rebuild while sales are being written, the refresh time moving forward, the client-stat rules (wallet top-ups and
// gift cards are not spending or visits; refunded, open, void and deleted sales don't count), one salon failing, a
// deleted salon skipped, and the queue running one rebuild at a time with the scheduler's retry options.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { QueueEvents } from "bullmq";
import { createPrisma, type PrismaClient } from "@salon/db";
import { connectionFromUrl } from "../src/queues";
import { rebuildStats } from "../src/stats/rebuild";
import { startStatsWorkers } from "../src/stats/queues";

jest.setTimeout(180_000);

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { prepareTestDb } = require(path.resolve(__dirname, "../../../packages/db/scripts/test-db.cjs")) as {
  prepareTestDb: (name: string, o?: { seed?: boolean }) => Promise<{ app: string; admin: string; owner: string; worker: string }>;
};

let admin: PrismaClient;
let app: PrismaClient;
let app2: PrismaClient;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 6, queryTimeoutMs: 60_000 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4, queryTimeoutMs: 120_000 });
  app2 = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4, queryTimeoutMs: 120_000 });
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect(), app2.$disconnect()]);
});

/** A salon of our own (a tenant and its default branch), so nothing here depends on the demo data. */
async function salon(deleted = false) {
  const id = randomUUID();
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug, deleted_at) VALUES (${id}::uuid, ${`QA15 ${id.slice(0, 6)}`}, ${`qa15-${id}`}, ${deleted ? new Date() : null})`;
  const [b] = await admin.$queryRaw<{ id: string }[]>`INSERT INTO branches (tenant_id, name, is_default) VALUES (${id}::uuid, 'Main', true) RETURNING id`;
  return { tenantId: id, branchId: b!.id };
}
type Salon = Awaited<ReturnType<typeof salon>>;
const client = (s: Salon, name = "QA") => admin.client.create({ data: { tenantId: s.tenantId, firstName: `${name} ${randomUUID().slice(0, 6)}` } });

type Line = { type: "service" | "product" | "wallet" | "gift_card"; total: number; deleted?: boolean };
async function sale(s: Salon, clientId: string, status: "paid" | "open" | "refunded" | "void", lines: Line[], at: Date, o: { deleted?: boolean } = {}) {
  const total = lines.reduce((x, l) => x + l.total, 0);
  const row = await admin.sale.create({
    data: { tenantId: s.tenantId, branchId: s.branchId, clientId, status, total, paidTotal: status === "open" ? 0 : total, subtotal: total, closedAt: status === "open" ? null : at, createdAt: at, deletedAt: o.deleted ? new Date() : null },
  });
  for (const l of lines) await admin.saleItem.create({ data: { tenantId: s.tenantId, saleId: row.id, itemType: l.type, name: l.type, unitPrice: l.total, total: l.total, deletedAt: l.deleted ? new Date() : null } });
  return row;
}
const stats = async (id: string) => {
  const c = await admin.client.findUniqueOrThrow({ where: { id }, select: { visitsCount: true, totalSpent: true, lastVisitAt: true } });
  return { visits: c.visitsCount, spent: c.totalSpent.toFixed(2), last: c.lastVisitAt?.toISOString() ?? null };
};
const view = async (s: Salon, id: string) =>
  (await admin.$queryRaw<{ visits: number; spent: string; first: Date | null; last: Date | null }[]>`
    SELECT visits, spent::text AS spent, first_visit_at AS first, last_visit_at AS last FROM rpt.client_visits WHERE tenant_id = ${s.tenantId}::uuid AND client_id = ${id}::uuid`)[0] ?? null;
const drift = (id: string) => admin.client.update({ where: { id }, data: { visitsCount: 77, totalSpent: 7.77, lastVisitAt: new Date("2000-01-01T00:00:00Z") } });
const refreshedAt = async () => (await admin.$queryRaw<{ at: Date | null }[]>`SELECT app_rpt_refreshed_at('client_visits') AS at`)[0]!.at;

describe("stats.rebuild on an empty database", () => {
  const name = "salon_crm_workertest_qa15a_empty";
  let empty: PrismaClient | null = null;
  afterAll(async () => {
    await empty?.$disconnect();
    // Drop the private copy again (superuser, as test-db.cjs connects).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pg = require(require.resolve("pg", { paths: [path.resolve(__dirname, "../../../packages/db")] })) as {
      Client: new (o: { connectionString: string }) => { connect(): Promise<void>; query(q: string): Promise<unknown>; end(): Promise<void> };
    };
    const os = await import("node:os");
    const c = new pg.Client({ connectionString: process.env.PG_SUPER_URL ?? `postgresql://${os.userInfo().username}@localhost:5432/postgres` });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.end();
  });

  it("the first refresh with no salon at all: nothing to fix, nothing failed, the view refreshed and its time noted; twice in a row too", async () => {
    const urls = await prepareTestDb(name, { seed: false });
    // Phase 17: the worker's own login (app_worker; app_user may no longer list every salon).
    empty = createPrisma({ url: urls.worker, poolMax: 2, queryTimeoutMs: 60_000 });
    const before = (await empty.$queryRaw<{ at: Date }[]>`SELECT app_rpt_refreshed_at('client_visits') AS at`)[0]!.at;
    const r1 = await rebuildStats(empty, () => undefined);
    expect(r1).toMatchObject({ tenants: 0, clientsFixed: 0, failed: 0 });
    const r2 = await rebuildStats(empty, () => undefined);
    expect(r2).toMatchObject({ tenants: 0, clientsFixed: 0, failed: 0 });
    expect(new Date(r2.refreshedAt).getTime()).toBeGreaterThan(new Date(r1.refreshedAt).getTime());
    const after = (await empty.$queryRaw<{ at: Date }[]>`SELECT app_rpt_refreshed_at('client_visits') AS at`)[0]!.at;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
    // Still nothing to read, with or without a salon in the session.
    expect((await empty.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM app_rpt_client_visits()`)[0]!.n).toBe(0);
  });
});

describe("client stats rules (Phase 8's)", () => {
  it("wallet top-ups and gift cards are neither visits nor spending; refunded, open, void and deleted sales don't count; a paid sale with no lines is a visit", async () => {
    const s = await salon();
    const walletOnly = await client(s, "Wallet");
    const mixed = await client(s, "Mixed");
    const noise = await client(s, "Noise");
    const bare = await client(s, "Bare");
    const t1 = new Date("2026-10-01T10:00:00Z");
    const t2 = new Date("2026-10-15T10:00:00Z");
    const t3 = new Date("2026-11-20T10:00:00Z");
    await sale(s, walletOnly.id, "paid", [{ type: "wallet", total: 500 }], t1);
    await sale(s, walletOnly.id, "paid", [{ type: "gift_card", total: 50 }, { type: "wallet", total: 25 }], t2);
    await sale(s, mixed.id, "paid", [{ type: "service", total: 80.1 }, { type: "wallet", total: 100 }, { type: "gift_card", total: 20 }], t1);
    await sale(s, mixed.id, "paid", [{ type: "product", total: 0.2 }], t2);
    await sale(s, noise.id, "refunded", [{ type: "service", total: 70 }], t1);
    await sale(s, noise.id, "open", [{ type: "service", total: 70 }], t2);
    await sale(s, noise.id, "void", [{ type: "service", total: 70 }], t2);
    await sale(s, noise.id, "paid", [{ type: "service", total: 70 }], t3, { deleted: true });
    await sale(s, bare.id, "paid", [], t3);
    for (const id of [walletOnly.id, mixed.id, noise.id, bare.id]) await drift(id);

    const r = await rebuildStats(app, () => undefined);
    expect(r.failed).toBe(0);
    expect(await stats(walletOnly.id)).toEqual({ visits: 0, spent: "0.00", last: null });
    expect(await stats(mixed.id)).toEqual({ visits: 2, spent: "80.30", last: t2.toISOString() });
    expect(await stats(noise.id)).toEqual({ visits: 0, spent: "0.00", last: null });
    // A paid sale with nothing on it (only possible by hand) is a visit of 0.00, as app_recompute_client_stats says (pinned).
    expect(await stats(bare.id)).toEqual({ visits: 1, spent: "0.00", last: t3.toISOString() });
    // The report view says the same.
    expect(await view(s, walletOnly.id)).toMatchObject({ visits: 0, spent: "0.00", first: null, last: null });
    expect(await view(s, mixed.id)).toMatchObject({ visits: 2, spent: "80.30" });
    expect((await view(s, mixed.id))!.first!.toISOString()).toBe(t1.toISOString());
    expect(await view(s, noise.id)).toMatchObject({ visits: 0, spent: "0.00" });
    // The rules are the live recompute's: running Phase 8's own function gives the same numbers.
    for (const id of [walletOnly.id, mixed.id, noise.id, bare.id]) {
      const want = await stats(id);
      await drift(id);
      await admin.$executeRaw`SELECT app_recompute_client_stats(${s.tenantId}::uuid, ${id}::uuid)`;
      expect([id, await stats(id)]).toEqual([id, want]);
    }
  });

  it("a deleted salon is not rebuilt; a client of another salon is untouched by this salon's rebuild", async () => {
    const gone = await salon(true);
    const live = await salon();
    const g = await client(gone);
    const l = await client(live);
    await sale(gone, g.id, "paid", [{ type: "service", total: 10 }], new Date("2026-10-01T10:00:00Z"));
    await sale(live, l.id, "paid", [{ type: "service", total: 10 }], new Date("2026-10-01T10:00:00Z"));
    await drift(g.id);
    await drift(l.id);
    const ids = (await app.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id::text FROM app_rpt_tenants()`).map((x) => x.tenant_id);
    expect(ids.includes(gone.tenantId)).toBe(false);
    expect(ids.includes(live.tenantId)).toBe(true);
    await app.$queryRaw`WITH scope AS MATERIALIZED (SELECT set_config('app.tenant_id', ${live.tenantId}, true) AS t) SELECT app_rpt_rebuild_client_stats(${live.tenantId}::uuid) AS n FROM scope`;
    // Outside its own scope the function refuses (the review's fix): no salon can rebuild another.
    await expect(app.$queryRaw`SELECT app_rpt_rebuild_client_stats(${live.tenantId}::uuid) AS n`).rejects.toThrow(/only the current salon/);
    await expect(
      app.$queryRaw`WITH scope AS MATERIALIZED (SELECT set_config('app.tenant_id', ${gone.tenantId}, true) AS t) SELECT app_rpt_rebuild_client_stats(${live.tenantId}::uuid) AS n FROM scope`,
    ).rejects.toThrow(/only the current salon/);
    expect((await stats(l.id)).visits).toBe(1);
    expect((await stats(g.id)).visits).toBe(77);
    await rebuildStats(app, () => undefined);
    expect((await stats(g.id)).visits).toBe(77);
  });
});

describe("rebuilds at the same time, and while sales are written", () => {
  it("two rebuilds at once both finish, nothing fails, and the numbers are right", async () => {
    const s = await salon();
    const cs = await Promise.all([client(s), client(s), client(s)]);
    for (const [i, c] of cs.entries()) {
      await sale(s, c.id, "paid", [{ type: "service", total: 10 + i }, { type: "wallet", total: 5 }], new Date(Date.UTC(2026, 9, 1 + i, 12)));
      await drift(c.id);
    }
    const before = await refreshedAt();
    const [a, b] = await Promise.all([rebuildStats(app, () => undefined), rebuildStats(app2, () => undefined)]);
    expect([a.failed, b.failed]).toEqual([0, 0]);
    // One refresh at a time: the other is skipped (never failed).
    expect([a.refresh, b.refresh].sort()).toEqual(expect.arrayContaining(["ok"]));
    expect([a.refresh, b.refresh]).not.toContain("failed");
    // Between them, each drifted client was put right once (the other run found it already right), or both raced: never more than twice.
    for (const [i, c] of cs.entries()) expect(await stats(c.id)).toEqual({ visits: 1, spent: (10 + i).toFixed(2), last: new Date(Date.UTC(2026, 9, 1 + i, 12)).toISOString() });
    const after = await refreshedAt();
    expect(after!.getTime()).toBeGreaterThan(before?.getTime() ?? 0);
    expect(Math.max(new Date(a.refreshedAt).getTime(), new Date(b.refreshedAt).getTime())).toBeGreaterThanOrEqual(after!.getTime());
  });

  it("a rebuild while sales are being written neither fails nor blocks them; the next quiet rebuild is exact", async () => {
    const s = await salon();
    const cs = await Promise.all(Array.from({ length: 5 }, () => client(s)));
    // Enough rows that a refresh takes a moment.
    for (const c of cs) for (let k = 0; k < 4; k++) await sale(s, c.id, "paid", [{ type: "service", total: 1.1 }], new Date(Date.UTC(2026, 8, 1 + k, 9)));
    let writing = true;
    let written = 0;
    const errors: string[] = [];
    const writer = (async () => {
      while (writing) {
        const c = cs[written % cs.length]!;
        try {
          await sale(s, c.id, "paid", [{ type: "service", total: 0.1 }, { type: "wallet", total: 1 }], new Date(Date.UTC(2026, 10, 1, 9, written % 60)));
          await admin.$executeRaw`SELECT app_recompute_client_stats(${s.tenantId}::uuid, ${c.id}::uuid)`;
          written++;
        } catch (e) {
          errors.push(String(e));
        }
      }
    })();
    // Readers keep reading the view while it refreshes (CONCURRENTLY).
    const reader = (async () => {
      let reads = 0;
      while (writing) {
        await app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.tenant_id', ${s.tenantId}, true)`;
          await tx.$queryRaw`SELECT * FROM app_rpt_client_visits()`;
        });
        reads++;
      }
      return reads;
    })();
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await rebuildStats(app, (m) => errors.push(m)));
    writing = false;
    await writer;
    const reads = await reader;
    expect(errors).toEqual([]);
    expect(runs.every((r) => r.failed === 0)).toBe(true);
    expect(written).toBeGreaterThan(0);
    expect(reads).toBeGreaterThan(0);
    // Quiet now: one more rebuild, and every client's stats and view row are the truth.
    await rebuildStats(app, () => undefined);
    for (const [i, c] of cs.entries()) {
      const mine = Math.floor(written / cs.length) + (i < written % cs.length ? 1 : 0);
      const spent = (4 * 110 + mine * 10) / 100;
      expect([i, await stats(c.id)]).toEqual([i, expect.objectContaining({ visits: 4 + mine, spent: spent.toFixed(2) })]);
      expect([i, await view(s, c.id)]).toEqual([i, expect.objectContaining({ visits: 4 + mine, spent: spent.toFixed(2) })]);
    }
  });

  it("the refresh time (lifetime.asOf) only moves forward, run after run", async () => {
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await rebuildStats(app, () => undefined);
      const at = (await refreshedAt())!.getTime();
      expect(new Date(r.refreshedAt).getTime()).toBeGreaterThanOrEqual(at);
      seen.push(at);
    }
    expect(seen[1]!).toBeGreaterThan(seen[0]!);
    expect(seen[2]!).toBeGreaterThan(seen[1]!);
  });

  it("one salon failing is logged and skipped: the others are rebuilt and the view still refreshed", async () => {
    const bad = await salon();
    const good = await salon();
    const g = await client(good);
    await sale(good, g.id, "paid", [{ type: "service", total: 12 }], new Date("2026-10-02T10:00:00Z"));
    await drift(g.id);
    const before = await refreshedAt();
    // A Prisma stand-in whose call for the bad salon fails (as a lock timeout or a broken row would).
    const flaky = {
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join("?").includes("app_rpt_rebuild_client_stats") && values[0] === bad.tenantId) return Promise.reject(new Error("QA: canceling statement due to lock timeout"));
        return app.$queryRaw(strings, ...values);
      },
    } as unknown as PrismaClient;
    const logs: string[] = [];
    const r = await rebuildStats(flaky, (m) => logs.push(m));
    expect(r.failed).toBe(1);
    expect(logs).toEqual([expect.stringContaining(bad.tenantId)]);
    expect((await stats(g.id)).visits).toBe(1);
    expect((await refreshedAt())!.getTime()).toBeGreaterThan(before?.getTime() ?? 0);
  });
});

describe("the stats queue", () => {
  const connection = connectionFromUrl(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/8");
  const prefix = `qa15-${randomUUID()}`;
  let w: ReturnType<typeof startStatsWorkers>;
  let events: QueueEvents;
  beforeAll(() => {
    w = startStatsWorkers(connection, prefix, { prisma: app }, () => undefined);
    events = new QueueEvents("stats", { connection, prefix });
  });
  afterAll(async () => {
    await w.statsQueue.obliterate({ force: true });
    await events.close();
    await w.close();
  });

  it("the nightly scheduler retries once after 5 minutes; jobs added together run one at a time", async () => {
    await w.schedule();
    const sched = await w.statsQueue.getJobScheduler("stats.rebuild");
    expect(sched).toMatchObject({ key: "stats.rebuild", pattern: "15 3 * * *", tz: "UTC" });
    expect(sched?.template?.data).toEqual({ kind: "rebuild" });
    expect(sched?.template?.opts).toMatchObject({ attempts: 2, backoff: { type: "fixed", delay: 300_000 } });
    // The scheduler's own job waits for 03:15 UTC: remove it so only the two below run now.
    await w.statsQueue.removeJobScheduler("stats.rebuild");
    await events.waitUntilReady();
    const [j1, j2] = await Promise.all([w.statsQueue.add("rebuild", { kind: "rebuild" }), w.statsQueue.add("rebuild", { kind: "rebuild" })]);
    await Promise.all([j1.waitUntilFinished(events, 60_000), j2.waitUntilFinished(events, 60_000)]);
    const [a, b] = (await Promise.all([w.statsQueue.getJob(j1.id!), w.statsQueue.getJob(j2.id!)])).sort((x, y) => x!.processedOn! - y!.processedOn!);
    expect(b!.processedOn!).toBeGreaterThanOrEqual(a!.finishedOn!);
    expect(a!.returnvalue).toMatchObject({ failed: 0 });
    expect(b!.returnvalue).toMatchObject({ failed: 0 });
  });
});
