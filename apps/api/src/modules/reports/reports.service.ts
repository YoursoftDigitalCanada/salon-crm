// Reports (PLAN.md §2K "Analytics": revenue by day / service / staff / branch / payment method, top services and
// products, client LTV and visit frequency, retention and rebooking, no-shows, staff utilisation and targets, lead
// funnel, campaign ROI, CSAT from reviews; §6 "GET /reports/…"). Everything is read inside withTenant as app_user, so
// row-level security keeps each salon to its own rows; the views (rpt_sales, rpt_sale_lines, rpt_refunds, rpt_revenue,
// migrations 20261210000100 / 000200) are security_invoker views over the same tables. Money is added up in whole cents
// and answered as decimal strings, as everywhere else in the API.
//
// Revenue is rpt_revenue's (revenue.ts): a counted sale's lines and tip on the local day it was paid in full, less what
// was given back on them on the day it was given back; wallet top-ups and gift cards sold are not revenue (shown apart
// as "credit"); a void sale never counts. "Money taken" is the Z-report's: payments made in the range less refunds on
// them, by way of paying (cash movement, credit included).
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type TenantDb, type Tx } from "@salon/db";
import { type DayHours, fromCents, parseDate, toCents, weekdayOf, workingIntervals } from "@salon/domain";
import type { ReportQuery, StaffTargetsInput } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { REPORTS_DB } from "../../infra/infra.module";
import { REPORT_STATEMENT_TIMEOUT, reportTx } from "./report-db";
import { addDays, datesOf, type DayRange, type ReportRange, resolveRange } from "./range";

type Dec = Prisma.Decimal | string | number | null | undefined;
const cents = (d: Dec) => (d == null ? 0 : toCents(new Prisma.Decimal(d).toFixed(2)));
const money = (c: number) => fromCents(c);
const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
/** A share 0..1, 4 decimals; null when there is nothing to divide by. */
const rate = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null);
/** Rounded half away from zero, as the rest of the money. */
const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
const notFound = (what: string, field: string) => new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, fields: { [field]: [`${what} not found`] } });
/** Campaign attribution: a sale or a booking within this many days after the message (last message wins). */
export const CAMPAIGN_WINDOW_DAYS = 30;
/** The clients report's lifetime figures are flagged stale when their last good build is older than this. */
export const LIFETIME_STALE_HOURS = 36;
/** Each report's statement budget (defined with the reports transaction in report-db.ts). */
export { REPORT_STATEMENT_TIMEOUT };
const LINE_TYPES = ["service", "product", "package", "membership"] as const;
const CREDIT_TYPES = ["gift_card", "wallet"] as const;
const METHODS = ["cash", "card", "upi", "bank", "online", "gift_card", "wallet", "loyalty"] as const;
const SALE_KINDS = new Set(["line", "tip"]);
const BACK_KINDS = new Set(["line_refund", "tip_refund"]);

/** What every report knows before it starts: the salon's zone and currency, the range, the filters checked. */
export interface Ctx {
  tenantId: string;
  timezone: string;
  currency: string;
  range: ReportRange;
  branchId: string | null;
  staffId: string | null;
}

/** The header every report answers with. */
const head = (c: Ctx) => ({
  from: c.range.from,
  to: c.range.to,
  days: c.range.days,
  timezone: c.timezone,
  currency: c.currency,
  branchId: c.branchId,
  staffId: c.staffId,
});

/** `AND <col> = <id>` when a filter is set. */
const andEq = (col: string, id: string | null) => (id ? Prisma.sql`AND ${Prisma.raw(col)} = ${id}::uuid` : Prisma.empty);
/** A timestamp column's local date in the salon's zone, as "YYYY-MM-DD". */
const dayOf = (col: string, tz: string) => Prisma.sql`to_char((${Prisma.raw(col)} AT TIME ZONE ${tz})::date, 'YYYY-MM-DD')`;

/** Days in the month of a local date. */
const monthDays = (date: string) => {
  const [y, m] = parseDate(date);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

/**
 * A monthly target spread over each day of the range, in cents, by running total: day k of an n-day month gets
 * round(M·k/n) − round(M·(k−1)/n), so a whole month's days add up to the monthly target exactly (no rounding drift).
 */
export function targetByDay(monthlyCents: number, dates: string[]): number[] {
  return dates.map((d) => {
    const n = monthDays(d);
    const k = Number(d.slice(8, 10));
    return Math.round((monthlyCents * k) / n) - Math.round((monthlyCents * (k - 1)) / n);
  });
}

type RevRow = { d: string; branch_id: string; staff_id: string | null; item_type: string; kind: string; amount: Dec; tax: Dec; ex_tax: Dec };
type Money = Awaited<ReturnType<ReportsService["money"]>>;
type Taken = Awaited<ReturnType<ReportsService["taken"]>>;
const sumOf = <R>(rows: R[], f: (r: R) => number) => rows.reduce((x, r) => x + f(r), 0);

@Injectable()
export class ReportsService {
  constructor(
    @Inject(REPORTS_DB) private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /** A report's transaction: the salon's RLS context on the reports client (30 s budget, not the main pool's 5 s). */
  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return reportTx(this.db, a, fn);
  }

  /** The salon's zone, the range and the filters (an unknown branch or stylist is a 404 on its field). */
  private async ctx(tx: Tx, a: TenantAuth, q: Pick<ReportQuery, "from" | "to" | "branchId" | "staffId">, now = Date.now()): Promise<Ctx> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true, currency: true } });
    const range = resolveRange(q, t.timezone, now);
    if (q.branchId && !(await tx.branch.findFirst({ where: { tenantId: a.tenantId, id: q.branchId }, select: { id: true } }))) throw notFound("Branch", "branchId");
    if (q.staffId && !(await tx.staff.findFirst({ where: { tenantId: a.tenantId, id: q.staffId }, select: { id: true } }))) throw notFound("Staff member", "staffId");
    return { tenantId: a.tenantId, timezone: t.timezone, currency: t.currency, range, branchId: q.branchId ?? null, staffId: q.staffId ?? null };
  }

  /* ------------------------------------------------------------------ revenue */

  /** A range's revenue rows (rpt_revenue by day, branch, stylist, kind), its sales, its credit, its receipts. */
  private async money(tx: Tx, c: Ctx, r: DayRange) {
    const tz = c.timezone;
    const t = c.tenantId;
    const rows = await tx.$queryRaw<RevRow[]>`
      SELECT ${dayOf("at", tz)} AS d, branch_id, staff_id, item_type, kind, sum(amount) AS amount, sum(tax) AS tax, sum(ex_tax) AS ex_tax
        FROM rpt_revenue
       WHERE tenant_id = ${t}::uuid AND at >= ${r.start} AND at < ${r.end} ${andEq("branch_id", c.branchId)} ${andEq("staff_id", c.staffId)}
       GROUP BY 1, 2, 3, 4, 5`;
    // A sale counts once, on the day it was paid, when it has revenue on it (a line that isn't credit, or a tip).
    const sales = await tx.$queryRaw<{ d: string; branch_id: string; n: bigint }[]>`
      SELECT ${dayOf("at", tz)} AS d, branch_id, count(DISTINCT sale_id) AS n
        FROM rpt_revenue
       WHERE tenant_id = ${t}::uuid AND kind IN ('line', 'tip') AND at >= ${r.start} AND at < ${r.end} ${andEq("branch_id", c.branchId)} ${andEq("staff_id", c.staffId)}
       GROUP BY 1, 2`;
    // Credit (wallet top-ups, gift cards sold) and money given back on it: not revenue, shown apart.
    const credit = await tx.$queryRaw<{ d: string; item_type: string; sold: Dec; back: Dec }[]>`
      SELECT d, item_type, sum(sold) AS sold, sum(back) AS back FROM (
        SELECT ${dayOf("closed_at", tz)} AS d, item_type::text AS item_type, total AS sold, 0 AS back
          FROM rpt_sale_lines
         WHERE tenant_id = ${t}::uuid AND item_type::text IN ('wallet', 'gift_card') AND closed_at >= ${r.start} AND closed_at < ${r.end} ${andEq("branch_id", c.branchId)} ${andEq("staff_id", c.staffId)}
        UNION ALL
        SELECT ${dayOf("created_at", tz)}, item_type::text, 0, amount
          FROM rpt_refunds
         WHERE tenant_id = ${t}::uuid AND item_type::text IN ('wallet', 'gift_card') AND created_at >= ${r.start} AND created_at < ${r.end} ${andEq("branch_id", c.branchId)} ${andEq("staff_id", c.staffId)}
      ) x GROUP BY 1, 2`;
    // What the receipts of the counted sales add up to (credit, tax and tips included): the whole salon or a branch.
    const receipts = c.staffId
      ? null
      : (
          await tx.$queryRaw<{ subtotal: Dec; discounts: Dec; total: Dec }[]>`
            SELECT sum(subtotal) AS subtotal, sum(discount_total) AS discounts, sum(total) AS total
              FROM rpt_sales
             WHERE tenant_id = ${t}::uuid AND closed_at >= ${r.start} AND closed_at < ${r.end} ${andEq("branch_id", c.branchId)}`
        )[0];
    return { rows, sales, credit, receipts };
  }

  /** Money taken (the Z-report's view): payments made in the range less refunds given on them, by day and way of paying. */
  private async taken(tx: Tx, c: Ctx, r: DayRange) {
    if (c.staffId) return null;
    const tz = c.timezone;
    const paid = await tx.$queryRaw<{ d: string; method: string; n: bigint; amount: Dec }[]>`
      SELECT ${dayOf("p.created_at", tz)} AS d, p.method::text AS method, count(*) AS n, sum(p.amount) AS amount
        FROM payments p JOIN sales s ON s.tenant_id = p.tenant_id AND s.id = p.sale_id
       WHERE p.tenant_id = ${c.tenantId}::uuid AND p.deleted_at IS NULL AND p.created_at >= ${r.start} AND p.created_at < ${r.end} ${andEq("s.branch_id", c.branchId)}
       GROUP BY 1, 2`;
    const back = await tx.$queryRaw<{ d: string; method: string; amount: Dec }[]>`
      SELECT ${dayOf("r.created_at", tz)} AS d, p.method::text AS method, sum(r.amount) AS amount
        FROM refunds r JOIN payments p ON p.tenant_id = r.tenant_id AND p.id = r.payment_id JOIN sales s ON s.tenant_id = p.tenant_id AND s.id = p.sale_id
       WHERE r.tenant_id = ${c.tenantId}::uuid AND r.deleted_at IS NULL AND r.created_at >= ${r.start} AND r.created_at < ${r.end} ${andEq("s.branch_id", c.branchId)}
       GROUP BY 1, 2`;
    return { paid, back };
  }

  /** Totals of a range from what money() and taken() read. */
  private totalsOf(c: Ctx, m: Money, tk: Taken) {
    const R = m.rows;
    const revenue = sumOf(R, (x) => cents(x.amount));
    const beforeTax = sumOf(R, (x) => cents(x.ex_tax));
    const sales = sumOf(m.sales, (x) => n(x.n));
    const creditSold = sumOf(m.credit, (x) => cents(x.sold));
    const creditBack = sumOf(m.credit, (x) => cents(x.back));
    const payments = tk ? sumOf(tk.paid, (x) => cents(x.amount)) : 0;
    const paidBack = tk ? sumOf(tk.back, (x) => cents(x.amount)) : 0;
    return {
      sales,
      /** Revenue: lines and tips sold less money given back on them, tax included (credit left out). */
      revenue: money(revenue),
      gross: money(sumOf(R.filter((x) => SALE_KINDS.has(x.kind)), (x) => cents(x.amount))),
      refunds: money(-sumOf(R.filter((x) => BACK_KINDS.has(x.kind)), (x) => cents(x.amount))),
      tax: money(sumOf(R, (x) => cents(x.tax))),
      tips: money(sumOf(R.filter((x) => x.kind === "tip"), (x) => cents(x.amount))),
      tipRefunds: money(-sumOf(R.filter((x) => x.kind === "tip_refund"), (x) => cents(x.amount))),
      /** Revenue before tax, tips left out (what stylists' targets are measured against). */
      revenueBeforeTax: money(beforeTax),
      avgSale: sales ? money(round(revenue / sales)) : null,
      credit: { sold: money(creditSold), refunded: money(creditBack), net: money(creditSold - creditBack) },
      /** Money taken (the Z-report's payments less refunds; credit included); null with a stylist filter. */
      taken: tk ? { payments: money(payments), refunded: money(paidBack), net: money(payments - paidBack) } : null,
      /** The counted sales' receipts (credit, tax and tips included); null with a stylist filter. */
      receipts: m.receipts ? { subtotal: money(cents(m.receipts.subtotal)), discounts: money(cents(m.receipts.discounts)), total: money(cents(m.receipts.total)) } : null,
      cents: { revenue, beforeTax },
    };
  }

  /** Each staff member's monthly target (cents) for the stylists a report covers. */
  private async targets(tx: Tx, c: Ctx) {
    const rows = await tx.staff.findMany({
      where: { tenantId: c.tenantId, deletedAt: null, isActive: true, monthlyTarget: { not: null }, ...(c.staffId ? { id: c.staffId } : {}), ...(c.branchId ? { OR: [{ branchId: null }, { branchId: c.branchId }] } : {}) },
      select: { id: true, monthlyTarget: true },
    });
    return new Map(rows.map((s) => [s.id, cents(s.monthlyTarget)]));
  }

  /** GET /reports/revenue */
  revenue(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const m = await this.money(tx, c, c.range);
      const tk = await this.taken(tx, c, c.range);
      const totals = this.totalsOf(c, m, tk);
      const before = this.totalsOf(c, await this.money(tx, c, c.range.previous), await this.taken(tx, c, c.range.previous));
      const dates = datesOf(c.range.from, c.range.to);

      // Target: the stylists' monthly targets spread over the days, against the before-tax revenue of those stylists.
      const targets = await this.targets(tx, c);
      const targetDays = dates.map(() => 0);
      for (const monthly of targets.values()) targetByDay(monthly, dates).forEach((v, i) => (targetDays[i]! += v));
      const targetTotal = sumOf(targetDays, (v) => v);
      const targeted = (x: RevRow) => !!x.staff_id && targets.has(x.staff_id);
      const achieved = sumOf(m.rows.filter(targeted), (x) => cents(x.ex_tax));

      const byDay = dates.map((d, i) => {
        const R = m.rows.filter((x) => x.d === d);
        const gross = sumOf(R.filter((x) => SALE_KINDS.has(x.kind)), (x) => cents(x.amount));
        const back = -sumOf(R.filter((x) => BACK_KINDS.has(x.kind)), (x) => cents(x.amount));
        const paid = tk ? sumOf(tk.paid.filter((x) => x.d === d), (x) => cents(x.amount)) - sumOf(tk.back.filter((x) => x.d === d), (x) => cents(x.amount)) : null;
        return {
          date: d,
          sales: sumOf(m.sales.filter((x) => x.d === d), (x) => n(x.n)),
          gross: money(gross),
          refunds: money(back),
          revenue: money(gross - back),
          revenueBeforeTax: money(sumOf(R, (x) => cents(x.ex_tax))),
          taken: paid === null ? null : money(paid),
          target: targets.size ? money(targetDays[i]!) : null,
          targetAchieved: targets.size ? money(sumOf(R.filter(targeted), (x) => cents(x.ex_tax))) : null,
        };
      });

      const byType = [
        ...[...LINE_TYPES, ...(c.staffId ? [] : (["tip"] as const))].map((type) => {
          const R = m.rows.filter((x) => x.item_type === type);
          const gross = sumOf(R.filter((x) => SALE_KINDS.has(x.kind)), (x) => cents(x.amount));
          const back = -sumOf(R.filter((x) => BACK_KINDS.has(x.kind)), (x) => cents(x.amount));
          return { type, inRevenue: true, gross: money(gross), refunds: money(back), net: money(gross - back) };
        }),
        ...CREDIT_TYPES.map((type) => {
          const C = m.credit.filter((x) => x.item_type === type);
          const sold = sumOf(C, (x) => cents(x.sold));
          const back = sumOf(C, (x) => cents(x.back));
          return { type, inRevenue: false, gross: money(sold), refunds: money(back), net: money(sold - back) };
        }),
      ].filter((x) => x.gross !== "0.00" || x.refunds !== "0.00");

      // By stylist (lines only: a tip has no stylist).
      const staffIds = [...new Set(m.rows.filter((x) => x.kind === "line" || x.kind === "line_refund").map((x) => x.staff_id))];
      const names = new Map((await tx.staff.findMany({ where: { tenantId: a.tenantId, id: { in: staffIds.filter((x): x is string => !!x) } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
      const byStaff = staffIds
        .map((id) => {
          const R = m.rows.filter((x) => x.staff_id === id && (x.kind === "line" || x.kind === "line_refund"));
          const gross = sumOf(R.filter((x) => x.kind === "line"), (x) => cents(x.amount));
          const back = -sumOf(R.filter((x) => x.kind === "line_refund"), (x) => cents(x.amount));
          return { staffId: id, name: id ? (names.get(id) ?? null) : null, gross: money(gross), refunds: money(back), revenue: money(gross - back), revenueBeforeTax: money(sumOf(R, (x) => cents(x.ex_tax))), cents: gross - back };
        })
        .sort((x, y) => y.cents - x.cents || (x.name ?? "").localeCompare(y.name ?? ""))
        .map(({ cents: _c, ...x }) => x);

      // By branch.
      const branchIds = [...new Set([...m.rows.map((x) => x.branch_id), ...m.sales.map((x) => x.branch_id)])];
      const branchNames = new Map((await tx.branch.findMany({ where: { tenantId: a.tenantId, id: { in: branchIds } }, select: { id: true, name: true } })).map((b) => [b.id, b.name]));
      const byBranch = branchIds
        .map((id) => {
          const R = m.rows.filter((x) => x.branch_id === id);
          const gross = sumOf(R.filter((x) => SALE_KINDS.has(x.kind)), (x) => cents(x.amount));
          const back = -sumOf(R.filter((x) => BACK_KINDS.has(x.kind)), (x) => cents(x.amount));
          return { branchId: id, name: branchNames.get(id) ?? null, sales: sumOf(m.sales.filter((x) => x.branch_id === id), (x) => n(x.n)), gross: money(gross), refunds: money(back), revenue: money(gross - back) };
        })
        .sort((x, y) => toCents(y.revenue) - toCents(x.revenue));

      // By way of paying: the Z-report's view (money taken and given back in the range), the whole salon or a branch.
      const byMethod = tk
        ? METHODS.map((method) => {
            const taken = sumOf(tk.paid.filter((x) => x.method === method), (x) => cents(x.amount));
            const refunded = sumOf(tk.back.filter((x) => x.method === method), (x) => cents(x.amount));
            return { method, payments: sumOf(tk.paid.filter((x) => x.method === method), (x) => n(x.n)), taken: money(taken), refunded: money(refunded), net: money(taken - refunded) };
          }).filter((x) => x.payments || x.refunded !== "0.00")
        : null;

      const { cents: tc, ...tot } = totals;
      const { cents: _bc, ...prev } = before;
      return {
        ...head(c),
        previous: { from: c.range.previous.from, to: c.range.previous.to, sales: prev.sales, revenue: prev.revenue, revenueBeforeTax: prev.revenueBeforeTax, avgSale: prev.avgSale, taken: prev.taken },
        totals: tot,
        target: targets.size
          ? { amount: money(targetTotal), achieved: money(achieved), attainment: rate(achieved, targetTotal), stylists: targets.size, salonRevenueBeforeTax: money(tc.beforeTax) }
          : null,
        byDay,
        byType,
        byStaff,
        byBranch,
        byMethod,
      };
    });
  }

  /* ------------------------------------------------------------------ services / products */

  private async items(tx: Tx, c: Ctx, type: "service" | "product") {
    const r = c.range;
    const sold = await tx.$queryRaw<{ ref_id: string | null; name: string; qty: Dec; back_qty: Dec; gross: Dec; back: Dec; ex_tax: Dec }[]>`
      SELECT ref_id, max(name) AS name,
             coalesce(sum(qty) FILTER (WHERE kind = 'line'), 0) AS qty, coalesce(-sum(qty) FILTER (WHERE kind = 'line_refund'), 0) AS back_qty,
             coalesce(sum(amount) FILTER (WHERE kind = 'line'), 0) AS gross, coalesce(-sum(amount) FILTER (WHERE kind = 'line_refund'), 0) AS back,
             sum(ex_tax) AS ex_tax
        FROM rpt_revenue
       WHERE tenant_id = ${c.tenantId}::uuid AND item_type = ${type} AND at >= ${r.start} AND at < ${r.end} ${andEq("branch_id", c.branchId)} ${andEq("staff_id", c.staffId)}
       GROUP BY ref_id`;
    const ids = [...new Set(sold.map((x) => x.ref_id).filter((x): x is string => !!x))];
    const rows = sold.map((s) => {
      const gross = cents(s.gross);
      const refunds = cents(s.back);
      return {
        id: s.ref_id,
        lineName: s.name ?? "",
        qty: Number(new Prisma.Decimal(s.qty ?? 0).toFixed(4)),
        refundedQty: Number(new Prisma.Decimal(s.back_qty ?? 0).toFixed(4)),
        gross,
        refunds,
        net: gross - refunds,
        netBeforeTax: cents(s.ex_tax),
      };
    });
    const totalNet = rows.reduce((x, r) => x + r.net, 0);
    return { ids, rows, totalNet };
  }

  /** GET /reports/services: each service sold in the range (and how often it was done), best first. */
  services(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const { ids, rows, totalNet } = await this.items(tx, c, "service");
      const done = await tx.$queryRaw<{ service_id: string; n: bigint }[]>`
        SELECT i.service_id, count(*) AS n FROM appointment_items i JOIN appointments ap ON ap.tenant_id = i.tenant_id AND ap.id = i.appointment_id
         WHERE i.tenant_id = ${a.tenantId}::uuid AND i.deleted_at IS NULL AND ap.deleted_at IS NULL AND i.status = 'completed'
           AND i.starts_at >= ${c.range.start} AND i.starts_at < ${c.range.end} ${andEq("ap.branch_id", c.branchId)} ${andEq("i.staff_id", c.staffId)}
         GROUP BY 1`;
      const all = [...new Set([...ids, ...done.map((d) => d.service_id)])];
      const svc = new Map((await tx.service.findMany({ where: { tenantId: a.tenantId, id: { in: all } }, select: { id: true, name: true, category: { select: { name: true } } } })).map((s) => [s.id, s]));
      const data = [...rows, ...done.filter((d) => !rows.some((r) => r.id === d.service_id)).map((d) => ({ id: d.service_id as string | null, lineName: "", qty: 0, refundedQty: 0, gross: 0, refunds: 0, net: 0, netBeforeTax: 0 }))]
        .map((r) => ({
          serviceId: r.id,
          name: (r.id && svc.get(r.id)?.name) || r.lineName,
          category: (r.id && svc.get(r.id)?.category?.name) || null,
          appointments: n(done.find((d) => d.service_id === r.id)?.n),
          qty: r.qty,
          refundedQty: r.refundedQty,
          gross: money(r.gross),
          refunds: money(r.refunds),
          net: money(r.net),
          netBeforeTax: money(r.netBeforeTax),
          share: rate(r.net, totalNet),
          _net: r.net,
        }))
        .sort((x, y) => y._net - x._net || y.appointments - x.appointments || x.name.localeCompare(y.name))
        .map(({ _net, ...x }) => x);
      return { ...head(c), totals: this.itemTotals(rows), data };
    });
  }

  private itemTotals(rows: { qty: number; refundedQty: number; gross: number; refunds: number; net: number; netBeforeTax: number }[]) {
    const s = (f: (r: (typeof rows)[number]) => number) => rows.reduce((x, r) => x + f(r), 0);
    return {
      qty: Number(s((r) => r.qty).toFixed(4)),
      refundedQty: s((r) => r.refundedQty),
      gross: money(s((r) => r.gross)),
      refunds: money(s((r) => r.refunds)),
      net: money(s((r) => r.net)),
      netBeforeTax: money(s((r) => r.netBeforeTax)),
    };
  }

  /** GET /reports/products: each retail product sold in the range, best first. */
  products(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const { ids, rows, totalNet } = await this.items(tx, c, "product");
      const prods = new Map(
        (await tx.product.findMany({ where: { tenantId: a.tenantId, id: { in: ids } }, select: { id: true, name: true, sku: true, brand: true, category: { select: { name: true } } } })).map((p) => [p.id, p]),
      );
      const data = rows
        .map((r) => {
          const p = r.id ? prods.get(r.id) : undefined;
          return {
            productId: r.id,
            name: p?.name ?? r.lineName,
            sku: p?.sku ?? null,
            brand: p?.brand ?? null,
            category: p?.category?.name ?? null,
            qty: r.qty,
            refundedQty: r.refundedQty,
            gross: money(r.gross),
            refunds: money(r.refunds),
            net: money(r.net),
            netBeforeTax: money(r.netBeforeTax),
            share: rate(r.net, totalNet),
            _net: r.net,
          };
        })
        .sort((x, y) => y._net - x._net || y.qty - x.qty || x.name.localeCompare(y.name))
        .map(({ _net, ...x }) => x);
      return { ...head(c), totals: this.itemTotals(rows), data };
    });
  }

  /* ------------------------------------------------------------------ staff: utilisation + targets */

  /** GET /reports/staff: per stylist, booked time against the time they could be booked, sales and their target. */
  staff(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const dates = datesOf(r.from, r.to);
      const branches = await tx.branch.findMany({ where: { tenantId: a.tenantId }, select: { id: true, timezone: true, isDefault: true, deletedAt: true } });
      const fallback = branches.find((b) => b.isDefault && !b.deletedAt) ?? branches.find((b) => !b.deletedAt) ?? branches[0];
      // Booked: the union of the stylist's appointment times (not cancelled or missed), clipped to the range, so a
      // class with several attendees at once (capacity > 1) is booked time once, not once per attendee.
      const booked = await tx.$queryRaw<{ staff_id: string; minutes: Dec; done: bigint; no_shows: bigint }[]>`
        WITH iv AS (
          SELECT i.staff_id, i.appointment_id, i.status,
                 tstzrange(greatest(i.starts_at, ${r.start}::timestamptz), least(i.ends_at, ${r.end}::timestamptz)) AS span
            FROM appointment_items i JOIN appointments ap ON ap.tenant_id = i.tenant_id AND ap.id = i.appointment_id
           WHERE i.tenant_id = ${a.tenantId}::uuid AND i.deleted_at IS NULL AND ap.deleted_at IS NULL AND i.staff_id IS NOT NULL
             AND i.starts_at < ${r.end} AND i.ends_at > ${r.start} ${andEq("ap.branch_id", c.branchId)} ${andEq("i.staff_id", c.staffId)}
        )
        SELECT staff_id,
               coalesce((SELECT sum(extract(epoch FROM upper(u) - lower(u))) FROM unnest(range_agg(span) FILTER (WHERE status NOT IN ('cancelled', 'no_show'))) u), 0) / 60 AS minutes,
               count(DISTINCT appointment_id) FILTER (WHERE status = 'completed') AS done,
               count(DISTINCT appointment_id) FILTER (WHERE status = 'no_show') AS no_shows
          FROM iv GROUP BY staff_id`;
      const m = await this.money(tx, c, r);
      const sold = new Map<string, { services: number; products: number; gross: number; refunds: number; netBeforeTax: number }>();
      const at = (id: string) => sold.get(id) ?? (sold.set(id, { services: 0, products: 0, gross: 0, refunds: 0, netBeforeTax: 0 }), sold.get(id)!);
      for (const l of m.rows) {
        if (!l.staff_id || (l.kind !== "line" && l.kind !== "line_refund")) continue;
        const s = at(l.staff_id);
        const v = cents(l.amount);
        if (l.kind === "line") s.gross += v;
        else s.refunds -= v;
        if (l.item_type === "service") s.services += v;
        if (l.item_type === "product") s.products += v;
        s.netBeforeTax += cents(l.ex_tax);
      }
      const ids = [...new Set([...booked.map((b) => b.staff_id), ...sold.keys()])];
      const people = await tx.staff.findMany({
        where: {
          tenantId: a.tenantId,
          ...(c.staffId ? { id: c.staffId } : { OR: [{ deletedAt: null, isActive: true, ...(c.branchId ? { OR: [{ branchId: null }, { branchId: c.branchId }] } : {}) }, { id: { in: ids } }] }),
        },
        select: { id: true, name: true, branchId: true, isActive: true, isBookable: true, deletedAt: true, monthlyTarget: true },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
      });
      const pid = people.map((p) => p.id);
      const shifts = await tx.staffShift.findMany({ where: { tenantId: a.tenantId, staffId: { in: pid } } });
      const timeOff = await tx.staffTimeOff.findMany({ where: { tenantId: a.tenantId, staffId: { in: pid }, deletedAt: null, startsAt: { lt: r.end }, endsAt: { gt: r.start } } });
      const hours = await tx.businessHour.findMany({ where: { tenantId: a.tenantId } });
      const closures = await tx.closure.findMany({ where: { tenantId: a.tenantId, deletedAt: null, startsOn: { lte: new Date(`${addDays(r.to, 1)}T00:00:00Z`) }, endsOn: { gte: new Date(`${addDays(r.from, -1)}T00:00:00Z`) } } });
      const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
      const edgeDates = datesOf(addDays(r.from, -1), addDays(r.to, 1));

      const data = people.map((p) => {
        const branch = branches.find((b) => b.id === (c.branchId ?? p.branchId)) ?? fallback;
        let working = 0;
        if (branch && p.isBookable && !p.deletedAt) {
          // Working time is clipped to the same window as booked time: the salon's range [r.start, r.end) (the
          // salon's zone). Each day's intervals are built in the branch's zone, so a day either side is looked at too
          // (a branch in another zone than the salon's has part of those days inside the window).
          const clipStart = r.start.getTime();
          const clipEnd = r.end.getTime();
          const spec = {
            shifts: shifts.filter((s) => s.staffId === p.id).map((s) => ({ weekday: s.weekday, startTime: s.startTime, endTime: s.endTime, breakStart: s.breakStart, breakEnd: s.breakEnd, validFrom: iso(s.validFrom), validTo: iso(s.validTo) })),
            timeOff: timeOff.filter((t) => t.staffId === p.id).map((t) => ({ start: t.startsAt.getTime(), end: t.endsAt.getTime() })),
          };
          for (const d of edgeDates) {
            const h = hours.find((x) => x.branchId === branch.id && x.weekday === weekdayOf(d));
            const dh: DayHours | null = h ? { isClosed: h.isClosed, openTime: h.openTime, closeTime: h.closeTime, breakStart: h.breakStart, breakEnd: h.breakEnd } : null;
            const closed = closures.some((x) => (x.branchId === null || x.branchId === branch.id) && iso(x.startsOn)! <= d && d <= iso(x.endsOn)!);
            for (const w of workingIntervals(spec, d, branch.timezone, dh, closed)) working += Math.max(0, Math.min(w.end, clipEnd) - Math.max(w.start, clipStart));
          }
        }
        const b = booked.find((x) => x.staff_id === p.id);
        const bookedMin = Math.round(Number(b?.minutes ?? 0));
        const workingMin = Math.round(working / 60_000);
        const s = sold.get(p.id) ?? { services: 0, products: 0, gross: 0, refunds: 0, netBeforeTax: 0 };
        const monthly = p.monthlyTarget === null ? null : cents(p.monthlyTarget);
        const target = monthly === null ? null : targetByDay(monthly, dates).reduce((x, v) => x + v, 0);
        return {
          staffId: p.id,
          name: p.name,
          active: p.isActive && !p.deletedAt,
          appointments: n(b?.done),
          noShows: n(b?.no_shows),
          bookedMinutes: bookedMin,
          workingMinutes: workingMin,
          utilisation: rate(bookedMin, workingMin),
          services: money(s.services),
          products: money(s.products),
          gross: money(s.gross),
          refunds: money(s.refunds),
          net: money(s.gross - s.refunds),
          netBeforeTax: money(s.netBeforeTax),
          monthlyTarget: monthly === null ? null : money(monthly),
          target: target === null ? null : money(target),
          attainment: target === null ? null : rate(s.netBeforeTax, target),
        };
      });
      const tb = data.reduce((x, d) => x + d.bookedMinutes, 0);
      const tw = data.reduce((x, d) => x + d.workingMinutes, 0);
      const sum = (k: "net" | "netBeforeTax") => money(data.reduce((x, d) => x + toCents(d[k]), 0));
      const tt = data.filter((d) => d.target !== null);
      const targetCents = tt.reduce((x, d) => x + toCents(d.target!), 0);
      return {
        ...head(c),
        totals: {
          appointments: data.reduce((x, d) => x + d.appointments, 0),
          bookedMinutes: tb,
          workingMinutes: tw,
          utilisation: rate(tb, tw),
          net: sum("net"),
          netBeforeTax: sum("netBeforeTax"),
          target: tt.length ? money(targetCents) : null,
          // Attainment compares like with like: the before-tax revenue of the stylists who have a target, against those targets.
          targetedNetBeforeTax: tt.length ? money(tt.reduce((x, d) => x + toCents(d.netBeforeTax), 0)) : null,
          attainment: tt.length ? rate(tt.reduce((x, d) => x + toCents(d.netBeforeTax), 0), targetCents) : null,
        },
        data,
      };
    });
  }

  /**
   * PUT /reports/staff/targets: set (or clear) stylists' monthly targets. A stylist removed meanwhile (deleted) is
   * skipped and listed in `skipped`; an id that was never this salon's is a 404 on its field.
   */
  async setTargets(a: TenantAuth, d: StaffTargetsInput) {
    const out = await this.tx(a, async (tx) => {
      const ids = d.targets.map((t) => t.staffId);
      const found = await tx.staff.findMany({ where: { tenantId: a.tenantId, id: { in: ids } }, select: { id: true, monthlyTarget: true, deletedAt: true } });
      const missing = d.targets.findIndex((t) => !found.some((f) => f.id === t.staffId));
      if (missing >= 0) throw notFound("Staff member", `targets.${missing}.staffId`);
      const live = d.targets.filter((t) => !found.find((f) => f.id === t.staffId)!.deletedAt);
      const skipped = d.targets.filter((t) => !live.includes(t)).map((t) => t.staffId);
      const to = (v: string | null) => (v === null ? null : new Prisma.Decimal(v).toFixed(2));
      for (const t of live) await tx.staff.update({ where: { id: t.staffId }, data: { monthlyTarget: t.monthlyTarget === null ? null : new Prisma.Decimal(t.monthlyTarget) } });
      if (live.length)
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId || null,
          action: "staff.targets",
          entity: "staff",
          entityId: null,
          ip: a.ip,
          diff: { targets: live.map((t) => ({ staffId: t.staffId, from: found.find((f) => f.id === t.staffId)!.monthlyTarget?.toFixed(2) ?? null, to: to(t.monthlyTarget) })) },
        });
      return { data: live.map((t) => ({ staffId: t.staffId, monthlyTarget: to(t.monthlyTarget) })), skipped };
    });
    if (out.data.length) this.realtime.toTenant(a.tenantId, "staff.changed", {});
    return out;
  }

  /* ------------------------------------------------------------------ clients */

  /**
   * GET /reports/clients: who came in the range (new, returning, spend), and the salon's all-time lifetime value and
   * visit frequency. In the range, a client counts for a sale paid in full in the range whose revenue (rpt_revenue:
   * credit left out) less every refund on it is above zero: a fully refunded sale is no visit and no spend. Returning =
   * such a sale before the range too. The lifetime part reads the nightly materialised view (stale flag past 36 h).
   */
  clients(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const t = a.tenantId;
      const active = await tx.$queryRaw<{ client_id: string; sales: bigint; spent: Dec; returning: boolean }[]>`
        WITH net AS (
          SELECT v.sale_id, sum(v.amount) AS net
            FROM rpt_revenue v
           WHERE v.tenant_id = ${t}::uuid AND v.client_id IS NOT NULL
           GROUP BY v.sale_id
        ), s AS (
          SELECT rs.client_id, rs.closed_at, rs.branch_id, net.net
            FROM rpt_sales rs JOIN net ON net.sale_id = rs.sale_id
           WHERE rs.tenant_id = ${t}::uuid AND rs.client_id IS NOT NULL AND rs.closed_at < ${r.end} AND net.net > 0
        )
        SELECT client_id,
               count(*) FILTER (WHERE closed_at >= ${r.start} ${c.branchId ? Prisma.sql`AND branch_id = ${c.branchId}::uuid` : Prisma.empty}) AS sales,
               sum(net) FILTER (WHERE closed_at >= ${r.start} ${c.branchId ? Prisma.sql`AND branch_id = ${c.branchId}::uuid` : Prisma.empty}) AS spent,
               bool_or(closed_at < ${r.start}) AS returning
          FROM s
         GROUP BY client_id
        HAVING count(*) FILTER (WHERE closed_at >= ${r.start} ${c.branchId ? Prisma.sql`AND branch_id = ${c.branchId}::uuid` : Prisma.empty}) > 0`;
      const created = await tx.client.count({ where: { tenantId: t, deletedAt: null, createdAt: { gte: r.start, lt: r.end } } });
      const spent = active.reduce((x, v) => x + cents(v.spent), 0);
      const returning = active.filter((v) => v.returning).length;

      // All time (materialised, refreshed nightly), worked out in SQL: lifetime value, visits, frequency, top ten.
      const [life] = await tx.$queryRaw<
        { clients: bigint; avg_value: Dec; median_value: Dec; avg_visits: Dec; avg_gap: Dec; repeaters: bigint; b1: bigint; b2: bigint; b3: bigint; b6: bigint; b11: bigint }[]
      >`
        WITH v AS (
          SELECT x.* FROM app_rpt_client_visits() x JOIN clients cl ON cl.tenant_id = ${t}::uuid AND cl.id = x.client_id AND cl.deleted_at IS NULL
           WHERE x.visits > 0
        )
        SELECT count(*) AS clients, round(avg(spent), 2) AS avg_value,
               round((percentile_cont(0.5) WITHIN GROUP (ORDER BY spent))::numeric, 2) AS median_value,
               round(avg(visits), 2) AS avg_visits,
               round(avg(extract(epoch FROM (last_visit_at - first_visit_at)) / 86400 / (visits - 1)) FILTER (WHERE visits >= 2), 1) AS avg_gap,
               count(*) FILTER (WHERE visits >= 2) AS repeaters,
               count(*) FILTER (WHERE visits = 1) AS b1, count(*) FILTER (WHERE visits = 2) AS b2,
               count(*) FILTER (WHERE visits BETWEEN 3 AND 5) AS b3, count(*) FILTER (WHERE visits BETWEEN 6 AND 10) AS b6,
               count(*) FILTER (WHERE visits >= 11) AS b11
          FROM v`;
      const top = await tx.$queryRaw<{ client_id: string; first_name: string | null; last_name: string | null; visits: number; spent: Dec; last_visit_at: Date | null }[]>`
        SELECT x.client_id, cl.first_name, cl.last_name, x.visits, x.spent, x.last_visit_at
          FROM app_rpt_client_visits() x JOIN clients cl ON cl.tenant_id = ${t}::uuid AND cl.id = x.client_id AND cl.deleted_at IS NULL
         WHERE x.visits > 0
         ORDER BY x.spent DESC, x.visits DESC, x.client_id
         LIMIT 10`;
      const [state] = await tx.$queryRaw<{ refreshed_at: Date | null; last_attempt_at: Date | null; ok: boolean | null; error: string | null }[]>`SELECT * FROM app_rpt_refresh_state('client_visits')`;
      const built = state?.refreshed_at && state.refreshed_at.getTime() > 0 ? state.refreshed_at : null;
      const clients = n(life?.clients);
      return {
        ...head(c),
        range: {
          newClients: created,
          activeClients: active.length,
          returningClients: returning,
          firstTimeClients: active.length - returning,
          sales: active.reduce((x, v) => x + n(v.sales), 0),
          spent: money(spent),
          spendPerClient: active.length ? money(round(spent / active.length)) : null,
        },
        lifetime: {
          asOf: built?.toISOString() ?? null,
          stale: !built || Date.now() - built.getTime() > LIFETIME_STALE_HOURS * 3_600_000,
          lastAttemptOk: state?.ok ?? null,
          clients,
          avgValue: clients ? money(cents(life!.avg_value)) : null,
          medianValue: clients ? money(cents(life!.median_value)) : null,
          avgVisits: clients ? Number(life!.avg_visits) : null,
          avgDaysBetweenVisits: life?.avg_gap == null ? null : Number(life.avg_gap),
          repeatRate: rate(n(life?.repeaters), clients),
          frequency: [
            { visits: "1", clients: n(life?.b1) },
            { visits: "2", clients: n(life?.b2) },
            { visits: "3-5", clients: n(life?.b3) },
            { visits: "6-10", clients: n(life?.b6) },
            { visits: "11+", clients: n(life?.b11) },
          ],
          top: top.map((v) => ({ clientId: v.client_id, name: [v.first_name, v.last_name].filter(Boolean).join(" "), visits: v.visits, spent: money(cents(v.spent)), lastVisitAt: v.last_visit_at?.toISOString() ?? null })),
        },
      };
    });
  }

  /* ------------------------------------------------------------------ retention */

  /**
   * GET /reports/retention. Rebooking: of the visits (completed appointments with a client) in the range, those whose
   * client left with their next appointment booked (one later, not cancelled, booked before the visit's day was out).
   * Retention: of the clients seen in the period just before, those seen again in this one. New clients: those whose
   * first visit ever was in the range, and how many have come back since.
   */
  retention(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const t = a.tenantId;
      const tz = c.timezone;
      const staffItem = (alias: string) =>
        c.staffId ? Prisma.sql`AND EXISTS (SELECT 1 FROM appointment_items it WHERE it.tenant_id = ${Prisma.raw(alias)}.tenant_id AND it.appointment_id = ${Prisma.raw(alias)}.id AND it.deleted_at IS NULL AND it.staff_id = ${c.staffId}::uuid)` : Prisma.empty;
      const visits = await tx.$queryRaw<{ m: string; d: string; rebooked: boolean }[]>`
        SELECT to_char((ap.starts_at AT TIME ZONE ${tz})::date, 'YYYY-MM') AS m, ${dayOf("ap.starts_at", tz)} AS d,
               EXISTS (SELECT 1 FROM appointments nx
                        WHERE nx.tenant_id = ap.tenant_id AND nx.client_id = ap.client_id AND nx.id <> ap.id AND nx.deleted_at IS NULL
                          AND nx.status <> 'cancelled' AND nx.starts_at >= ap.ends_at
                          AND (nx.created_at AT TIME ZONE ${tz})::date <= (ap.starts_at AT TIME ZONE ${tz})::date) AS rebooked
          FROM appointments ap
         WHERE ap.tenant_id = ${t}::uuid AND ap.deleted_at IS NULL AND ap.status = 'completed' AND ap.client_id IS NOT NULL
           AND ap.starts_at >= ${r.start} AND ap.starts_at < ${r.end} ${andEq("ap.branch_id", c.branchId)} ${staffItem("ap")}`;
      const seen = async (from: Date, to: Date) =>
        new Set(
          (
            await tx.$queryRaw<{ client_id: string }[]>`
            SELECT DISTINCT ap.client_id FROM appointments ap
             WHERE ap.tenant_id = ${t}::uuid AND ap.deleted_at IS NULL AND ap.status = 'completed' AND ap.client_id IS NOT NULL
               AND ap.starts_at >= ${from} AND ap.starts_at < ${to} ${andEq("ap.branch_id", c.branchId)} ${staffItem("ap")}`
          ).map((x) => x.client_id),
        );
      const before = await seen(r.previous.start, r.previous.end);
      const now = await seen(r.start, r.end);
      const kept = [...before].filter((id) => now.has(id)).length;
      // First visits ever that fell in the range: the clients' first completed visit in the range with no completed
      // visit before it (an index probe on appointments (tenant_id, client_id, starts_at) per client, not a scan of all
      // history); came back = another completed visit after it.
      const firsts = await tx.$queryRaw<{ client_id: string; back: boolean }[]>`
        WITH f AS (
          SELECT ap.client_id, min(ap.starts_at) AS first_at
            FROM appointments ap
           WHERE ap.tenant_id = ${t}::uuid AND ap.deleted_at IS NULL AND ap.status = 'completed' AND ap.client_id IS NOT NULL
             AND ap.starts_at >= ${r.start} AND ap.starts_at < ${r.end}
           GROUP BY ap.client_id
        )
        SELECT f.client_id,
               EXISTS (SELECT 1 FROM appointments b WHERE b.tenant_id = ${t}::uuid AND b.client_id = f.client_id AND b.deleted_at IS NULL AND b.status = 'completed' AND b.starts_at > f.first_at) AS back
          FROM f
         WHERE NOT EXISTS (SELECT 1 FROM appointments e WHERE e.tenant_id = ${t}::uuid AND e.client_id = f.client_id AND e.deleted_at IS NULL AND e.status = 'completed' AND e.starts_at < f.first_at)
           AND EXISTS (SELECT 1 FROM appointments ap WHERE ap.tenant_id = ${t}::uuid AND ap.client_id = f.client_id AND ap.starts_at = f.first_at AND ap.deleted_at IS NULL AND ap.status = 'completed' ${andEq("ap.branch_id", c.branchId)} ${staffItem("ap")})`;
      const months = [...new Set(datesOf(r.from, r.to).map((d) => d.slice(0, 7)))];
      const rebooked = visits.filter((v) => v.rebooked).length;
      return {
        ...head(c),
        rebooking: { visits: visits.length, rebooked, rate: rate(rebooked, visits.length) },
        retention: { previousFrom: r.previous.from, previousTo: r.previous.to, previousClients: before.size, returned: kept, rate: rate(kept, before.size) },
        newClients: { clients: firsts.length, returned: firsts.filter((f) => f.back).length, rate: rate(firsts.filter((f) => f.back).length, firsts.length) },
        byMonth: months.map((m) => {
          const vs = visits.filter((v) => v.m === m);
          const rb = vs.filter((v) => v.rebooked).length;
          return { month: m, visits: vs.length, rebooked: rb, rate: rate(rb, vs.length) };
        }),
      };
    });
  }

  /* ------------------------------------------------------------------ no-shows */

  /**
   * GET /reports/no-shows: appointments in the range (not cancelled), how many the client didn't turn up for, and the
   * rate: no-shows out of those that came to an end (completed + no-show). By day, by stylist, and the clients missing most.
   */
  noShows(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const t = a.tenantId;
      const tz = c.timezone;
      const staffItem = c.staffId
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM appointment_items it WHERE it.tenant_id = ap.tenant_id AND it.appointment_id = ap.id AND it.deleted_at IS NULL AND it.staff_id = ${c.staffId}::uuid)`
        : Prisma.empty;
      const days = await tx.$queryRaw<{ d: string; total: bigint; completed: bigint; no_shows: bigint; cancelled: bigint }[]>`
        SELECT ${dayOf("ap.starts_at", tz)} AS d,
               count(*) FILTER (WHERE ap.status <> 'cancelled') AS total,
               count(*) FILTER (WHERE ap.status = 'completed') AS completed,
               count(*) FILTER (WHERE ap.status = 'no_show') AS no_shows,
               count(*) FILTER (WHERE ap.status = 'cancelled') AS cancelled
          FROM appointments ap
         WHERE ap.tenant_id = ${t}::uuid AND ap.deleted_at IS NULL AND ap.starts_at >= ${r.start} AND ap.starts_at < ${r.end} ${andEq("ap.branch_id", c.branchId)} ${staffItem}
         GROUP BY 1`;
      const byStaffRows = await tx.$queryRaw<{ staff_id: string; total: bigint; completed: bigint; no_shows: bigint }[]>`
        SELECT i.staff_id, count(DISTINCT i.appointment_id) FILTER (WHERE i.status <> 'cancelled') AS total,
               count(DISTINCT i.appointment_id) FILTER (WHERE i.status = 'completed') AS completed,
               count(DISTINCT i.appointment_id) FILTER (WHERE i.status = 'no_show') AS no_shows
          FROM appointment_items i JOIN appointments ap ON ap.tenant_id = i.tenant_id AND ap.id = i.appointment_id
         WHERE i.tenant_id = ${t}::uuid AND i.deleted_at IS NULL AND ap.deleted_at IS NULL AND ap.starts_at >= ${r.start} AND ap.starts_at < ${r.end}
           ${andEq("ap.branch_id", c.branchId)} ${andEq("i.staff_id", c.staffId)}
         GROUP BY 1`;
      const clientsRows = await tx.$queryRaw<{ client_id: string; no_shows: bigint; total: bigint }[]>`
        SELECT ap.client_id, count(*) FILTER (WHERE ap.status = 'no_show') AS no_shows, count(*) FILTER (WHERE ap.status <> 'cancelled') AS total
          FROM appointments ap
         WHERE ap.tenant_id = ${t}::uuid AND ap.deleted_at IS NULL AND ap.client_id IS NOT NULL AND ap.starts_at >= ${r.start} AND ap.starts_at < ${r.end} ${andEq("ap.branch_id", c.branchId)} ${staffItem}
         GROUP BY 1 HAVING count(*) FILTER (WHERE ap.status = 'no_show') > 0
         ORDER BY 2 DESC, 3 DESC LIMIT 10`;
      const staffNames = new Map((await tx.staff.findMany({ where: { tenantId: t, id: { in: byStaffRows.map((x) => x.staff_id) } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
      const clientNames = new Map(
        (await tx.client.findMany({ where: { tenantId: t, id: { in: clientsRows.map((x) => x.client_id) } }, select: { id: true, firstName: true, lastName: true } })).map((x) => [x.id, [x.firstName, x.lastName].filter(Boolean).join(" ")]),
      );
      const sum = (k: "total" | "completed" | "no_shows" | "cancelled") => days.reduce((x, d) => x + n(d[k]), 0);
      const ended = sum("completed") + sum("no_shows");
      return {
        ...head(c),
        totals: { appointments: sum("total"), completed: sum("completed"), noShows: sum("no_shows"), cancelled: sum("cancelled"), rate: rate(sum("no_shows"), ended) },
        byDay: datesOf(r.from, r.to).map((d) => {
          const x = days.find((y) => y.d === d);
          return { date: d, appointments: n(x?.total), noShows: n(x?.no_shows), rate: rate(n(x?.no_shows), n(x?.completed) + n(x?.no_shows)) };
        }),
        byStaff: byStaffRows
          .map((x) => ({ staffId: x.staff_id, name: staffNames.get(x.staff_id) ?? null, appointments: n(x.total), noShows: n(x.no_shows), rate: rate(n(x.no_shows), n(x.completed) + n(x.no_shows)) }))
          .sort((x, y) => y.noShows - x.noShows || y.appointments - x.appointments || (x.name ?? "").localeCompare(y.name ?? "")),
        topClients: clientsRows.map((x) => ({ clientId: x.client_id, name: clientNames.get(x.client_id) ?? "", noShows: n(x.no_shows), appointments: n(x.total) })),
      };
    });
  }

  /* ------------------------------------------------------------------ leads */

  /**
   * GET /reports/leads: the leads that came in during the range, by the stage they are at now (Phase 14's lead_stages;
   * "funnel by each lead's current stage"): each open stage counts the leads that got at least that far (that stage, a
   * later open one, or a won one); then one row per won stage. Lost leads are counted apart, outside the funnel. Leads
   * on a stage since removed are a "Removed stage" row, so byStage adds up to the total. By source, with how many won.
   */
  leads(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const stages = await tx.leadStage.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }] });
      const rows = await tx.lead.groupBy({
        by: ["stageId", "source"],
        where: { tenantId: a.tenantId, deletedAt: null, createdAt: { gte: r.start, lt: r.end } },
        _count: { _all: true },
        _sum: { value: true },
      });
      const converted = await tx.lead.count({ where: { tenantId: a.tenantId, deletedAt: null, createdAt: { gte: r.start, lt: r.end }, clientId: { not: null } } });
      const live = new Set(stages.map((s) => s.id));
      const kindOf = new Map(stages.map((s) => [s.id, s.kind]));
      const count = (f: (x: (typeof rows)[number]) => boolean) => rows.filter(f).reduce((x, y) => x + y._count._all, 0);
      const value = (f: (x: (typeof rows)[number]) => boolean) => money(rows.filter(f).reduce((x, y) => x + cents(y._sum.value), 0));
      const total = count(() => true);
      const open = stages.filter((s) => s.kind === "open");
      const wonStages = stages.filter((s) => s.kind === "won");
      const wonIds = new Set(wonStages.map((s) => s.id));
      const won = count((x) => !!x.stageId && wonIds.has(x.stageId));
      const lost = count((x) => !!x.stageId && kindOf.get(x.stageId) === "lost");
      const removed = (x: (typeof rows)[number]) => !!x.stageId && !live.has(x.stageId);
      const noStage = (x: (typeof rows)[number]) => !x.stageId;
      const funnel = [
        ...open.map((s, i) => {
          const later = new Set([...open.slice(i).map((o) => o.id), ...wonIds]);
          return { stageId: s.id as string | null, name: s.name, kind: s.kind as string, reached: count((x) => !!x.stageId && later.has(x.stageId)) };
        }),
        ...wonStages.map((s) => ({ stageId: s.id as string | null, name: s.name, kind: "won", reached: count((x) => x.stageId === s.id) })),
      ].map((f, i, all) => ({ ...f, rate: rate(f.reached, total), fromPrevious: i ? rate(f.reached, all[i - 1]!.reached) : null }));
      const sources = [...new Set(rows.map((x) => x.source ?? null))];
      return {
        ...head(c),
        note: "Funnel by each lead's current stage.",
        totals: { leads: total, won, lost, open: total - won - lost, converted, winRate: rate(won, total), value: value(() => true) },
        byStage: [
          ...stages.map((s) => ({ stageId: s.id as string | null, name: s.name as string | null, kind: s.kind as string | null, removed: false, leads: count((x) => x.stageId === s.id), value: value((x) => x.stageId === s.id) })),
          ...(rows.some(removed) ? [{ stageId: null, name: "Removed stage", kind: null, removed: true, leads: count(removed), value: value(removed) }] : []),
          ...(rows.some(noStage) ? [{ stageId: null, name: null, kind: null, removed: false, leads: count(noStage), value: value(noStage) }] : []),
        ],
        funnel,
        lost,
        bySource: sources
          .map((src) => ({ source: src, leads: count((x) => (x.source ?? null) === src), won: count((x) => (x.source ?? null) === src && !!x.stageId && wonIds.has(x.stageId)) }))
          .map((x) => ({ ...x, winRate: rate(x.won, x.leads) }))
          .sort((x, y) => y.leads - x.leads || y.won - x.won || (x.source ?? "\uffff").localeCompare(y.source ?? "\uffff")),
      };
    });
  }

  /* ------------------------------------------------------------------ campaigns */

  /**
   * GET /reports/campaigns: the campaigns whose messages went out in the range, with what came of them: opened,
   * clicked, and the bookings and sales of their recipients within CAMPAIGN_WINDOW_DAYS days after a message sent in
   * the range (a sale or booking goes to the last such message the client got before it). A sale's revenue is
   * rpt_revenue's (credit left out) less every refund on it; a fully refunded sale is no sale and makes no buyer.
   * Campaigns are salon-wide: no branch filter (messages have no branch). Sales up to 30 days after the range count,
   * so recent numbers can still change. No sending cost is recorded, so the return is revenue per message (ROI: to be
   * confirmed).
   */
  campaigns(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      // The filters are still checked (another salon's branch or stylist is a 404), but nothing below uses them.
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const t = a.tenantId;
      const win = Prisma.raw(`interval '${CAMPAIGN_WINDOW_DAYS} days'`);
      const sent = await tx.$queryRaw<{ campaign_id: string; sent: bigint; opened: bigint; clicked: bigint; first_at: Date }[]>`
        SELECT campaign_id, count(*) AS sent, count(opened_at) AS opened, count(clicked_at) AS clicked, min(sent_at) AS first_at
          FROM campaign_recipients
         WHERE tenant_id = ${t}::uuid AND sent_at IS NOT NULL AND sent_at >= ${r.start} AND sent_at < ${r.end}
         GROUP BY 1`;
      const ids = sent.map((s) => s.campaign_id);
      // The range's messages to clients; the candidate sales and bookings of those clients; then each to its last message.
      const sales = ids.length
        ? await tx.$queryRaw<{ campaign_id: string; sales: bigint; clients: bigint; revenue: Dec }[]>`
            WITH m AS (
              SELECT id, campaign_id, client_id, sent_at FROM campaign_recipients
               WHERE tenant_id = ${t}::uuid AND sent_at IS NOT NULL AND sent_at >= ${r.start} AND sent_at < ${r.end} AND client_id IS NOT NULL
            ), cand AS (
              SELECT s.sale_id, s.client_id, s.closed_at FROM rpt_sales s
               WHERE s.tenant_id = ${t}::uuid AND s.closed_at >= ${r.start} AND s.closed_at < ${r.end}::timestamptz + ${win}
                 AND s.client_id IN (SELECT client_id FROM m)
            ), net AS (
              SELECT v.sale_id, sum(v.amount) AS net FROM rpt_revenue v
               WHERE v.tenant_id = ${t}::uuid AND v.sale_id IN (SELECT sale_id FROM cand)
               GROUP BY v.sale_id
            ), att AS (
              SELECT DISTINCT ON (cand.sale_id) cand.sale_id, cand.client_id, m.campaign_id, coalesce(net.net, 0) AS net
                FROM cand JOIN m ON m.client_id = cand.client_id AND m.sent_at <= cand.closed_at AND m.sent_at > cand.closed_at - ${win}
                LEFT JOIN net ON net.sale_id = cand.sale_id
               ORDER BY cand.sale_id, m.sent_at DESC, m.id DESC
            )
            SELECT campaign_id, count(*) FILTER (WHERE net > 0) AS sales, count(DISTINCT client_id) FILTER (WHERE net > 0) AS clients,
                   sum(net) FILTER (WHERE net > 0) AS revenue
              FROM att GROUP BY 1`
        : [];
      const bookings = ids.length
        ? await tx.$queryRaw<{ campaign_id: string; bookings: bigint }[]>`
            WITH m AS (
              SELECT id, campaign_id, client_id, sent_at FROM campaign_recipients
               WHERE tenant_id = ${t}::uuid AND sent_at IS NOT NULL AND sent_at >= ${r.start} AND sent_at < ${r.end} AND client_id IS NOT NULL
            ), cand AS (
              SELECT ap.id, ap.client_id, ap.created_at FROM appointments ap
               WHERE ap.tenant_id = ${t}::uuid AND ap.deleted_at IS NULL AND ap.status <> 'cancelled' AND ap.client_id IN (SELECT client_id FROM m)
                 AND ap.created_at >= ${r.start} AND ap.created_at < ${r.end}::timestamptz + ${win}
            ), att AS (
              SELECT DISTINCT ON (cand.id) cand.id, m.campaign_id
                FROM cand JOIN m ON m.client_id = cand.client_id AND m.sent_at <= cand.created_at AND m.sent_at > cand.created_at - ${win}
               ORDER BY cand.id, m.sent_at DESC, m.id DESC
            )
            SELECT campaign_id, count(*) AS bookings FROM att GROUP BY 1`
        : [];
      const camps = await tx.campaign.findMany({ where: { tenantId: t, id: { in: ids } }, select: { id: true, name: true, channel: true, status: true, deletedAt: true } });
      const data = sent
        .map((s) => {
          const k = camps.find((x) => x.id === s.campaign_id);
          const sl = sales.find((x) => x.campaign_id === s.campaign_id);
          const revenue = cents(sl?.revenue);
          return {
            campaignId: s.campaign_id,
            name: k?.name ?? "",
            channel: k?.channel ?? null,
            status: k?.status ?? null,
            deleted: Boolean(k?.deletedAt),
            sentAt: s.first_at.toISOString(),
            sent: n(s.sent),
            opened: n(s.opened),
            clicked: n(s.clicked),
            openRate: rate(n(s.opened), n(s.sent)),
            clickRate: rate(n(s.clicked), n(s.sent)),
            bookings: n(bookings.find((x) => x.campaign_id === s.campaign_id)?.bookings),
            buyers: n(sl?.clients),
            sales: n(sl?.sales),
            revenue: money(revenue),
            revenuePerMessage: n(s.sent) ? money(round(revenue / n(s.sent))) : null,
            conversion: rate(n(sl?.clients), n(s.sent)),
          };
        })
        .sort((x, y) => (x.sentAt < y.sentAt ? 1 : -1));
      const tSent = data.reduce((x, d) => x + d.sent, 0);
      const tRev = data.reduce((x, d) => x + toCents(d.revenue), 0);
      return {
        ...head(c),
        salonWide: true,
        windowDays: CAMPAIGN_WINDOW_DAYS,
        note: `Sales up to ${CAMPAIGN_WINDOW_DAYS} days after the range are counted, so recent numbers can still change.`,
        totals: {
          campaigns: data.length,
          sent: tSent,
          opened: data.reduce((x, d) => x + d.opened, 0),
          clicked: data.reduce((x, d) => x + d.clicked, 0),
          bookings: data.reduce((x, d) => x + d.bookings, 0),
          sales: data.reduce((x, d) => x + d.sales, 0),
          revenue: money(tRev),
          revenuePerMessage: tSent ? money(round(tRev / tSent)) : null,
        },
        data,
      };
    });
  }

  /* ------------------------------------------------------------------ CSAT */

  /**
   * GET /reports/csat: the reviews left in the range: how many, the average rating, CSAT (the share rating 4 or 5, the
   * usual satisfaction score), how they spread over 1–5, by stylist and by month.
   */
  csat(a: TenantAuth, q: ReportQuery) {
    return this.tx(a, async (tx) => {
      const c = await this.ctx(tx, a, q);
      const r = c.range;
      const t = a.tenantId;
      const tz = c.timezone;
      const rows = await tx.$queryRaw<{ m: string; staff_id: string | null; source: string; rating: number; n: bigint }[]>`
        SELECT to_char((rv.created_at AT TIME ZONE ${tz})::date, 'YYYY-MM') AS m, rv.staff_id, rv.source, rv.rating, count(*) AS n
          FROM reviews rv LEFT JOIN appointments ap ON ap.tenant_id = rv.tenant_id AND ap.id = rv.appointment_id
         WHERE rv.tenant_id = ${t}::uuid AND rv.deleted_at IS NULL AND rv.created_at >= ${r.start} AND rv.created_at < ${r.end}
           ${andEq("ap.branch_id", c.branchId)} ${andEq("rv.staff_id", c.staffId)}
         GROUP BY 1, 2, 3, 4`;
      const stats = (f: (x: (typeof rows)[number]) => boolean) => {
        const xs = rows.filter(f);
        const count = xs.reduce((s, x) => s + n(x.n), 0);
        const sum = xs.reduce((s, x) => s + x.rating * n(x.n), 0);
        const happy = xs.filter((x) => x.rating >= 4).reduce((s, x) => s + n(x.n), 0);
        return { reviews: count, average: count ? Math.round((sum / count) * 100) / 100 : null, csat: rate(happy, count) };
      };
      const staffIds = [...new Set(rows.map((x) => x.staff_id).filter((x): x is string => !!x))];
      const names = new Map((await tx.staff.findMany({ where: { tenantId: t, id: { in: staffIds } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
      const months = [...new Set(datesOf(r.from, r.to).map((d) => d.slice(0, 7)))];
      return {
        ...head(c),
        totals: stats(() => true),
        distribution: [5, 4, 3, 2, 1].map((rating) => ({ rating, reviews: rows.filter((x) => x.rating === rating).reduce((s, x) => s + n(x.n), 0) })),
        byStaff: staffIds.map((id) => ({ staffId: id, name: names.get(id) ?? null, ...stats((x) => x.staff_id === id) })).sort((x, y) => y.reviews - x.reviews || (x.name ?? "").localeCompare(y.name ?? "")),
        bySource: [...new Set(rows.map((x) => x.source))].map((source) => ({ source, ...stats((x) => x.source === source) })),
        byMonth: months.map((m) => ({ month: m, ...stats((x) => x.m === m) })),
      };
    });
  }

  /** The range a report would cover, for file names (`<report>-<from>-<to>`). */
  static fileBase(kind: string, d: { from: string; to: string }) {
    return `${kind}-${d.from}-${d.to}`;
  }
}

