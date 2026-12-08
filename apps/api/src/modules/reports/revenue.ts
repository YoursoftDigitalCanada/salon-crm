// Revenue, one definition (Phase 15 review, coordinator's decision): the view rpt_revenue (migration
// 20261210000200_reports_review) has one signed row per revenue event — a counted sale's non-credit line and its tip
// on the day the sale was paid in full, money given back on them on the day it was given back. Wallet top-ups and
// gift cards sold are not revenue (the visit they later pay for is). Revenue of a range = Σ amount; before tax =
// Σ ex_tax (tips left out). "Money taken" is a different figure: the Z-report's payments less refunds by method.
// The reports and Dev B's dashboard both read revenue through here (or the view itself), so they always agree.
import { Prisma, type Tx } from "@salon/db";
import { toCents } from "@salon/domain";

export interface RevenueFilter {
  branchId?: string | null;
  staffId?: string | null;
}

/** A range's revenue, in cents. sales = counted sales with a revenue line or tip in the range (by the day paid). */
export interface RevenueTotals {
  revenue: number;
  beforeTax: number;
  tax: number;
  /** Lines and tips sold (before refunds). */
  gross: number;
  /** Money given back on lines and tips (positive). */
  refunds: number;
  tips: number;
  tipRefunds: number;
  sales: number;
}

const c = (d: Prisma.Decimal | string | number | null | undefined) => (d == null ? 0 : toCents(new Prisma.Decimal(d).toFixed(2)));
const eq = (col: string, id: string | null | undefined) => (id ? Prisma.sql`AND ${Prisma.raw(col)} = ${id}::uuid` : Prisma.empty);

/**
 * Revenue of [start, end) for the salon (inside withTenant: RLS applies), optionally one branch and/or one stylist
 * (a stylist's revenue is their lines less refunds on them; tips have no stylist).
 */
export async function revenueOf(tx: Tx, tenantId: string, start: Date, end: Date, f: RevenueFilter = {}): Promise<RevenueTotals> {
  const [r] = await tx.$queryRaw<{ amount: Prisma.Decimal | null; ex_tax: Prisma.Decimal | null; tax: Prisma.Decimal | null; gross: Prisma.Decimal | null; back: Prisma.Decimal | null; tips: Prisma.Decimal | null; tip_back: Prisma.Decimal | null; sales: bigint }[]>`
    SELECT sum(amount) AS amount, sum(ex_tax) AS ex_tax, sum(tax) AS tax,
           sum(amount) FILTER (WHERE kind IN ('line', 'tip')) AS gross,
           -sum(amount) FILTER (WHERE kind IN ('line_refund', 'tip_refund')) AS back,
           sum(amount) FILTER (WHERE kind = 'tip') AS tips,
           -sum(amount) FILTER (WHERE kind = 'tip_refund') AS tip_back,
           count(DISTINCT sale_id) FILTER (WHERE kind IN ('line', 'tip')) AS sales
      FROM rpt_revenue
     WHERE tenant_id = ${tenantId}::uuid AND at >= ${start} AND at < ${end} ${eq("branch_id", f.branchId)} ${eq("staff_id", f.staffId)}`;
  return {
    revenue: c(r?.amount),
    beforeTax: c(r?.ex_tax),
    tax: c(r?.tax),
    gross: c(r?.gross),
    refunds: c(r?.back),
    tips: c(r?.tips),
    tipRefunds: c(r?.tip_back),
    sales: Number(r?.sales ?? 0),
  };
}
