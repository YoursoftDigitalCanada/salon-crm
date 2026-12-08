// Phase 16 (Dev B): the platform's numbers (PLAN.md §2A "MRR/churn/signup metrics"). One calendar month in UTC,
// [start, end). Money is per currency, never added across currencies. The definitions (also in PLAN.md's review log):
// - salons by status: salons not deleted, by tenants.status, now.
// - signups: salons created in the month (deleted ones included: the signup happened).
// - MRR (now): billing's own number per salon (BillingService.recurringMonthly, Dev A): the salon's newest live
//   subscription at the price it is really billed (a grandfathered price stays its own), yearly ÷ 12, times its
//   quantity, plus every add-on (extras over the allowance and packs: all recur with the subscription in billing's
//   model); per the plan's currency. One subscription per salon (the newest that isn't cancelled), counted only when
//   it is active or past_due: trialing and incomplete ones count 0.
// - churn: salons that were paying at the start of the month (a subscription made before the start, not cancelled
//   before it, not incomplete and not still in its trial) of which that subscription was cancelled during the month
//   (cancelled_at in the month), ÷ the salons paying at the start. null when none were paying. (A subscription's past
//   status isn't kept: one cancelled while still trialing counts as paying — to be confirmed with billing.)
// - trials converting: salons whose trial ended in the month (trial_ends_at in the month), and of them those that
//   paid us by the end of the following month (a paid platform invoice over 0, paid — or issued, when the payment
//   time isn't kept — before then): a salon paying a year later didn't convert from that trial. rate = converted ÷
//   ended, null when none ended.
// - new paying salons: salons whose first paid platform invoice over 0 is in the month.
import { Injectable } from "@nestjs/common";
import type { Prisma } from "@salon/db";
import { BillingService } from "../billing/billing.service";
import { PlatformDb } from "./platform-db";
import { monthRange } from "./usage.service";

const round2 = (n: number) => Math.round(n * 100) / 100;
const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10_000) / 10_000 : null);

export interface SubscriptionForMrr {
  interval: string;
  quantity: number;
  priceMonthly: Prisma.Decimal | number | string;
  priceYearly: Prisma.Decimal | number | string;
}

/** A subscription's monthly amount: yearly ÷ 12, monthly as it is, times the quantity. */
export function monthlyAmount(s: SubscriptionForMrr): number {
  const base = s.interval === "year" ? Number(s.priceYearly) / 12 : Number(s.priceMonthly);
  return base * Math.max(1, s.quantity);
}

@Injectable()
export class MetricsService {
  constructor(
    private readonly platform: PlatformDb,
    private readonly billing: BillingService,
  ) {}

  async month(month: string | undefined, now = new Date()) {
    const r = monthRange(month, now);
    const db = this.platform.db;

    const byStatus = await db.tenant.groupBy({ by: ["status"], where: { deletedAt: null }, _count: { _all: true } });
    const signups = await db.tenant.count({ where: { createdAt: { gte: r.start, lt: r.end } } });

    // Salons whose newest live subscription is a paying one; billing gives each one's monthly amount. A subscription
    // with no plan of its own (billing's recurringMonthly answers null for it) falls back to the salon's plan at the
    // plan's price, as before (to be confirmed with billing: ASK A in the decisions file).
    const payingSalons = await db.$queryRaw<Array<{ tenant_id: string; interval: string; quantity: number; price_monthly: Prisma.Decimal | null; price_yearly: Prisma.Decimal | null; currency: string | null }>>`
      SELECT n.tenant_id, n.interval, n.quantity, p.price_monthly, p.price_yearly, p.currency FROM (
        SELECT DISTINCT ON (s.tenant_id) s.tenant_id, s.status, s.interval, s.quantity, coalesce(s.plan_id, t.plan_id) AS plan_id
          FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id AND t.deleted_at IS NULL
         WHERE s.status <> 'cancelled'
         ORDER BY s.tenant_id, s.created_at DESC, s.id DESC
      ) n LEFT JOIN plans p ON p.id = n.plan_id
       WHERE n.status IN ('active', 'past_due')`;
    const mrr = new Map<string, { amount: number; subscriptions: number }>();
    const count = (currency: string, amount: number) => {
      const cur = mrr.get(currency) ?? { amount: 0, subscriptions: 0 };
      cur.amount += amount;
      cur.subscriptions += 1;
      mrr.set(currency, cur);
    };
    for (let i = 0; i < payingSalons.length; i += 10) {
      const batch = payingSalons.slice(i, i + 10);
      const amounts = await Promise.all(batch.map((p) => this.billing.recurringMonthly(p.tenant_id)));
      amounts.forEach((a, j) => {
        const p = batch[j]!;
        if (a) count(a.currency, Number(a.total));
        else if (p.currency && p.price_monthly !== null && p.price_yearly !== null) {
          count(p.currency, monthlyAmount({ interval: p.interval, quantity: p.quantity, priceMonthly: p.price_monthly, priceYearly: p.price_yearly }));
        }
      });
    }

    const [churn] = await db.$queryRaw<Array<{ paying: number; cancelled: number }>>`
      WITH paying AS (
        SELECT s.tenant_id, bool_or(s.cancelled_at >= ${r.start} AND s.cancelled_at < ${r.end}) AS cancelled
          FROM subscriptions s
         WHERE s.created_at < ${r.start} AND (s.cancelled_at IS NULL OR s.cancelled_at >= ${r.start}) AND s.status NOT IN ('incomplete', 'trialing')
         GROUP BY s.tenant_id
      )
      SELECT count(*)::int AS paying, count(*) FILTER (WHERE cancelled)::int AS cancelled FROM paying`;

    const convertBy = new Date(r.end);
    convertBy.setUTCMonth(convertBy.getUTCMonth() + 1);
    const [trials] = await db.$queryRaw<Array<{ ended: number; converted: number }>>`
      SELECT count(*)::int AS ended,
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM platform_invoices i
                WHERE i.tenant_id = t.id AND i.status = 'paid' AND i.amount > 0 AND coalesce(i.paid_at, i.issued_at) < ${convertBy}))::int AS converted
        FROM tenants t
       WHERE t.trial_ends_at >= ${r.start} AND t.trial_ends_at < ${r.end}`;

    const [paying] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM (
        SELECT i.tenant_id, min(coalesce(i.paid_at, i.issued_at)) AS first_paid
          FROM platform_invoices i WHERE i.status = 'paid' AND i.amount > 0 GROUP BY i.tenant_id
      ) f WHERE f.first_paid >= ${r.start} AND f.first_paid < ${r.end}`;

    const paid = churn?.paying ?? 0;
    const lost = churn?.cancelled ?? 0;
    const ended = trials?.ended ?? 0;
    const converted = trials?.converted ?? 0;
    return {
      month: r.month,
      soFar: r.soFar,
      from: r.start.toISOString(),
      to: r.end.toISOString(),
      salonsByStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])) as Record<string, number>,
      signups,
      mrr: [...mrr].map(([currency, v]) => ({ currency, amount: round2(v.amount), subscriptions: v.subscriptions })).sort((a, b) => a.currency.localeCompare(b.currency)),
      churn: { payingAtStart: paid, cancelled: lost, rate: ratio(lost, paid) },
      trials: { ended, converted, rate: ratio(converted, ended) },
      newPaying: paying?.n ?? 0,
    };
  }
}
