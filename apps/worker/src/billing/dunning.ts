// billing.dunning (PLAN.md §9; Phase 16, Dev A): the time-based steps of SaaS billing, hourly, for every salon. The
// provider's webhooks (the API's BillingService) say what happened (paid, failed, cancelled); this job moves a salon on
// as days pass and sends the notices, once each (billing_notices):
//   trial:     3 days and 1 day before its end an email; at its end (no live subscription) read-only + an email.
//   past_due:  an email when the payment failed; 2 days before the 7-day grace ends a reminder; at its end read-only.
//   read_only (payment failed): counted from the first failed payment: read-only at day 7, a warning at day 11,
//              suspended at day 14 + an email (review item 11).
//   restored:  a paid invoice brought the salon back (tenant_billing.restored_at): one "thank you" email.
// Read-only for a trial that ended or a subscription the owner cancelled stays read-only (not suspended).
// A salon the platform suspended (tenant_billing.admin_suspended_at) is never moved by this job.
// It also writes usage_counters (this month, every metric) for the super-admin panel, and (review item 17) queues a
// re-push to the provider when what a salon should pay for differs from what was last pushed.
// Each step runs under the per-salon lock the API's webhooks take, re-reads the state, and writes the status only if it
// is still what it read (review item 2). Each email is claimed per recipient (review item 22).
import { planUsage, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type BillingProviderName, DUNNING, expectedQuantities, type RelayMessage } from "@salon/shared";
import type { Redis } from "ioredis";
import { billingMails, type Mail, type SendMail } from "./mail";

const DAY = 86_400_000;

export interface DunningDeps {
  prisma: PrismaClient;
  redis: Redis;
  sendMail: SendMail;
  publish: (m: RelayMessage) => Promise<void>;
  appName: string;
  webUrl: string;
  /** Only these salons (tests on a shared database); default every salon. */
  tenantIds?: string[];
  /** Queues the API's re-push of a salon's subscription quantities (BILLING_SYNC_QUEUE); none: not checked. */
  resync?: (tenantId: string) => Promise<void>;
}

export interface DunningResult {
  scanned: number;
  moved: number;
  mailed: number;
}

type Step = { status?: "read_only" | "suspended" | "active"; billing?: Record<string, unknown>; notices: { kind: string; key: string; mail: (to: string) => Mail }[] };

/** One run, as at `now` (tests travel in time). */
export async function runDunning(d: DunningDeps, now = new Date(), log: (m: string) => void = console.error): Promise<DunningResult> {
  const result: DunningResult = { scanned: 0, moved: 0, mailed: 0 };
  for await (const tenantId of tenants(d)) {
    result.scanned++;
    try {
      const r = await dunTenant(d, tenantId, now, log);
      result.moved += r.moved ? 1 : 0;
      result.mailed += r.mailed;
    } catch (err) {
      log(`[worker] billing.dunning ${tenantId}: ${String(err)}`);
    }
  }
  return result;
}

async function* tenants(d: DunningDeps): AsyncGenerator<string> {
  if (d.tenantIds) {
    yield* d.tenantIds;
    return;
  }
  // The cross-salon list (SQL app_rpt_tenants: SECURITY DEFINER, ids only, as the stats rebuild reads it). Review item
  // 23: app_billing_scan is no longer app_user's, and app_user is this worker's login; cancelled salons are skipped below.
  const rows = await d.prisma.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM app_rpt_tenants()`;
  for (const r of rows) yield r.tenant_id;
}

const period = (now: Date) => `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

/**
 * What the salon's state calls for now (pure: tested without a database). live: whether a subscription is live, or its
 * status ("active" | "trialing" | "past_due"); true counts as live without saying which.
 */
export function nextStep(
  t: { status: string; trialEndsAt: Date | null; name: string },
  b: { pastDueSince: Date | null; restrictedSince: Date | null; restrictedReason: string | null; restoredAt: Date | null; adminSuspendedAt: Date | null } | null,
  live: boolean | string,
  now: Date,
  m: { app: string; link: string },
): Step {
  const step: Step = { notices: [] };
  if (b?.adminSuspendedAt) return step;
  const hasLiveSub = live !== false;
  const mail = (fn: (to: string) => Mail) => fn;
  // Review item 2: read-only after a trial, but a subscription is live and paid (its webhook lost a race): repaired.
  if (t.status === "read_only" && b?.restrictedReason === "trial_ended" && (live === "active" || live === "trialing")) {
    step.status = "active";
    step.billing = { restrictedSince: null, restrictedReason: null };
    return step;
  }
  if (t.status === "trial" && !hasLiveSub && t.trialEndsAt) {
    const end = t.trialEndsAt;
    const left = end.getTime() - now.getTime();
    if (left <= 0) {
      step.status = "read_only";
      step.billing = { restrictedSince: now, restrictedReason: "trial_ended" };
      step.notices.push({ kind: "trial_ended", key: end.toISOString(), mail: mail((to) => billingMails.trialEnded(m.app, to, t.name, m.link)) });
    } else {
      // The nearest reminder due (3 days, then 1 day before): a salon that signs up with 2 days left gets one.
      const due = [...DUNNING.trialNoticeDays].sort((a, c) => a - c).find((n) => left <= n * DAY);
      if (due !== undefined)
        step.notices.push({ kind: "trial_ending", key: `${end.toISOString()}:${due}`, mail: mail((to) => billingMails.trialEnding(m.app, to, t.name, m.link, Math.ceil(left / DAY), end)) });
    }
  }
  if (t.status === "past_due") {
    const since = b?.pastDueSince ?? now;
    if (!b?.pastDueSince) step.billing = { pastDueSince: now };
    const readOnlyAt = new Date(since.getTime() + DUNNING.graceDays * DAY);
    step.notices.push({ kind: "payment_failed", key: since.toISOString(), mail: mail((to) => billingMails.paymentFailed(m.app, to, t.name, m.link, readOnlyAt)) });
    if (now >= readOnlyAt) {
      step.status = "read_only";
      step.billing = { restrictedSince: now, restrictedReason: "payment_failed" };
      // Day 14 from the first failed payment (review item 11), and never sooner than the warning period after this
      // email (a run after a long gap: the owner is never suspended without notice).
      const suspendAt = new Date(Math.max(since.getTime() + DUNNING.suspendAfterDays * DAY, now.getTime() + DUNNING.suspendSoonDays * DAY));
      step.notices.push({ kind: "read_only", key: since.toISOString(), mail: mail((to) => billingMails.readOnly(m.app, to, t.name, m.link, suspendAt)) });
    } else if (now.getTime() >= readOnlyAt.getTime() - DUNNING.readOnlySoonDays * DAY) {
      step.notices.push({ kind: "read_only_soon", key: since.toISOString(), mail: mail((to) => billingMails.readOnlySoon(m.app, to, t.name, m.link, readOnlyAt)) });
    }
  }
  if (t.status === "read_only" && b?.restrictedReason === "payment_failed" && b.restrictedSince) {
    const rs = b.restrictedSince;
    // Day 14 from the first failed payment (review item 11; was day 14 of read-only, i.e. day 21); a salon with no
    // first-failure date (made read-only by hand) counts from when it became read-only. Never sooner than the warning
    // period after it became read-only (the read-only email's date; a run after a long gap).
    const suspendAt = new Date(Math.max((b.pastDueSince ?? rs).getTime() + DUNNING.suspendAfterDays * DAY, rs.getTime() + DUNNING.suspendSoonDays * DAY));
    if (now >= suspendAt) {
      step.status = "suspended";
      step.billing = { suspendedSince: now };
      step.notices.push({ kind: "suspended", key: rs.toISOString(), mail: mail((to) => billingMails.suspended(m.app, to, t.name, m.link)) });
    } else if (now.getTime() >= suspendAt.getTime() - DUNNING.suspendSoonDays * DAY) {
      step.notices.push({ kind: "suspend_soon", key: rs.toISOString(), mail: mail((to) => billingMails.suspendSoon(m.app, to, t.name, m.link, suspendAt)) });
    }
  }
  if (t.status === "active" && b?.restoredAt) step.notices.push({ kind: "restored", key: b.restoredAt.toISOString(), mail: mail((to) => billingMails.restored(m.app, to, t.name, m.link)) });
  return step;
}

async function dunTenant(d: DunningDeps, tenantId: string, now: Date, log: (m: string) => void): Promise<{ moved: boolean; mailed: number }> {
  const link = `${d.webUrl.replace(/\/$/, "")}/settings/billing`;
  const out = await withTenant(d.prisma, tenantId, async (tx) => {
    // One billing change per salon at a time: this run, another worker, and the API's webhooks and admin changes.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:billing-dunning`}, 0))`;
    const t = await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true, trialEndsAt: true, name: true } });
    if (!t || t.status === "cancelled") return null;
    const [b, sub] = await Promise.all([
      tx.tenantBilling.findUnique({ where: { tenantId } }),
      tx.subscription.findFirst({ where: { tenantId, status: { not: "cancelled" }, duplicateAt: null }, orderBy: { createdAt: "desc" } }),
    ]);
    const step = nextStep(t, b, await liveStatus(tx, tenantId, sub), now, { app: d.appName, link });
    let moved = false;
    if (step.status) {
      // Written only if the status is still the one read (review item 2).
      const n = await tx.tenant.updateMany({ where: { id: tenantId, status: t.status as never }, data: { status: step.status } });
      moved = n.count === 1;
      if (!moved) return { moved, claimed: [], resync: false };
    }
    if (step.billing) await tx.tenantBilling.upsert({ where: { tenantId }, create: { tenantId, ...step.billing }, update: step.billing });
    // Each email once per recipient (review item 22): claimed here, sent after the commit (released if it fails).
    const to = step.notices.length ? await ownerEmails(tx, tenantId) : [];
    const claimed: { id: string; to: string; mail: (to: string) => Mail }[] = [];
    for (const n of step.notices) {
      // An older salon-wide claim ('') means it was sent to everyone already.
      const old = await tx.billingNotice.count({ where: { tenantId, kind: n.kind, key: n.key, recipient: "" } });
      if (old) continue;
      for (const r of to) {
        const row = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO billing_notices (tenant_id, kind, key, recipient) VALUES (${tenantId}::uuid, ${n.kind}, ${n.key}, ${r})
          ON CONFLICT (tenant_id, kind, key, recipient) DO NOTHING RETURNING id`;
        if (row[0]) claimed.push({ id: row[0].id, to: r, mail: n.mail });
      }
    }
    await usageCounters(tx, tenantId, now);
    return { moved, claimed, resync: await outOfSync(tx, tenantId, sub) };
  });
  if (!out) return { moved: false, mailed: 0 };
  if (out.moved) {
    // Signed-in users see the new state at once: the API's membership cache dropped, the dashboards told.
    const keys = await d.redis.keys(`mc:${tenantId}:*`);
    if (keys.length) await d.redis.del(...keys);
    await d.publish({ tenantId, event: "tenant.updated", payload: { area: "billing" } }).catch(() => undefined);
  }
  if (out.resync && d.resync) {
    log(`[worker] billing.dunning ${tenantId}: the subscription's quantities differ from what was last pushed to the provider: re-sync queued`);
    await d.resync(tenantId).catch((err: unknown) => log(`[worker] billing.dunning ${tenantId}: re-sync not queued: ${String(err)}`));
  }
  let mailed = 0;
  let failed: unknown = null;
  for (const c of out.claimed) {
    try {
      await d.sendMail(c.mail(c.to));
      await withTenant(d.prisma, tenantId, (tx) => tx.billingNotice.update({ where: { id: c.id }, data: { sentTo: [c.to] } }));
      mailed++;
    } catch (err) {
      // Only this recipient's claim is released (tried again next run); the others aren't sent twice.
      await withTenant(d.prisma, tenantId, (tx) => tx.billingNotice.deleteMany({ where: { id: c.id } })).catch(() => undefined);
      failed ??= err;
    }
  }
  if (failed) throw failed;
  return { moved: out.moved, mailed };
}

/**
 * The live subscription's status for nextStep: false if none. An "incomplete" one with a paid invoice since it was made
 * counts as active (review item A: its own events may have been lost to a race).
 */
async function liveStatus(tx: Tx, tenantId: string, sub: { status: string; createdAt: Date } | null): Promise<false | string> {
  if (!sub) return false;
  if (sub.status !== "incomplete") return sub.status;
  const paid = await tx.platformInvoice.count({ where: { tenantId, status: "paid", paidAt: { gte: sub.createdAt } } });
  return paid ? "active" : false;
}

/**
 * Review item 17: what the subscription should carry now (shared expectedQuantities, as the API pushes it) against what
 * was last pushed (subscriptions.synced). Stripe only: Razorpay carries no add-on items and its quantity isn't pushed.
 */
async function outOfSync(tx: Tx, tenantId: string, sub: { status: string; provider: string; planId: string | null; synced: unknown } | null): Promise<boolean> {
  if (!sub || sub.provider !== "stripe" || !sub.planId || (sub.status !== "active" && sub.status !== "trialing")) return false;
  const plan = await tx.plan.findUnique({ where: { id: sub.planId }, select: { limits: true, features: true } });
  if (!plan) return false;
  const usage = await planUsage(tx, tenantId);
  const packs = await tx.billingAddon.findMany({ where: { tenantId }, select: { metric: true, packs: true } });
  const want = expectedQuantities(plan, (m) => usage.find((u) => u.metric === m)?.used ?? 0, packs, sub.provider as BillingProviderName);
  const expected: Record<string, number> = { quantity: want.quantity, ...want.extras, ...want.packs };
  const had = sub.synced && typeof sub.synced === "object" ? (sub.synced as Record<string, unknown>) : {};
  return Object.entries(expected).some(([k, v]) => (typeof had[k] === "number" ? had[k] : 0) !== v);
}

async function ownerEmails(tx: Tx, tenantId: string): Promise<string[]> {
  const rows = await tx.membership.findMany({ where: { tenantId, status: "active", role: "owner" }, select: { user: { select: { email: true } } } });
  return [...new Set(rows.map((r) => r.user.email))];
}

/**
 * usage_counters for this month: what app_plan_usage counts now (the super-admin's usage view reads them), plus
 * "aiSeconds" (review item 13): the same calls' talk time unrounded, beside "aiMinutes" (each call's started minutes,
 * which is what is billed against the plan).
 */
async function usageCounters(tx: Tx, tenantId: string, now: Date) {
  const p = period(now);
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [secs] = await tx.$queryRaw<{ s: bigint }[]>`
    SELECT coalesce(sum(c.duration_s), 0)::bigint AS s FROM calls c
     WHERE c.tenant_id = ${tenantId}::uuid AND c.created_at >= ${month} AND c.duration_s > 0
       AND (c.direction = 'outbound' OR c.answered_by = 'ai') AND c.provider::text <> 'browser' AND c.answered_by IS DISTINCT FROM 'machine'`;
  const values = [...(await planUsage(tx, tenantId, now)).map((u) => ({ metric: u.metric, value: BigInt(u.used) })), { metric: "aiSeconds", value: secs?.s ?? 0n }];
  for (const u of values) {
    await tx.usageCounter.upsert({
      where: { tenantId_period_metric: { tenantId, period: p, metric: u.metric } },
      create: { tenantId, period: p, metric: u.metric, value: u.value },
      update: { value: u.value },
    });
  }
}
