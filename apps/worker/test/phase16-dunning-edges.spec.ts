// QA, Phase 16 (Dev A's billing.dunning): edge cases on top of billing-dunning.spec.ts, on a real Postgres and Redis,
// travelling in time as Dev A's tests do (runDunning(deps, at)). Runs that overlap (two workers, a slow run and the
// next one) send each email once; the whole past-due timeline run every few hours; a long gap between runs; trial
// reminders for a salon that starts late or gets more days; a second failure after a restore; admin suspensions and
// cancelled salons never escalate; the worker's own sends (the AI dialler) on read-only and suspended salons and at the
// AI-minutes boundary.
import { randomUUID } from "node:crypto";
import { createPrisma, type PrismaClient, withTenant } from "@salon/db";
import type { RelayMessage } from "@salon/shared";
import { Redis } from "ioredis";
import { type DunningDeps, runDunning } from "../src/billing/dunning";
import type { Mail } from "../src/billing/mail";
import { type DialDeps, dialDue, fakeTwilioCalls } from "../src/voice/dial";

const DAY = 86_400_000;
const HOUR = 3_600_000;
let admin: PrismaClient;
let app: PrismaClient;
let redis: Redis;
const mails: Mail[] = [];
const published: RelayMessage[] = [];
const mine: string[] = [];
let deps: DunningDeps;

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 4 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 6 });
  redis = new Redis(process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15");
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

async function salon(o: { status?: string; trialEndsAt?: Date | null } = {}) {
  const id = randomUUID();
  const email = `qa16a.${id.slice(0, 8)}@example.test`;
  await admin.$executeRaw`INSERT INTO tenants (id, name, slug, status, trial_ends_at) VALUES (${id}::uuid, ${`QA ${id.slice(0, 6)}`}, ${`qa16a-${id}`}, ${o.status ?? "trial"}::"TenantStatus", ${o.trialEndsAt ?? null})`;
  await admin.$executeRaw`INSERT INTO branches (tenant_id, name, is_default) VALUES (${id}::uuid, 'Main', true)`;
  const user = await admin.user.create({ data: { email, name: "Owner" } });
  await admin.membership.create({ data: { tenantId: id, userId: user.id, role: "owner" } });
  mine.push(id);
  return { id, email };
}
const status = async (id: string) => (await admin.tenant.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
const billing = (id: string) => admin.tenantBilling.findUnique({ where: { tenantId: id } });
const kinds = () => mails.map((m) => m.kind);
/** Two runs at once (two workers, or a run that overlaps the next), as at the same hour. */
const overlapping = (at: Date, n = 2) => Promise.all(Array.from({ length: n }, (_, i) => runDunning(deps, new Date(at.getTime() + i * 60_000))));
/** What the API does when a paid invoice comes in (BillingService.restore). */
async function paid(id: string, at: Date) {
  await admin.tenant.update({ where: { id }, data: { status: "active" } });
  await admin.tenantBilling.update({ where: { tenantId: id }, data: { pastDueSince: null, restrictedSince: null, restrictedReason: null, suspendedSince: null, restoredAt: at } });
}

describe("overlapping runs send each email once", () => {
  it("trial: three runs at once at 3 days, at 1 day and at the end: one email each, one status change, one live update", async () => {
    const end = new Date("2027-05-20T12:00:00Z");
    const s = await salon({ trialEndsAt: end });
    await Promise.all([0, 1, 2].map(() => runDunning(deps, new Date(end.getTime() - 3 * DAY + HOUR))));
    await Promise.all([0, 1, 2].map(() => runDunning(deps, new Date(end.getTime() - DAY + HOUR))));
    await Promise.all([0, 1, 2].map(() => runDunning(deps, new Date(end.getTime() + HOUR))));
    expect(kinds()).toEqual(["billing:trial_ending", "billing:trial_ending", "billing:trial_ended"]);
    expect(await status(s.id)).toBe("read_only");
    expect(published).toHaveLength(1);
    expect(await admin.billingNotice.count({ where: { tenantId: s.id } })).toBe(3);
  });

  it("past due, run every 6 hours by two workers at once for 4 weeks: each step's email once, in order, on time; then paid: one 'restored'", async () => {
    const since = new Date("2027-06-01T00:00:00Z");
    const s = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, pastDueSince: since } });
    const seen: { at: number; status: string; mails: number }[] = [];
    for (let h = 1; h <= 28 * 24; h += 6) {
      const at = new Date(since.getTime() + h * HOUR);
      await overlapping(at);
      seen.push({ at: (at.getTime() - since.getTime()) / DAY, status: await status(s.id), mails: mails.length });
    }
    expect(kinds()).toEqual(["billing:payment_failed", "billing:read_only_soon", "billing:read_only", "billing:suspend_soon", "billing:suspended"]);
    const firstAt = (st: string) => seen.find((x) => x.status === st)!.at;
    const mailAt = (kind: string) => seen.find((x) => x.mails > kinds().indexOf(kind))!.at;
    expect(firstAt("read_only")).toBeGreaterThanOrEqual(7);
    expect(firstAt("read_only")).toBeLessThan(7.3);
    // Review item 11: all counted from the first failed payment: the warning at day 11, suspended at day 14.
    expect(mailAt("billing:suspend_soon")).toBeGreaterThanOrEqual(11);
    expect(mailAt("billing:suspend_soon")).toBeLessThan(11.3);
    expect(firstAt("suspended")).toBeGreaterThanOrEqual(14);
    expect(firstAt("suspended")).toBeLessThan(14.3);
    expect(await admin.billingNotice.count({ where: { tenantId: s.id } })).toBe(5);
    // Two live updates: read-only and suspended.
    expect(published).toHaveLength(2);

    const back = new Date(since.getTime() + 29 * DAY);
    await paid(s.id, back);
    await overlapping(new Date(back.getTime() + HOUR), 3);
    await overlapping(new Date(back.getTime() + 2 * HOUR), 3);
    expect(kinds().filter((k) => k === "billing:restored")).toHaveLength(1);
    expect(await status(s.id)).toBe("active");
  });

  it("one worker every 6 hours: read-only at day 7, the warning at day 11, suspended at day 14 from the failed payment, not a run sooner", async () => {
    const since = new Date("2027-07-01T00:00:00Z");
    const s = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, pastDueSince: since } });
    const at = (d: number, h = 0) => new Date(since.getTime() + d * DAY + h * HOUR);
    await runDunning(deps, at(0, 1));
    await runDunning(deps, at(7, -1));
    expect(await status(s.id)).toBe("past_due");
    await runDunning(deps, at(7, 1));
    expect(await status(s.id)).toBe("read_only");
    await runDunning(deps, at(11, -1));
    expect(kinds()).not.toContain("billing:suspend_soon");
    await runDunning(deps, at(11, 1));
    expect(kinds().at(-1)).toBe("billing:suspend_soon");
    await runDunning(deps, at(14, -1));
    expect(await status(s.id)).toBe("read_only");
    await runDunning(deps, at(14, 1));
    expect(await status(s.id)).toBe("suspended");
    expect(kinds()).toEqual(["billing:payment_failed", "billing:read_only_soon", "billing:read_only", "billing:suspend_soon", "billing:suspended"]);
  });
});

describe("timing corners", () => {
  it("a long gap: the first run at day 30 makes it read-only with both emails (no 'soon'), the warning next run, suspended 3 days after day 30", async () => {
    // Review item 11: suspended at max(first failure + 14 days, read-only + 3 days): here day 33, not day 14 (already past).
    const since = new Date("2027-08-01T00:00:00Z");
    const s = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, pastDueSince: since } });
    const day30 = new Date(since.getTime() + 30 * DAY);
    await runDunning(deps, day30);
    expect(kinds()).toEqual(["billing:payment_failed", "billing:read_only"]);
    expect(await status(s.id)).toBe("read_only");
    expect(await billing(s.id)).toMatchObject({ restrictedReason: "payment_failed", restrictedSince: day30 });
    await runDunning(deps, new Date(day30.getTime() + HOUR));
    expect(kinds()).toEqual(["billing:payment_failed", "billing:read_only", "billing:suspend_soon"]);
    await runDunning(deps, new Date(day30.getTime() + 3 * DAY - HOUR));
    expect(await status(s.id)).toBe("read_only");
    await runDunning(deps, new Date(day30.getTime() + 3 * DAY));
    expect(await status(s.id)).toBe("suspended");
    expect(kinds()).toEqual(["billing:payment_failed", "billing:read_only", "billing:suspend_soon", "billing:suspended"]);
  });

  it("dunning racing a webhook: a payment landing while the run would make it read-only (either order) leaves it active", async () => {
    // Review items 1/2: the API's webhook takes the salon's billing lock; the run takes it too and writes only over the
    // status it read. Played here as BillingService.restore does it, under that lock.
    const restoreLocked = async (id: string, at: Date, hold: Promise<void>) =>
      withTenant(admin, id, async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${id}:billing-dunning`}, 0))`;
        await hold;
        await tx.tenant.update({ where: { id }, data: { status: "active" } });
        await tx.tenantBilling.update({ where: { tenantId: id }, data: { pastDueSince: null, restrictedSince: null, restrictedReason: null, suspendedSince: null, restoredAt: at } });
      });
    const since = new Date("2028-02-01T00:00:00Z");
    const day7 = new Date(since.getTime() + 7 * DAY + HOUR);
    // 1) The webhook holds the lock first; the run waits, then sees an active salon.
    const a = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: a.id, pastDueSince: since } });
    let release!: () => void;
    const held = restoreLocked(a.id, day7, new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 100));
    const run = runDunning(deps, day7);
    await new Promise((r) => setTimeout(r, 200));
    release();
    await held;
    await run;
    expect(await status(a.id)).toBe("active");
    expect(kinds()).not.toContain("billing:read_only");
    expect(await admin.billingNotice.count({ where: { tenantId: a.id, kind: "read_only" } })).toBe(0);
    // 2) The run first (read-only), the payment right after: active, restriction cleared.
    mails.length = 0;
    const b = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: b.id, pastDueSince: since } });
    await Promise.all([runDunning(deps, day7), (async () => {
      await new Promise((r) => setTimeout(r, 20));
      await restoreLocked(b.id, day7, Promise.resolve());
    })()]);
    expect(await status(b.id)).toBe("active");
    expect(await billing(b.id)).toMatchObject({ restrictedReason: null, pastDueSince: null });
    // The next run doesn't take it back.
    await runDunning(deps, new Date(day7.getTime() + HOUR));
    expect(await status(b.id)).toBe("active");
  });

  it("a trial first seen with 12 hours left gets only the 1-day reminder, then the end", async () => {
    const end = new Date("2027-09-10T12:00:00Z");
    await salon({ trialEndsAt: end });
    await runDunning(deps, new Date(end.getTime() - 12 * HOUR));
    await runDunning(deps, new Date(end.getTime() - 6 * HOUR));
    await runDunning(deps, new Date(end.getTime() + HOUR));
    expect(kinds()).toEqual(["billing:trial_ending", "billing:trial_ended"]);
    expect(mails[0]!.subject).toContain("1 day");
  });

  it("an extended trial (notices cleared, a new end) gets its reminders again for the new end, and isn't closed at the old end", async () => {
    const end = new Date("2027-10-10T12:00:00Z");
    const s = await salon({ trialEndsAt: end });
    await runDunning(deps, new Date(end.getTime() - 2 * DAY));
    expect(kinds()).toEqual(["billing:trial_ending"]);
    // BillingService.extendTrial: +7 days, the trial notices deleted.
    const newEnd = new Date(end.getTime() + 7 * DAY);
    await admin.tenant.update({ where: { id: s.id }, data: { trialEndsAt: newEnd } });
    await admin.billingNotice.deleteMany({ where: { tenantId: s.id, kind: { in: ["trial_ending", "trial_ended"] } } });
    await runDunning(deps, new Date(end.getTime() + HOUR));
    expect(await status(s.id)).toBe("trial");
    await runDunning(deps, new Date(newEnd.getTime() - 3 * DAY + HOUR));
    await runDunning(deps, new Date(newEnd.getTime() - 20 * HOUR));
    await runDunning(deps, new Date(newEnd.getTime() + HOUR));
    expect(kinds()).toEqual(["billing:trial_ending", "billing:trial_ending", "billing:trial_ending", "billing:trial_ended"]);
    expect(await status(s.id)).toBe("read_only");
  });

  it("a second failed payment after a restore starts a fresh cycle with its own emails; each restore thanks once", async () => {
    const first = new Date("2027-11-01T00:00:00Z");
    const s = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: s.id, pastDueSince: first } });
    await runDunning(deps, new Date(first.getTime() + HOUR));
    await paid(s.id, new Date(first.getTime() + 2 * DAY));
    await runDunning(deps, new Date(first.getTime() + 2 * DAY + HOUR));
    const second = new Date(first.getTime() + 31 * DAY);
    await admin.tenant.update({ where: { id: s.id }, data: { status: "past_due" } });
    await admin.tenantBilling.update({ where: { tenantId: s.id }, data: { pastDueSince: second } });
    await runDunning(deps, new Date(second.getTime() + HOUR));
    await runDunning(deps, new Date(second.getTime() + 5 * DAY + HOUR));
    await paid(s.id, new Date(second.getTime() + 6 * DAY));
    await runDunning(deps, new Date(second.getTime() + 6 * DAY + HOUR));
    await runDunning(deps, new Date(second.getTime() + 6 * DAY + 2 * HOUR));
    expect(kinds()).toEqual(["billing:payment_failed", "billing:restored", "billing:payment_failed", "billing:read_only_soon", "billing:restored"]);
  });

  it("a past-due salon with no start recorded: the clock starts at the first run and isn't moved by the next ones", async () => {
    const s = await salon({ status: "past_due" });
    const t0 = new Date("2027-12-01T10:00:00Z");
    await overlapping(t0);
    await runDunning(deps, new Date(t0.getTime() + 3 * HOUR));
    expect((await billing(s.id))?.pastDueSince).toEqual(t0);
    expect(kinds()).toEqual(["billing:payment_failed"]);
    await runDunning(deps, new Date(t0.getTime() + 7 * DAY));
    expect(await status(s.id)).toBe("read_only");
  });
});

describe("never escalated", () => {
  it("an admin-suspended salon (past due, or read-only for a payment) is never moved or mailed, however long", async () => {
    const since = new Date("2027-04-01T00:00:00Z");
    const a = await salon({ status: "past_due" });
    await admin.tenantBilling.create({ data: { tenantId: a.id, pastDueSince: since, adminSuspendedAt: since } });
    const b = await salon({ status: "read_only" });
    await admin.tenantBilling.create({ data: { tenantId: b.id, restrictedSince: since, restrictedReason: "payment_failed", adminSuspendedAt: since } });
    for (const d of [1, 6, 8, 12, 15, 40]) await overlapping(new Date(since.getTime() + d * DAY));
    expect([await status(a.id), await status(b.id)]).toEqual(["past_due", "read_only"]);
    expect(mails).toEqual([]);
    expect(published).toEqual([]);
  });

  it("read-only after a cancellation (or a trial) never becomes suspended and gets no dunning email", async () => {
    const since = new Date("2027-04-01T00:00:00Z");
    const c = await salon({ status: "read_only" });
    await admin.tenantBilling.create({ data: { tenantId: c.id, restrictedSince: since, restrictedReason: "cancelled" } });
    const t = await salon({ status: "read_only", trialEndsAt: since });
    await admin.tenantBilling.create({ data: { tenantId: t.id, restrictedSince: since, restrictedReason: "trial_ended" } });
    for (const d of [10, 14, 15, 100, 400]) await runDunning(deps, new Date(since.getTime() + d * DAY));
    expect([await status(c.id), await status(t.id)]).toEqual(["read_only", "read_only"]);
    expect(mails).toEqual([]);
  });

  it("an active salon is left alone; a deleted one is skipped", async () => {
    const a = await salon({ status: "active", trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    const d = await salon({ status: "trial", trialEndsAt: new Date("2027-01-01T00:00:00Z") });
    await admin.tenant.update({ where: { id: d.id }, data: { deletedAt: new Date("2027-01-02T00:00:00Z") } });
    await runDunning(deps, new Date("2027-03-01T00:00:00Z"));
    expect([await status(a.id), await status(d.id)]).toEqual(["active", "trial"]);
    expect(mails).toEqual([]);
  });
});

describe("the worker's own sends on restricted salons", () => {
  // As billing-dial.spec.ts: a salon with a live AI agent on a Twilio number, 12:00 in Kolkata (inside calling hours).
  const noon = new Date("2026-12-08T06:30:00Z");
  const dialDeps = (): DialDeps => ({
    prisma: app,
    fetch: fakeTwilioCalls(() => undefined),
    now: () => noon,
    env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "tok", TWILIO_MACHINE_DETECTION: "Enable", TWILIO_MACHINE_DETECTION_TIMEOUT: 3, VOICE_TENANT_CONCURRENCY: 2 },
  });
  const made: string[] = [];
  afterAll(async () => {
    for (const id of made) await admin.tenant.delete({ where: { id } }).catch(() => undefined);
  });
  async function dialSalon() {
    const tenantId = randomUUID();
    made.push(tenantId);
    const number = `+1514${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
    await admin.$executeRaw`INSERT INTO tenants (id, name, slug, country, currency, timezone, status) VALUES (${tenantId}::uuid, 'QA dial', ${`qa16a-dial-${tenantId}`}, 'IN', 'INR', 'Asia/Kolkata', 'active')`;
    await admin.$executeRaw`INSERT INTO branches (tenant_id, name, is_default, timezone) VALUES (${tenantId}::uuid, 'Main', true, 'Asia/Kolkata')`;
    const agent = await admin.agent.create({ data: { tenantId, name: "Dialler", status: "live" } });
    await admin.phoneNumber.create({ data: { tenantId, provider: "twilio", e164: number, agentId: agent.id } });
    const clientId = (await admin.client.create({ data: { tenantId, firstName: "QA", phoneE164: `+9198${String(Math.floor(Math.random() * 90_000_000) + 10_000_000)}` } })).id;
    const queue = async () => (await admin.outboundCall.create({ data: { tenantId, clientId, reason: "REMINDER", source: "manual", scheduledAt: new Date("2026-01-01T00:00:00Z") } })).id;
    const row = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id } });
    const setStatus = (st: string) => admin.$executeRaw`UPDATE tenants SET status = ${st}::"TenantStatus" WHERE id = ${tenantId}::uuid`;
    return { tenantId, number, queue, row, setStatus };
  }

  it("a read-only or suspended salon's queued AI calls wait (not dialled, not dropped); paying again lets them go", async () => {
    const d = await dialSalon();
    const id = await d.queue();
    for (const st of ["read_only", "suspended"]) {
      await d.setStatus(st);
      await dialDue(dialDeps());
      expect([st, (await d.row(id)).status]).toEqual([st, "pending"]);
    }
    await d.setStatus("past_due");
    await dialDue(dialDeps());
    expect((await d.row(id)).status).toBe("dialing");
  });

  it("AI minutes at the boundary: 499 used dials; one more second of AI call (a 500th started minute) skips with the reason", async () => {
    const d = await dialSalon();
    // The trial plan (Pro/AI): 500 minutes for one branch. 29,940 s = 499 minutes exactly.
    await admin.call.create({ data: { tenantId: d.tenantId, direction: "inbound", fromE164: "+919800000001", toE164: d.number, provider: "twilio", status: "completed", answeredBy: "ai", durationS: 29_940, startedAt: noon } });
    const a = await d.queue();
    await dialDue(dialDeps());
    expect((await d.row(a)).status).toBe("dialing");
    await admin.$executeRaw`UPDATE outbound_calls SET status = 'completed' WHERE id = ${a}::uuid`;
    await admin.$executeRaw`UPDATE calls SET status = 'completed', duration_s = 0 WHERE tenant_id = ${d.tenantId}::uuid AND direction = 'outbound'`;
    await admin.call.create({ data: { tenantId: d.tenantId, direction: "inbound", fromE164: "+919800000002", toE164: d.number, provider: "twilio", status: "completed", answeredBy: "ai", durationS: 1, startedAt: noon } });
    const b = await d.queue();
    await dialDue(dialDeps());
    expect(await d.row(b)).toMatchObject({ status: "skipped", statusReason: "The plan's AI call minutes for this month are used up" });
  });
});
