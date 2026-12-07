// Staff commissions (PLAN.md §2G "Staff commissions (per service/product %, or fixed) + commission report", §3 "sales
// paid → … commission rows", Phase 8). When a sale is paid, each line with a stylist earns them their service or
// product percent of what the line came to before tax (after discounts), or the service's fixed amount per time. The
// amount is kept on the line; commission rows follow what happens to it: a refund takes back that share of the line's
// commission, a void takes it all back. Rows are never changed, only added (a month already paid out stays as paid),
// so the month's total is the sum of its rows. Owners and managers see everyone's; a stylist sees their own.
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { fromCents, localDate, toCents } from "@salon/domain";
import type { CommissionListQuery, CommissionPayoutInput, CommissionReportQuery } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

type Reason = "sale" | "refund" | "void";
const cents = (d: Prisma.Decimal | string) => toCents(new Prisma.Decimal(d).toFixed(2));
const dec = (c: number) => new Prisma.Decimal(fromCents(c));
/** Rounded half away from zero, as the rest of the money. */
const round = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
const monthOf = (d: Date, tz: string) => localDate(d.getTime(), tz).slice(0, 7);

/**
 * Bring a sale's commission rows in line with the sale: on the sale being paid (`sale`), after a refund (`refund`) or
 * a void (`void`). Call it inside the transaction that changed the sale. Safe to call again: it only adds what's
 * missing.
 */
export async function settleCommissions(tx: Tx, tenantId: string, saleId: string, reason: Reason): Promise<void> {
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    include: {
      saleItems: { where: { deletedAt: null, staffId: { not: null } } },
      payments: { include: { refunds: { where: { deletedAt: null }, select: { saleItemId: true, qty: true } } } },
    },
  });
  if (!sale || !sale.saleItems.length) return;
  // Only paid sales earn: an open or part-paid sale earns when it's paid; a void one that never was, nothing.
  if (!sale.closedAt) return;
  const existing = await tx.commission.findMany({ where: { tenantId, saleId }, select: { saleItemId: true, amount: true, base: true } });
  if (reason === "sale" && sale.status !== "paid") return;
  if (reason !== "sale" && !existing.length) return;

  const tz = (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })).timezone;
  const staffIds = [...new Set(sale.saleItems.map((i) => i.staffId!))];
  const staff = new Map((await tx.staff.findMany({ where: { tenantId, id: { in: staffIds } }, select: { id: true, commissionServicePct: true, commissionProductPct: true } })).map((s) => [s.id, s]));
  const serviceIds = sale.saleItems.filter((i) => i.itemType === "service" && i.refId).map((i) => i.refId!);
  const fixed = new Map(
    (await tx.service.findMany({ where: { tenantId, id: { in: serviceIds } }, select: { id: true, commissionFixed: true } })).filter((s) => s.commissionFixed !== null).map((s) => [s.id, s.commissionFixed!]),
  );
  const refundedQty = new Map<string, number>();
  for (const r of sale.payments.flatMap((p) => p.refunds)) if (r.saleItemId) refundedQty.set(r.saleItemId, (refundedQty.get(r.saleItemId) ?? 0) + r.qty);
  const period = monthOf(reason === "sale" ? sale.closedAt : new Date(), tz);

  for (const it of sale.saleItems) {
    const rows = existing.filter((r) => r.saleItemId === it.id);
    const qty = Number(it.qty);
    // Before tax, after the line's and the cart's discounts.
    const baseFull = cents(it.total) - cents(it.tax);
    let rate: Prisma.Decimal | null = null;
    let earned = cents(it.commissionAmount);
    if (!rows.length) {
      // First time: what the line earns, kept on the line.
      const s = staff.get(it.staffId!);
      const own = it.itemType === "service" && it.refId ? fixed.get(it.refId) : undefined;
      if (own !== undefined) earned = cents(own) * qty;
      else {
        rate = s ? (it.itemType === "service" ? s.commissionServicePct : s.commissionProductPct) : new Prisma.Decimal(0);
        earned = round((baseFull * Number(rate)) / 100);
      }
      await tx.saleItem.update({ where: { id: it.id }, data: { commissionAmount: dec(earned) } });
    }
    // What should stand now: nothing for a void sale; the share not given back otherwise.
    const done = Math.min(refundedQty.get(it.id) ?? 0, qty);
    const share = (full: number) => (sale.status === "void" || done >= qty ? 0 : done ? round((full * (qty - done)) / qty) : full);
    const dAmount = share(earned) - rows.reduce((x, r) => x + cents(r.amount), 0);
    const dBase = share(baseFull) - rows.reduce((x, r) => x + cents(r.base), 0);
    if (rows.length && !dAmount && !dBase) continue;
    await tx.commission.create({
      data: {
        tenantId,
        staffId: it.staffId!,
        saleId,
        saleItemId: it.id,
        amount: dec(dAmount),
        base: dec(dBase),
        rate: rows.length ? null : rate,
        reason: rows.length ? reason : "sale",
        period,
      },
    });
  }
}

@Injectable()
export class CommissionsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Everyone's (`reports.all`), or only the member's own stylist profile (`reports.own`). */
  private async scope(tx: Tx, a: TenantAuth): Promise<{ all: true } | { all: false; staffId: string | null }> {
    if (a.perms.includes("reports.all")) return { all: true };
    if (!a.perms.includes("reports.own")) throw new ForbiddenException({ code: "FORBIDDEN", message: "Missing permission: reports.all" });
    const me = await tx.staff.findFirst({ where: { tenantId: a.tenantId, userId: a.userId, deletedAt: null }, select: { id: true } });
    return { all: false, staffId: me?.id ?? null };
  }

  /** GET /commissions/report?period=YYYY-MM: per stylist, the month's sales (before tax), commission, paid and still owed. */
  report(a: TenantAuth, q: CommissionReportQuery) {
    return this.tx(a, async (tx) => {
      const scope = await this.scope(tx, a);
      if (!scope.all && !scope.staffId) return { period: q.period, data: [], totals: null };
      const staffWhere = scope.all ? {} : { id: scope.staffId! };
      const rows = await tx.commission.findMany({
        where: { tenantId: a.tenantId, period: q.period, ...(scope.all ? {} : { staffId: scope.staffId! }) },
        include: { saleItem: { select: { itemType: true } } },
      });
      // Everyone working, and anyone else who earned this month (a stylist who has left still gets paid).
      const people = await tx.staff.findMany({
        where: { tenantId: a.tenantId, ...staffWhere, OR: [{ deletedAt: null, isActive: true }, { id: { in: [...new Set(rows.map((r) => r.staffId))] } }] },
        select: { id: true, name: true, commissionServicePct: true, commissionProductPct: true, isActive: true, deletedAt: true },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
      });
      const data = people.map((p) => {
        const mine = rows.filter((r) => r.staffId === p.id);
        const sum = (f: (r: (typeof rows)[number]) => boolean, k: "amount" | "base") => mine.filter(f).reduce((x, r) => x + cents(r[k]), 0);
        const commission = sum(() => true, "amount");
        const paid = sum((r) => r.paidAt !== null, "amount");
        return {
          staffId: p.id,
          name: p.name,
          active: p.isActive && !p.deletedAt,
          servicePct: p.commissionServicePct.toFixed(4).replace(/\.?0+$/, ""),
          productPct: p.commissionProductPct.toFixed(4).replace(/\.?0+$/, ""),
          sales: new Set(mine.filter((r) => r.reason === "sale").map((r) => r.saleId)).size,
          services: fromCents(sum((r) => r.saleItem.itemType === "service", "base")),
          products: fromCents(sum((r) => r.saleItem.itemType === "product", "base")),
          commission: fromCents(commission),
          paid: fromCents(paid),
          owed: fromCents(commission - paid),
        };
      });
      const total = (k: "services" | "products" | "commission" | "paid" | "owed") => fromCents(data.reduce((x, d) => x + toCents(d[k]), 0));
      return {
        period: q.period,
        data,
        totals: { services: total("services"), products: total("products"), commission: total("commission"), paid: total("paid"), owed: total("owed") },
      };
    });
  }

  /** GET /commissions?period&staffId: the lines behind a stylist's month, newest first. */
  list(a: TenantAuth, q: CommissionListQuery) {
    return this.tx(a, async (tx) => {
      const scope = await this.scope(tx, a);
      const person = await tx.staff.findFirst({ where: { tenantId: a.tenantId, id: q.staffId }, select: { id: true, name: true } });
      if (!person || (!scope.all && scope.staffId !== person.id)) throw new NotFoundException({ code: "NOT_FOUND", message: "Staff member not found" });
      const rows = await tx.commission.findMany({
        where: { tenantId: a.tenantId, staffId: person.id, period: q.period },
        include: { saleItem: { select: { name: true, qty: true, itemType: true } }, sale: { select: { invoiceNo: true, closedAt: true, status: true } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      return {
        staff: person,
        period: q.period,
        data: rows.map((r) => ({
          id: r.id,
          saleId: r.saleId,
          invoiceNo: r.sale.invoiceNo,
          saleStatus: r.sale.status,
          item: r.saleItem.name,
          type: r.saleItem.itemType,
          qty: Number(r.saleItem.qty),
          base: r.base.toFixed(2),
          rate: r.rate ? r.rate.toFixed(4).replace(/\.?0+$/, "") : null,
          amount: r.amount.toFixed(2),
          reason: r.reason,
          paidAt: r.paidAt?.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  /** POST /commissions/payout: what a stylist is owed for a month is marked paid out (what comes later stays owed). */
  async payout(a: TenantAuth, d: CommissionPayoutInput) {
    const out = await this.tx(a, async (tx) => {
      const person = await tx.staff.findFirst({ where: { tenantId: a.tenantId, id: d.staffId }, select: { id: true, name: true } });
      if (!person) throw new NotFoundException({ code: "NOT_FOUND", message: "Staff member not found" });
      await tx.$queryRaw`SELECT id FROM staff WHERE tenant_id = ${a.tenantId}::uuid AND id = ${person.id}::uuid FOR UPDATE`;
      const open = await tx.commission.findMany({ where: { tenantId: a.tenantId, staffId: person.id, period: d.period, paidAt: null }, select: { id: true, amount: true } });
      const amount = open.reduce((x, r) => x + cents(r.amount), 0);
      if (!open.length || amount === 0) throw new ConflictException({ code: "NOTHING_TO_PAY", message: `Nothing owed to ${person.name} for ${d.period}` });
      const paidAt = new Date();
      await tx.commission.updateMany({ where: { id: { in: open.map((r) => r.id) } }, data: { paidAt } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "commission.payout",
        entity: "staff",
        entityId: person.id,
        ip: a.ip,
        diff: { period: d.period, amount: fromCents(amount), lines: open.length },
      });
      return { staffId: person.id, period: d.period, amount: fromCents(amount), lines: open.length, paidAt: paidAt.toISOString() };
    });
    this.realtime.toTenant(a.tenantId, "commissions.changed", { staffId: d.staffId, period: d.period });
    return out;
  }
}
