// Phase 15 stats.rebuild on a real Postgres and Redis: drifted client stats are put right (by Phase 8's rules: paid
// sales only, wallet and gift-card lines are not spending), untouched clients are left alone, the report view
// rpt.client_visits is refreshed (and its time noted), and the nightly scheduler is registered and runs the job.
// Phase 15 review: on the stats pool's real settings (statsPrismaOptions, as main.ts builds it), and only on this
// file's own salon (tenantIds), never every salon of a shared database.
import { randomUUID } from "node:crypto";
import { QueueEvents } from "bullmq";
import { createPrisma, type PrismaClient } from "@salon/db";
import { connectionFromUrl } from "../src/queues";
import { rebuildStats, statsPrismaOptions } from "../src/stats/rebuild";
import { STATS_REBUILD_CRON, startStatsWorkers } from "../src/stats/queues";

let admin: PrismaClient;
let app: PrismaClient;
const tenantId = randomUUID();
let branchId: string;
const mine = { tenantIds: [tenantId] };

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma(statsPrismaOptions(process.env.TEST_DATABASE_URL!));
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug) VALUES (${tenantId}::uuid, ${`SR ${tenantId.slice(0, 6)}`}, ${`sr-${tenantId}`})`;
  branchId = (
    await admin.$queryRaw<
      { id: string }[]
    >`INSERT INTO branches (tenant_id, name, is_default) VALUES (${tenantId}::uuid, 'Main', true) RETURNING id`
  )[0]!.id;
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
});

async function sale(
  clientId: string,
  status: "paid" | "open" | "refunded",
  lines: Array<{ type: "service" | "wallet" | "gift_card"; total: number }>,
  closedAt: Date,
) {
  const total = lines.reduce((s, l) => s + l.total, 0);
  const s = await admin.sale.create({
    data: {
      tenantId,
      branchId,
      clientId,
      status,
      total,
      paidTotal: status === "open" ? 0 : total,
      subtotal: total,
      closedAt: status === "open" ? null : closedAt,
    },
  });
  for (const l of lines)
    await admin.saleItem.create({
      data: {
        tenantId,
        saleId: s.id,
        itemType: l.type,
        name: l.type,
        unitPrice: l.total,
        total: l.total,
      },
    });
  return s;
}
const stats = (id: string) =>
  admin.client.findUniqueOrThrow({
    where: { id },
    select: { visitsCount: true, totalSpent: true, lastVisitAt: true },
  });
const visits = async (id: string) =>
  (
    await admin.$queryRaw<
      Array<{ visits: number; spent: string }>
    >`SELECT visits, spent::text AS spent FROM rpt.client_visits WHERE tenant_id = ${tenantId}::uuid AND client_id = ${id}::uuid`
  )[0];

describe("rebuildStats", () => {
  it("puts drifted client stats right, leaves the rest alone, and refreshes the report view", async () => {
    const a = await admin.client.create({
      data: { tenantId, firstName: `SR ${randomUUID().slice(0, 6)}` },
    });
    const b = await admin.client.create({
      data: { tenantId, firstName: `SR ${randomUUID().slice(0, 6)}` },
    });
    const d1 = new Date("2026-11-02T15:00:00Z");
    const d2 = new Date("2026-11-20T18:30:00Z");
    await sale(
      a.id,
      "paid",
      [
        { type: "service", total: 80 },
        { type: "wallet", total: 50 },
      ],
      d1,
    );
    await sale(a.id, "paid", [{ type: "service", total: 40.5 }], d2);
    await sale(a.id, "paid", [{ type: "gift_card", total: 25 }], new Date("2026-11-25T10:00:00Z")); // credit only: no visit
    await sale(a.id, "open", [{ type: "service", total: 999 }], d2); // not paid: not counted
    await sale(a.id, "refunded", [{ type: "service", total: 70 }], d1); // refunded: not counted
    // Drift both clients' stored numbers (as a missed recompute would leave them).
    await admin.client.update({
      where: { id: a.id },
      data: { visitsCount: 9, totalSpent: 1, lastVisitAt: null },
    });
    await admin.client.update({
      where: { id: b.id },
      data: { visitsCount: 0, totalSpent: 0, lastVisitAt: null },
    });
    const before = (
      await admin.$queryRaw<
        Array<{ at: Date | null }>
      >`SELECT app_rpt_refreshed_at('client_visits') AS at`
    )[0]!.at;

    const r = await rebuildStats(app, console.error, mine);
    expect(r.failed).toBe(0);
    expect(r.tenants).toBe(1);
    expect(r.refresh).toBe("ok");
    expect(r.clientsFixed).toBeGreaterThanOrEqual(1);
    const sa = await stats(a.id);
    expect(sa.visitsCount).toBe(2);
    expect(sa.totalSpent.toFixed(2)).toBe("120.50");
    expect(sa.lastVisitAt?.toISOString()).toBe(d2.toISOString());
    const sb = await stats(b.id);
    expect(sb.visitsCount).toBe(0);
    expect(sb.totalSpent.toFixed(2)).toBe("0.00");

    // The report view now has the client, with the same numbers.
    expect(await visits(a.id)).toEqual({ visits: 2, spent: "120.50" });
    const after = (
      await admin.$queryRaw<Array<{ at: Date }>>`SELECT app_rpt_refreshed_at('client_visits') AS at`
    )[0]!.at;
    expect(after.getTime()).toBeGreaterThan(before?.getTime() ?? 0);
    expect(new Date(r.refreshedAt).getTime()).toBeGreaterThanOrEqual(after.getTime());

    // Nothing drifted any more: a second run fixes nothing in this salon.
    const again = await rebuildStats(app, console.error, mine);
    expect(again.clientsFixed).toBe(0);
  });

  it("uses the stats pool's settings (main.ts builds the pool from the same helper)", () => {
    expect(statsPrismaOptions("postgresql://x")).toEqual({
      url: "postgresql://x",
      poolMax: 2,
      queryTimeoutMs: 600_000,
      applicationName: "salon-crm-stats",
    });
  });

  it("a failed refresh is logged, and the result says so with the last good build's time", async () => {
    const logs: string[] = [];
    const before = (
      await admin.$queryRaw<Array<{ at: Date }>>`SELECT app_rpt_refreshed_at('client_visits') AS at`
    )[0]!.at;
    // A stand-in whose refresh answers "failed" (as the function does when REFRESH errors: it records it and returns).
    const failing = {
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
        strings.join("?").includes("app_rpt_refresh()")
          ? Promise.resolve([
              { r: { status: "failed", error: "QA: out of disk", at: new Date().toISOString() } },
            ])
          : app.$queryRaw(strings, ...values),
    } as unknown as PrismaClient;
    const r = await rebuildStats(failing, (m) => logs.push(m), mine);
    expect(r.refresh).toBe("failed");
    expect(logs).toEqual([expect.stringContaining("QA: out of disk")]);
    expect(new Date(r.refreshedAt).getTime()).toBe(before.getTime());
  });

  it("as app_user the view itself stays closed (only the SECURITY DEFINER functions reach it)", async () => {
    await expect(app.$queryRaw`SELECT count(*) FROM rpt.client_visits`).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe("stats queue against real Redis", () => {
  const connection = connectionFromUrl(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/12");
  const prefix = `test-${randomUUID()}`;
  let w: ReturnType<typeof startStatsWorkers>;
  let events: QueueEvents;
  beforeAll(() => {
    w = startStatsWorkers(
      connection,
      prefix,
      { prisma: app, tenantIds: [tenantId] },
      () => undefined,
    );
    events = new QueueEvents("stats", { connection, prefix });
  });
  afterAll(async () => {
    await w.statsQueue.obliterate({ force: true });
    await events.close();
    await w.close();
  });

  it("registers the nightly scheduler", async () => {
    await w.schedule();
    await w.schedule(); // idempotent
    const s = await w.statsQueue.getJobSchedulers();
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ key: "stats.rebuild", pattern: STATS_REBUILD_CRON });
  });

  it("runs a rebuild job end to end and fails an unknown kind", async () => {
    await events.waitUntilReady();
    const job = await w.statsQueue.add("rebuild", { kind: "rebuild" });
    await expect(job.waitUntilFinished(events, 30_000)).resolves.toMatchObject({
      tenants: 1,
      failed: 0,
    });
    const bad = await w.statsQueue.add("x", { kind: "nope" } as never, { attempts: 1 });
    await expect(bad.waitUntilFinished(events, 10_000)).rejects.toThrow(/Unknown stats job kind/);
  });
});
