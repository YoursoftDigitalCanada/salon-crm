// Phase 16 (Dev A): billing.dunning on a real Postgres and Redis, travelling in time: trial reminders (3 days, 1 day),
// the trial's end (read-only), a failed payment's grace (7 days, a reminder at day 5), read-only → suspended (day 14, a
// warning 3 days before), the "restored" email, each notice once, an admin suspension left alone, a trial with a paid
// subscription left alone, usage counters written, and only this file's own salons touched (tenantIds).
import { randomUUID } from "node:crypto";
import { QueueEvents } from "bullmq";
import { createPrisma, type PrismaClient } from "@salon/db";
import type { RelayMessage } from "@salon/shared";
import { Redis } from "ioredis";
import { connectionFromUrl } from "../src/queues";
import { type DunningDeps, nextStep, runDunning } from "../src/billing/dunning";
import { mailSender, type Mail } from "../src/billing/mail";
import { BILLING_DUNNING_CRON, startBillingWorkers } from "../src/billing/queues";

const DAY = 86_400_000;
let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
const mails: Mail[] = [];
const published: RelayMessage[] = [];
const mine: string[] = [];
let deps: DunningDeps;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
  redis = new Redis(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/12");
  deps = {
    prisma: app,
    redis,
    sendMail: async (m) => void mails.push(m),
    publish: async (m) => void published.push(m),
    appName: "Salon CRM",
    webUrl: "http://web.test",
    tenantIds: mine,
  };
});
afterAll(async () => {
  await Promise.all([admin.$disconnect(), app.$disconnect()]);
  redis.disconnect();
});
beforeEach(() => {
  mails.length = 0;
  published.length = 0;
  mine.length = 0;
});

/** A salon with an owner, in the state given; it joins this run's salons. */
async function salon(o: { status?: string; trialEndsAt?: Date | null } = {}) {
  const id = randomUUID();
  const email = `dun.${id.slice(0, 8)}@example.test`;
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug, status, trial_ends_at) VALUES (${id}::uuid, ${`Dun ${id.slice(0, 6)}`}, ${`dun-${id}`}, ${o.status ?? "trial"}::"TenantStatus", ${o.trialEndsAt ?? null})`;
  await admin.$executeRaw`INSERT INTO branches (tenant_id, name, is_default) VALUES (${id}::uuid, 'Main', true)`;
  const user = await admin.user.create({ data: { email, name: "Owner" } });
  await admin.membership.create({ data: { tenantId: id, userId: user.id, role: "owner" } });
  mine.push(id);
  return { id, email };
}
const status = async (id: string) => (await admin.tenant.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
const billing = (id: string) => admin.tenantBilling.findUnique({ where: { tenantId: id } });
const kinds = () => mails.map((m) => m.kind);

describe("trial", () => {
  it("reminds 3 days and 1 day before the end, once each; at the end read-only with an email and a live update", async () => {
    const end = new Date("2027-03-15T12:00:00Z");
    const s = await salon({ trialEndsAt: end });
    await redis.set(`mc:${s.id}:someone`, "cached");

    await runDunning(deps, new Date(end.getTime() - 5 * DAY));
    expect(mails).toEqual([]);
    await runDunning(deps, new Date(end.getTime() - 3 * DAY + 1000));
    await runDunning(deps, new Date(end.getTime() - 2 * DAY)); // the same reminder: not again
    expect(kinds()).toEqual(["billing:trial_ending"]);
    expect(mails[0]).toMatchObject({ to: s.email, link: "http://web.test/settings/billing" });
    expect(mails[0]!.subject).toContain("ends in 3 days");
    await runDunning(deps, new Date(end.getTime() - 20 * 3600_000));
    expect(kinds()).toEqual(["billing:trial_ending", "billing:trial_ending"]);
    expect(mails[1]!.subject).toContain("ends in 1 day");
    expect(await status(s.id)).toBe("trial");
    expect(published).toEqual([]);

    await runDunning(deps, new Date(end.getTime() + 3600_000));
    expect(await status(s.id)).toBe("read_only");
    expect(await billing(s.id)).toMatchObject({ restrictedReason: "trial_ended" });
    expect(kinds().at(-1)).toBe("billing:trial_ended");
    expect(published).toEqual([{ tenantId: s.id, event: "tenant.updated", payload: { area: "billing" } }]);
    expect(await redis.get(`mc:${s.id}:someone`)).toBeNull();
    // Read-only after a trial is never suspended, however long it stays.
    await runDunning(deps, new Date(end.getTime() + 60 * DAY));
    expect(await status(s.id)).toBe("read_only");
    expect(kinds().filter((k) => k === "billing:trial_ended")).toHaveLength(1);
    const notices = await admin.billingNotice.findMany({ where: { tenantId: s.id }, orderBy: { createdAt: "asc" } });
    expect(notices.map((n) => n.kind)).toEqual(["trial_ending", "trial_ending", "trial_ended"]);
    expect(notices.every((n) => n.sentTo.join() === s.email)).toBe(true);
  });

  it("leaves a trial salon that already pays (its subscription live) alone", async () => {
    const end = new Date("2027-03-15T12:00:00Z");
    const s = await salon({ trialEndsAt: end });
    await admin.subscription.create({ data: { tenantId: s.id, provider: "stripe", providerSubscriptionId: `sub_${s.id}`, status: "active" } });
    await runDunning(deps, new Date(end.getTime() + DAY));
    expect(await status(s.id)).toBe("trial");
    expect(mails).toEqual([]);
  });
});

describe("failed payments", () => {
  it("past due: an email, a reminder at day 5, read-only at day 7; then a warning at day 11 and suspended at day 14", async () => {
    const since = new Date("2027-04-01T00:00:00Z");
    const s = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, pastDueSince: since } });

    await runDunning(deps, new Date(since.getTime() + 3600_000));
    expect(kinds()).toEqual(["billing:payment_failed"]);
    await runDunning(deps, new Date(since.getTime() + 4 * DAY));
    expect(kinds()).toHaveLength(1);
    await runDunning(deps, new Date(since.getTime() + 5 * DAY + 1000));
    expect(kinds().at(-1)).toBe("billing:read_only_soon");
    expect(await status(s.id)).toBe("past_due");

    const day7 = new Date(since.getTime() + 7 * DAY + 1000);
    await runDunning(deps, day7);
    expect(await status(s.id)).toBe("read_only");
    expect(await billing(s.id)).toMatchObject({ restrictedReason: "payment_failed", restrictedSince: day7 });
    expect(kinds().at(-1)).toBe("billing:read_only");

    // Review item 11 (changed): the warning and the suspension count from the first failed payment (days 11 and 14),
    // not from the day the salon became read-only (which made it day 21).
    await runDunning(deps, new Date(since.getTime() + 10 * DAY));
    expect(kinds().at(-1)).toBe("billing:read_only");
    await runDunning(deps, new Date(since.getTime() + 11 * DAY + 1000));
    expect(kinds().at(-1)).toBe("billing:suspend_soon");
    expect(await status(s.id)).toBe("read_only");
    await runDunning(deps, new Date(since.getTime() + 14 * DAY - 1000));
    expect(await status(s.id)).toBe("read_only");
    const day14 = new Date(since.getTime() + 14 * DAY + 1000);
    await runDunning(deps, day14);
    expect(await status(s.id)).toBe("suspended");
    expect(await billing(s.id)).toMatchObject({ suspendedSince: day14 });
    expect(kinds()).toEqual(["billing:payment_failed", "billing:read_only_soon", "billing:read_only", "billing:suspend_soon", "billing:suspended"]);
    expect(published.map((p) => p.tenantId)).toEqual([s.id, s.id]);
  });

  it("sends the 'restored' email once after a paid invoice brought the salon back", async () => {
    const s = await salon({ status: "active" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, restoredAt: new Date("2027-04-10T00:00:00Z") } });
    await runDunning(deps, new Date("2027-04-10T01:00:00Z"));
    await runDunning(deps, new Date("2027-04-10T02:00:00Z"));
    expect(kinds()).toEqual(["billing:restored"]);
  });

  it("never moves a salon the platform suspended", async () => {
    const s = await salon({ status: "suspended", trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    await admin.tenantBilling.create({ data: { tenantId: s.id, adminSuspendedAt: new Date("2027-01-02T00:00:00Z") } });
    await runDunning(deps, new Date("2027-06-01T00:00:00Z"));
    expect(await status(s.id)).toBe("suspended");
    expect(mails).toEqual([]);
  });

  it("a failed send releases the notice, so the next run tries it again", async () => {
    const s = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, pastDueSince: new Date("2027-05-01T00:00:00Z") } });
    const logs: string[] = [];
    let fail = true;
    const flaky: DunningDeps = { ...deps, sendMail: async (m) => (fail ? Promise.reject(new Error("mail down")) : void mails.push(m)) };
    await runDunning(flaky, new Date("2027-05-01T02:00:00Z"), (m) => logs.push(m));
    expect(logs).toEqual([expect.stringContaining("mail down")]);
    expect(await admin.billingNotice.count({ where: { tenantId: s.id } })).toBe(0);
    fail = false;
    await runDunning(flaky, new Date("2027-05-01T03:00:00Z"));
    expect(kinds()).toEqual(["billing:payment_failed"]);
  });
});

describe("usage counters and scope", () => {
  it("writes this month's usage per metric, and touches only the salons it was given", async () => {
    const s = await salon({ status: "active" });
    const other = await salon({ trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    mine.splice(mine.indexOf(other.id), 1);
    await admin.staff.create({ data: { tenantId: s.id, name: "A" } });
    await runDunning(deps, new Date("2027-02-03T10:00:00Z"));
    const rows = await admin.usageCounter.findMany({ where: { tenantId: s.id, period: "202702" }, orderBy: { metric: "asc" } });
    // Review item 13 (changed): aiSeconds (unrounded talk time) is written beside aiMinutes.
    expect(rows.map((r) => [r.metric, Number(r.value)])).toEqual([["aiMinutes", 0], ["aiSeconds", 0], ["branches", 1], ["phoneNumbers", 0], ["sms", 0], ["staff", 1], ["whatsapp", 0]]);
    // The other salon's trial ended long ago, but it isn't in this run.
    expect(await status(other.id)).toBe("trial");
  });
});

describe("nextStep (no database)", () => {
  const m = { app: "Salon CRM", link: "http://web.test/settings/billing" };
  it("sends one trial reminder, the nearest, to a salon that starts with 2 days left", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    const step = nextStep({ status: "trial", trialEndsAt: new Date(now.getTime() + 2 * DAY), name: "S" }, null, false, now, m);
    expect(step.notices.map((n) => [n.kind, n.key])).toEqual([["trial_ending", "2027-01-03T00:00:00.000Z:3"]]);
    expect(step.status).toBeUndefined();
  });
  it("starts the clock for a past-due salon with no start recorded", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    const step = nextStep({ status: "past_due", trialEndsAt: null, name: "S" }, null, true, now, m);
    expect(step.billing).toEqual({ pastDueSince: now });
    expect(step.notices.map((n) => n.kind)).toEqual(["payment_failed"]);
  });
});

describe("the mail sender", () => {
  it("captures into the dev mailbox the API reads (dev:mail), and sends through Resend otherwise", async () => {
    const r = new Redis(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/12");
    await mailSender({ MAIL_TRANSPORT: "capture", MAIL_FROM: "x" }, r)({ to: "a@example.test", subject: "S", html: "<p>h</p>", text: "t", kind: "billing:test" });
    expect(JSON.parse((await r.lindex("dev:mail", 0))!)).toMatchObject({ to: "a@example.test", kind: "billing:test", at: expect.any(String) });
    const calls: [string, RequestInit][] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await mailSender({ MAIL_TRANSPORT: "resend", MAIL_FROM: "Salon CRM <no-reply@x.test>", RESEND_API_KEY: "re_test" }, r, fakeFetch)({ to: "b@example.test", subject: "S", html: "h", text: "t", kind: "k" });
    expect(calls[0]![0]).toBe("https://api.resend.com/emails");
    expect(JSON.parse(String(calls[0]![1].body))).toMatchObject({ from: "Salon CRM <no-reply@x.test>", to: ["b@example.test"], subject: "S" });
    r.disconnect();
  });
});

describe("billing queue against real Redis", () => {
  const connection = connectionFromUrl(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/12");
  const prefix = `test-${randomUUID()}`;
  let w: ReturnType<typeof startBillingWorkers>;
  let events: QueueEvents;
  const ids: string[] = [];
  beforeAll(() => {
    w = startBillingWorkers(connection, prefix, { ...deps, tenantIds: ids }, () => undefined);
    events = new QueueEvents("billing", { connection, prefix });
  });
  afterAll(async () => {
    await w.billingQueue.obliterate({ force: true });
    await events.close();
    await w.close();
  });

  it("registers the hourly scheduler and runs the job as at the time it is given", async () => {
    await w.schedule();
    await w.schedule();
    const s = await w.billingQueue.getJobSchedulers();
    expect(s).toEqual([expect.objectContaining({ key: "billing.dunning", pattern: BILLING_DUNNING_CRON })]);
    const t = await salon({ trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    ids.push(t.id);
    await events.waitUntilReady();
    const job = await w.billingQueue.add("dunning", { kind: "dunning", at: "2027-01-02T00:00:00Z" });
    const r = await job.waitUntilFinished(events, 15_000);
    expect(r).toMatchObject({ scanned: 1, moved: 1 });
    expect(await status(t.id)).toBe("read_only");
  });
});
