// Phase 16 (Dev A), billing review: the worker's items. 2 (the dunning step under the webhooks' lock, its write only
// over the status it read, the repair of a trial-ended salon with a paid subscription), 11 (days 7 / 11 / 14 from the
// first failure, in the emails too), 17 (a re-sync queued when the quantities differ from what was last pushed), 22 (each
// email claimed per recipient), A (an incomplete subscription with a paid invoice counts as live), 23 (the salon list
// without app_billing_scan), 13 (what the AI-minutes counter leaves out).
import { randomUUID } from "node:crypto";
import { createPrisma, type PrismaClient, withTenant } from "@salon/db";
import { Redis } from "ioredis";
import { type DunningDeps, nextStep, runDunning } from "../src/billing/dunning";
import type { Mail } from "../src/billing/mail";

const DAY = 86_400_000;
let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
const mails: Mail[] = [];
const mine: string[] = [];
const resynced: string[] = [];
let deps: DunningDeps;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  redis = new Redis(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/12");
  deps = {
    prisma: app,
    redis,
    sendMail: async (m) => void mails.push(m),
    publish: async () => undefined,
    appName: "Salon CRM",
    webUrl: "http://web.test",
    tenantIds: mine,
    resync: async (t) => void resynced.push(t),
  };
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
  redis.disconnect();
});
beforeEach(() => {
  mails.length = 0;
  mine.length = 0;
  resynced.length = 0;
});

async function salon(o: { status?: string; trialEndsAt?: Date | null; owners?: number } = {}) {
  const id = randomUUID();
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug, status, trial_ends_at) VALUES (${id}::uuid, ${`Rev ${id.slice(0, 6)}`}, ${`rev-${id}`}, ${o.status ?? "trial"}::"TenantStatus", ${o.trialEndsAt ?? null})`;
  await admin.$executeRaw`INSERT INTO branches (tenant_id, name, is_default) VALUES (${id}::uuid, 'Main', true)`;
  const emails: string[] = [];
  for (let i = 0; i < (o.owners ?? 1); i++) {
    const email = `rev${i}.${id.slice(0, 8)}@example.test`;
    const user = await admin.user.create({ data: { email, name: "Owner" } });
    await admin.membership.create({ data: { tenantId: id, userId: user.id, role: "owner" } });
    emails.push(email);
  }
  mine.push(id);
  return { id, emails };
}
const status = async (id: string) => (await admin.tenant.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
const m = { app: "A", link: "L" };

describe("item 11: days 7, 11 and 14 from the first failed payment", () => {
  it("nextStep: the read-only email names day 14; the warning comes at day 11; suspension at day 14", () => {
    const since = new Date("2027-05-01T00:00:00Z");
    const ro = nextStep({ status: "past_due", trialEndsAt: null, name: "S" }, { pastDueSince: since, restrictedSince: null, restrictedReason: null, restoredAt: null, adminSuspendedAt: null }, "past_due", new Date(since.getTime() + 7 * DAY + 1), m);
    expect(ro.status).toBe("read_only");
    const mail = ro.notices.find((n) => n.kind === "read_only")!.mail("o@x.test");
    expect(mail.text).toContain(new Intl.DateTimeFormat("en-CA", { dateStyle: "long", timeZone: "UTC" }).format(new Date(since.getTime() + 14 * DAY)));
    const b = { pastDueSince: since, restrictedSince: new Date(since.getTime() + 7 * DAY), restrictedReason: "payment_failed", restoredAt: null, adminSuspendedAt: null };
    const t = { status: "read_only", trialEndsAt: null, name: "S" };
    expect(nextStep(t, b, "past_due", new Date(since.getTime() + 11 * DAY - 1000), m).notices).toEqual([]);
    expect(nextStep(t, b, "past_due", new Date(since.getTime() + 11 * DAY + 1000), m).notices.map((n) => n.kind)).toEqual(["suspend_soon"]);
    expect(nextStep(t, b, "past_due", new Date(since.getTime() + 14 * DAY + 1000), m).status).toBe("suspended");
  });

  it("after a long gap (first run at day 30): read-only, and suspension no sooner than the 3-day warning after it", () => {
    const since = new Date("2027-05-01T00:00:00Z");
    const day30 = new Date(since.getTime() + 30 * DAY);
    const ro = nextStep({ status: "past_due", trialEndsAt: null, name: "S" }, { pastDueSince: since, restrictedSince: null, restrictedReason: null, restoredAt: null, adminSuspendedAt: null }, "past_due", day30, m);
    expect(ro.status).toBe("read_only");
    const fmt = (d: Date) => new Intl.DateTimeFormat("en-CA", { dateStyle: "long", timeZone: "UTC" }).format(d);
    expect(ro.notices.find((n) => n.kind === "read_only")!.mail("o@x.test").text).toContain(fmt(new Date(day30.getTime() + 3 * DAY)));
    const b = { pastDueSince: since, restrictedSince: day30, restrictedReason: "payment_failed", restoredAt: null, adminSuspendedAt: null };
    const t = { status: "read_only", trialEndsAt: null, name: "S" };
    const next = nextStep(t, b, "past_due", new Date(day30.getTime() + 3600_000), m);
    expect(next.status).toBeUndefined();
    expect(next.notices.map((n) => n.kind)).toEqual(["suspend_soon"]);
    expect(nextStep(t, b, "past_due", new Date(day30.getTime() + 3 * DAY), m).status).toBe("suspended");
  });
});

describe("item 2: dunning and the webhooks", () => {
  it("nextStep repairs read-only after a trial when a live subscription is active; not when it is past due", () => {
    const t = { status: "read_only", trialEndsAt: new Date("2027-01-01T00:00:00Z"), name: "S" };
    const b = { pastDueSince: null, restrictedSince: new Date("2027-01-01T00:00:00Z"), restrictedReason: "trial_ended", restoredAt: null, adminSuspendedAt: null };
    expect(nextStep(t, b, "active", new Date("2027-01-02T00:00:00Z"), m)).toMatchObject({ status: "active", billing: { restrictedSince: null, restrictedReason: null } });
    expect(nextStep(t, b, "past_due", new Date("2027-01-02T00:00:00Z"), m).status).toBeUndefined();
    expect(nextStep(t, b, false, new Date("2027-01-02T00:00:00Z"), m).status).toBeUndefined();
  });

  it("a trial-ended salon whose subscription is active is put back to active by the run", async () => {
    const s = await salon({ status: "read_only", trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    await admin.tenantBilling.create({ data: { tenantId: s.id, restrictedSince: new Date("2027-01-01T00:00:00Z"), restrictedReason: "trial_ended" } });
    await admin.subscription.create({ data: { tenantId: s.id, provider: "stripe", providerSubscriptionId: `sub_${s.id}`, status: "active" } });
    await runDunning(deps, new Date("2027-01-02T00:00:00Z"));
    expect(await status(s.id)).toBe("active");
  });

  it("waits for the salon's billing lock (a webhook in progress) and then writes over the status it reads", async () => {
    const s = await salon({ trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    // A webhook holds the lock and makes the salon active (it paid) before the run reads the status.
    let release!: () => void;
    const held = withTenant(admin, s.id, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${s.id}:billing-dunning`}, 0))`;
      await tx.tenant.update({ where: { id: s.id }, data: { status: "active" } });
      await tx.subscription.create({ data: { tenantId: s.id, provider: "stripe", providerSubscriptionId: `sub_l_${s.id}`, status: "active" } });
      await new Promise<void>((r) => (release = r));
    });
    await new Promise((r) => setTimeout(r, 100));
    const run = runDunning(deps, new Date("2027-01-02T00:00:00Z"));
    await new Promise((r) => setTimeout(r, 200));
    release();
    await held;
    expect(await run).toMatchObject({ moved: 0 });
    expect(await status(s.id)).toBe("active");
  });
});

describe("item A: an incomplete subscription that was paid", () => {
  it("counts as live: the trial's end doesn't make the salon read-only", async () => {
    const s = await salon({ trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    const sub = await admin.subscription.create({ data: { tenantId: s.id, provider: "stripe", providerSubscriptionId: `sub_i_${s.id}`, status: "incomplete" } });
    await admin.platformInvoice.create({ data: { tenantId: s.id, amount: 79, status: "paid", issuedAt: new Date(), paidAt: new Date(sub.createdAt.getTime() + 1000) } });
    await runDunning(deps, new Date("2027-01-02T00:00:00Z"));
    expect(await status(s.id)).toBe("trial");
  });
});

describe("item 22: each email claimed per recipient", () => {
  it("two owners: one claim each; a failed send to one is tried again for that one only", async () => {
    const s = await salon({ trialEndsAt: new Date("2027-03-03T00:00:00Z"), owners: 2 }); // a reminder (the salon stays on trial)
    let fail: string | null = s.emails[1]!;
    const sent: string[] = [];
    const d = { ...deps, sendMail: async (x: Mail) => {
      if (x.to === fail) throw new Error("smtp down");
      sent.push(x.to);
    } };
    await expect(runDunning(d, new Date("2027-03-02T00:00:00Z"))).resolves.toMatchObject({ scanned: 1 });
    expect(sent).toEqual([s.emails[0]]);
    const rows = await admin.billingNotice.findMany({ where: { tenantId: s.id }, select: { recipient: true, sentTo: true } });
    expect(rows).toEqual([{ recipient: s.emails[0], sentTo: [s.emails[0]] }]);
    fail = null;
    await runDunning(d, new Date("2027-03-02T01:00:00Z"));
    expect(sent).toEqual([s.emails[0], s.emails[1]]);
    await runDunning(d, new Date("2027-03-02T02:00:00Z"));
    expect(sent).toHaveLength(2);
  });
});

describe("item 17: lost syncs", () => {
  it("queues a re-sync (and logs it) when what the salon should pay for differs from what was last pushed", async () => {
    const s = await salon({ status: "active" });
    const team = await admin.plan.findUniqueOrThrow({ where: { code: "team" } });
    await admin.tenant.update({ where: { id: s.id }, data: { planId: team.id } });
    const sub = await admin.subscription.create({ data: { tenantId: s.id, provider: "stripe", providerSubscriptionId: `sub_s_${s.id}`, status: "active", planId: team.id, synced: { quantity: 1, staff: 0 } } });
    const logs: string[] = [];
    await runDunning(deps, new Date(), (x) => void logs.push(x));
    expect(resynced).toEqual([]);
    // Four staff on a 3-staff plan that bills extras: one extra, not pushed.
    for (let i = 0; i < 4; i++) await admin.staff.create({ data: { tenantId: s.id, name: `S${i}` } });
    await runDunning(deps, new Date(), (x) => void logs.push(x));
    expect(resynced).toEqual([s.id]);
    expect(logs.join("\n")).toContain("re-sync queued");
    await admin.subscription.update({ where: { id: sub.id }, data: { synced: { quantity: 1, staff: 1 } } });
    resynced.length = 0;
    await runDunning(deps, new Date());
    expect(resynced).toEqual([]);
  });
});

describe("items 23 and 13", () => {
  it("lists salons without app_billing_scan (no longer app_user's), skipping cancelled ones", async () => {
    await expect(app.$queryRaw`SELECT * FROM app_billing_scan(NULL::uuid, 1)`).rejects.toThrow(/permission denied/);
    const s = await salon({ status: "cancelled" });
    const all = { ...deps, tenantIds: undefined };
    const r = await runDunning(all, new Date());
    expect(r.scanned).toBeGreaterThan(0);
    expect(await status(s.id)).toBe("cancelled");
  });

  it("aiSeconds beside aiMinutes: browser test calls and machine-answered outbound calls left out of both", async () => {
    const s = await salon({ status: "active" });
    const ins = (direction: string, provider: string, answeredBy: string | null, dur: number) =>
      admin.$executeRawUnsafe(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, answered_by, duration_s) VALUES ('${s.id}', '${direction}', 'a', 'b', '${provider}', 'completed', ${answeredBy ? `'${answeredBy}'` : "NULL"}, ${dur})`);
    await ins("inbound", "browser", "ai", 600);
    await ins("outbound", "twilio", "machine", 90);
    await ins("inbound", "twilio", "ai", 61);
    await runDunning(deps, new Date());
    const now = new Date();
    const p = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const rows = await admin.usageCounter.findMany({ where: { tenantId: s.id, period: p, metric: { in: ["aiMinutes", "aiSeconds"] } }, orderBy: { metric: "asc" } });
    expect(rows.map((r) => [r.metric, Number(r.value)])).toEqual([["aiMinutes", 2], ["aiSeconds", 61]]);
  });
});
