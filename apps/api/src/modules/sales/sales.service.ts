// POS sales (PLAN.md §2G "POS & checkout", §5.7, Phase 8): ring up services and products with discounts, sales tax
// (Canada GST/HST + PST/RST/QST by the branch's province, India CGST/SGST or IGST) and a tip; take one or more
// payments; a paid sale gets the next gap-free invoice number. Checking out a booking counts its paid online deposit
// and marks the visit completed. The money is worked out by @salon/domain (saleTotals), the same code as the POS screen.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type Discount, fromCents, indiaGst, localToInstant, saleTotals, type TaxComponent, toCents } from "@salon/domain";
import { type DiscountInput, STATUS_ACTIONS, type SaleCreate, type SaleListQuery, type SalePaymentInput } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "../appointments/appointments.service";
import { partsOf } from "../setup/setup.service";

const notFound = (what: string, field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

const money = (d: Prisma.Decimal | number | string) => new Prisma.Decimal(d).toFixed(2);
const cents = (d: Prisma.Decimal | string) => toCents(new Prisma.Decimal(d).toString());
const dec = (c: number) => new Prisma.Decimal(fromCents(c));
const discountOf = (d: DiscountInput | null | undefined): Discount | null =>
  !d ? null : d.type === "percent" ? { type: "percent", value: d.value } : { type: "fixed", cents: toCents(d.amount) };

/** Visits that checkout may still complete (as the calendar's Complete button). */
const COMPLETABLE: readonly string[] = STATUS_ACTIONS.complete.from;

const include = {
  saleItems: { where: { deletedAt: null }, orderBy: { createdAt: "asc" } },
  payments: { where: { deletedAt: null }, orderBy: { createdAt: "asc" } },
  client: { select: { id: true, firstName: true, lastName: true, phoneE164: true } },
} satisfies Prisma.SaleInclude;
type SaleRow = Prisma.SaleGetPayload<{ include: typeof include }>;

export interface TaxLine {
  code: string;
  name: string;
  rate: string;
  base: string;
  amount: string;
}

export function presentSale(s: SaleRow) {
  const name = s.client ? [s.client.firstName, s.client.lastName].filter(Boolean).join(" ") : null;
  return {
    id: s.id,
    invoiceNo: s.invoiceNo,
    status: s.status,
    branchId: s.branchId,
    client: s.client ? { id: s.client.id, name, phone: s.client.phoneE164 } : null,
    appointmentId: s.appointmentId,
    subtotal: money(s.subtotal),
    discountTotal: money(s.discountTotal),
    taxTotal: money(s.taxTotal),
    tipTotal: money(s.tipTotal),
    total: money(s.total),
    paidTotal: money(s.paidTotal),
    balance: money(new Prisma.Decimal(s.total).minus(s.paidTotal)),
    taxes: s.taxes as unknown as TaxLine[],
    items: s.saleItems.map((i) => ({
      id: i.id,
      type: i.itemType,
      refId: i.refId,
      name: i.name,
      qty: Number(i.qty),
      unitPrice: money(i.unitPrice),
      discount: money(i.discount),
      taxRate: new Prisma.Decimal(i.taxRate).toFixed(4).replace(/\.?0+$/, ""),
      taxInclusive: i.taxInclusive,
      tax: money(i.tax),
      taxes: Object.fromEntries(Object.entries(i.taxes as Record<string, string>).map(([k, v]) => [k, money(v)])),
      total: money(i.total),
      staffId: i.staffId,
      sacOrHsn: i.sacOrHsn,
    })),
    payments: s.payments.map((p) => ({ id: p.id, method: p.method, amount: money(p.amount), reference: p.reference, provider: p.provider, createdAt: p.createdAt.toISOString() })),
    placeOfSupply: s.placeOfSupply,
    clientGstin: s.clientGstin,
    note: s.note,
    createdAt: s.createdAt.toISOString(),
    closedAt: s.closedAt?.toISOString() ?? null,
  };
}
export type SaleView = ReturnType<typeof presentSale>;

interface Settled {
  rows: { method: SalePaymentInput["method"]; cents: number; reference: string | null }[];
  changeCents: number;
}

/**
 * The payments against what is due. Card, UPI, bank and online can't go over what is due (they would need a refund);
 * cash can, and the difference is the change handed back (taken off the cash recorded, so the drawer balances).
 */
function settle(payments: SalePaymentInput[], dueCents: number): Settled {
  const rows = payments.map((p) => ({ method: p.method, cents: toCents(p.amount), reference: p.reference ?? null }));
  const nonCash = rows.filter((r) => r.method !== "cash").reduce((a, r) => a + r.cents, 0);
  const all = rows.reduce((a, r) => a + r.cents, 0);
  if (nonCash > dueCents) throw invalid(`More than the ${fromCents(Math.max(dueCents, 0))} due: only cash can be more (it gives change)`, "payments");
  let changeCents = Math.max(0, all - dueCents);
  const out = [...rows];
  for (let i = out.length - 1; i >= 0 && changeCents > 0; i--) {
    const r = out[i]!;
    if (r.method !== "cash") continue;
    const off = Math.min(r.cents, changeCents);
    out[i] = { ...r, cents: r.cents - off };
    changeCents -= off;
  }
  return { rows: out.filter((r) => r.cents > 0), changeCents: Math.max(0, all - dueCents) };
}

@Injectable()
export class SalesService {
  private readonly log = new Logger("Sales");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly appointments: AppointmentsService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** The next invoice number of the salon: gap-free, because it is taken in the same transaction as the sale it numbers. */
  private async invoiceNo(tx: Tx, tenantId: string): Promise<string> {
    const [row] = await tx.$queryRaw<{ value: bigint }[]>`
      INSERT INTO tenant_counters (tenant_id, key, value) VALUES (${tenantId}::uuid, 'invoice', 1)
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = tenant_counters.value + 1, updated_at = now()
      RETURNING value`;
    const settings = await tx.tenantSettings.findFirst({ where: { tenantId }, select: { invoicePrefix: true } });
    return `${settings?.invoicePrefix ?? "INV-"}${String(row!.value).padStart(6, "0")}`;
  }

  /** The tax parts on an item, from its own rate or the salon's default (products: the products default first). */
  private async taxFor(tx: Tx, tenantId: string) {
    const rates = await tx.taxRate.findMany({ where: { tenantId, deletedAt: null } });
    const byId = new Map(rates.map((r) => [r.id, r]));
    const services = rates.find((r) => r.isDefault) ?? null;
    const products = rates.find((r) => r.isProductDefault) ?? services;
    return (type: "service" | "product", rateId: string | null) => {
      const r = (rateId ? byId.get(rateId) : null) ?? (rateId ? null : type === "product" ? products : services);
      return r ? { rate: r, parts: partsOf(r) } : null;
    };
  }

  /** POST /sales */
  async create(a: TenantAuth, d: SaleCreate): Promise<SaleView & { change: string; appointmentStatus?: string }> {
    let changeCents = 0;
    let completeVisit: string | null = null;
    let out: SaleView;
    try {
      out = await this.tx(a, async (tx) => {
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { country: true } });
        const india = tenant.country === "IN";
        if (!india && d.placeOfSupply) throw invalid("Only for salons in India", "placeOfSupply");
        if (!india && d.clientGstin) throw invalid("Only for salons in India", "clientGstin");

        const branch = d.branchId
          ? await tx.branch.findFirst({ where: { tenantId: a.tenantId, id: d.branchId, deletedAt: null } })
          : await tx.branch.findFirst({ where: { tenantId: a.tenantId, isDefault: true, deletedAt: null } });
        if (!branch) throw notFound("Branch", "branchId");
        if (!branch.isActive) throw invalid("This branch is closed", "branchId");
        if (india && d.placeOfSupply && !branch.region) throw invalid("Set this branch's state first (Settings → Branches)", "placeOfSupply");
        const interState = Boolean(india && d.placeOfSupply && branch.region && d.placeOfSupply !== branch.region);

        // The booking being checked out (locked so two tills can't check it out at once).
        let clientId = d.clientId ?? null;
        let deposit: { cents: number; provider: string | null; paymentId: string | null } | null = null;
        if (d.appointmentId) {
          await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${a.tenantId}::uuid AND id = ${d.appointmentId}::uuid FOR UPDATE`;
          const appt = await tx.appointment.findFirst({ where: { tenantId: a.tenantId, id: d.appointmentId, deletedAt: null } });
          if (!appt) throw notFound("Appointment", "appointmentId");
          if (appt.status === "cancelled" || appt.status === "no_show")
            throw new ConflictException({ code: "INVALID_STATUS", message: `A ${appt.status.replace("_", "-")} appointment can't be checked out` });
          const live = await tx.sale.findFirst({ where: { tenantId: a.tenantId, appointmentId: appt.id, deletedAt: null, status: { not: "void" } }, select: { id: true } });
          if (live) throw new ConflictException({ code: "ALREADY_CHECKED_OUT", message: "This appointment already has a sale", details: { saleId: live.id } });
          if (clientId && appt.clientId && clientId !== appt.clientId) throw invalid("This isn't the client of the appointment", "clientId");
          clientId = clientId ?? appt.clientId;
          if (appt.depositStatus === "paid" && new Prisma.Decimal(appt.depositAmount).gt(0))
            deposit = { cents: cents(appt.depositAmount), provider: appt.depositProvider, paymentId: appt.depositPaymentId };
          if (COMPLETABLE.includes(appt.status)) completeVisit = appt.id;
        }
        if (clientId && !(await tx.client.findFirst({ where: { tenantId: a.tenantId, id: clientId, deletedAt: null }, select: { id: true } })))
          throw notFound("Client", "clientId");

        // What is sold, at what price, with which tax.
        const tax = await this.taxFor(tx, a.tenantId);
        const lines = [];
        for (const [i, it] of d.items.entries()) {
          if (it.staffId && !(await tx.staff.findFirst({ where: { tenantId: a.tenantId, id: it.staffId, deletedAt: null }, select: { id: true } })))
            throw notFound("Staff member", `items.${i}.staffId`);
          let name: string;
          let price: Prisma.Decimal;
          let rateId: string | null;
          let code: string | null;
          if (it.type === "service") {
            const s = await tx.service.findFirst({ where: { tenantId: a.tenantId, id: it.refId, deletedAt: null } });
            if (!s) throw notFound("Service", `items.${i}.refId`);
            const own = it.staffId ? await tx.staffService.findFirst({ where: { tenantId: a.tenantId, staffId: it.staffId, serviceId: s.id }, select: { priceOverride: true } }) : null;
            name = s.name;
            price = own?.priceOverride ?? s.price;
            rateId = s.taxRateId;
            code = s.sacCode;
          } else {
            const p = await tx.product.findFirst({ where: { tenantId: a.tenantId, id: it.refId, deletedAt: null } });
            if (!p || !p.isActive) throw notFound("Product", `items.${i}.refId`);
            name = p.name;
            price = p.sellPrice;
            rateId = p.taxRateId;
            code = p.hsnCode;
          }
          const t = tax(it.type, rateId);
          let parts: TaxComponent[] = t?.parts ?? [];
          // India: a plain GST rate becomes CGST + SGST, or IGST for a client from another state.
          if (india && t && parts.length === 1 && parts[0]!.code === "TAX") parts = indiaGst(t.rate.rate.toString(), interState);
          lines.push({
            input: { key: String(i), unitPriceCents: it.unitPrice !== undefined ? toCents(it.unitPrice) : cents(price), qty: it.qty, discount: discountOf(it.discount), components: parts, inclusive: t?.rate.isInclusive ?? false },
            item: it,
            name,
            code,
            listPrice: money(price),
            rate: parts.reduce((s, c) => s.plus(new Prisma.Decimal(c.rate)), new Prisma.Decimal(0)),
          });
        }
        const totals = saleTotals(
          lines.map((l) => l.input),
          { cartDiscount: discountOf(d.cartDiscount), tipCents: d.tip !== undefined ? toCents(d.tip) : 0 },
        );

        // Payments: a paid booking deposit first, then the till's.
        const depositCents = deposit?.cents ?? 0;
        if (depositCents > totals.totalCents)
          throw new ConflictException({
            code: "DEPOSIT_EXCEEDS_TOTAL",
            message: `The deposit paid online (${fromCents(depositCents)}) is more than this sale: add the booked services, or refund the difference`,
          });
        const settled = settle(d.payments, totals.totalCents - depositCents);
        changeCents = settled.changeCents;
        const paidCents = depositCents + settled.rows.reduce((s, r) => s + r.cents, 0);
        const paid = paidCents >= totals.totalCents;
        const status = paid ? "paid" : paidCents > 0 ? "partially_paid" : "open";

        const sale = await tx.sale.create({
          data: {
            tenantId: a.tenantId,
            branchId: branch.id,
            clientId,
            appointmentId: d.appointmentId ?? null,
            status,
            invoiceNo: paid ? await this.invoiceNo(tx, a.tenantId) : null,
            subtotal: dec(totals.subtotalCents),
            discountTotal: dec(totals.discountCents),
            taxTotal: dec(totals.taxCents),
            tipTotal: dec(totals.tipCents),
            total: dec(totals.totalCents),
            paidTotal: dec(paidCents),
            taxes: totals.taxes.map((x) => ({ code: x.code, name: x.name, rate: x.rate, base: fromCents(x.baseCents), amount: fromCents(x.taxCents) })) as unknown as Prisma.InputJsonValue,
            placeOfSupply: d.placeOfSupply ?? (india ? branch.region : null),
            clientGstin: d.clientGstin ?? null,
            note: d.note ?? null,
            createdBy: a.userId || null,
            closedAt: paid ? new Date() : null,
          },
        });
        // One statement stamps every row with the same time: give each its own millisecond so lines and payments read
        // back in the order they were rung up.
        const t0 = Date.now();
        await tx.saleItem.createMany({
          data: lines.map((l, i) => {
            const r = totals.lines[i]!;
            return {
              createdAt: new Date(t0 + i),
              tenantId: a.tenantId,
              saleId: sale.id,
              itemType: l.item.type,
              refId: l.item.refId,
              name: l.name,
              qty: new Prisma.Decimal(l.item.qty),
              unitPrice: dec(l.input.unitPriceCents),
              discount: dec(r.lineDiscountCents + r.cartDiscountCents),
              taxRate: l.rate,
              tax: dec(r.taxCents),
              cgst: dec(r.byComponent.CGST ?? 0),
              sgst: dec(r.byComponent.SGST ?? 0),
              igst: dec(r.byComponent.IGST ?? 0),
              taxes: Object.fromEntries(Object.entries(r.byComponent).map(([k, v]) => [k, fromCents(v)])),
              taxInclusive: l.input.inclusive,
              sacOrHsn: l.code,
              total: dec(r.totalCents),
              staffId: l.item.staffId ?? null,
            };
          }),
        });
        const payments = [
          ...(deposit && depositCents > 0 ? [{ method: "online" as const, cents: depositCents, reference: "Booking deposit", provider: deposit.provider, providerPaymentId: deposit.paymentId }] : []),
          ...settled.rows.map((r) => ({ ...r, provider: null, providerPaymentId: null })),
        ];
        if (payments.length)
          await tx.payment.createMany({
            data: payments.map((p, i) => ({
              createdAt: new Date(t0 + i),
              tenantId: a.tenantId,
              saleId: sale.id,
              method: p.method,
              amount: dec(p.cents),
              reference: p.reference,
              provider: p.provider,
              providerPaymentId: p.providerPaymentId,
              receivedBy: a.userId || null,
            })),
          });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId || null,
          action: "sale.create",
          entity: "sale",
          entityId: sale.id,
          ip: a.ip,
          diff: {
            status,
            invoiceNo: sale.invoiceNo,
            total: fromCents(totals.totalCents),
            // Prices typed at the till instead of the menu's, for the record.
            ...(lines.some((l) => l.item.unitPrice !== undefined)
              ? { priceChanges: lines.filter((l) => l.item.unitPrice !== undefined).map((l) => ({ name: l.name, from: l.listPrice, to: money(l.item.unitPrice!) })) }
              : {}),
          },
        });
        if (!paid) completeVisit = null;
        return presentSale(await tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include }));
      });
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation && d.appointmentId)
        throw new ConflictException({ code: "ALREADY_CHECKED_OUT", message: "This appointment already has a sale" });
      throw err;
    }
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: out.id });
    const appointmentStatus = completeVisit ? await this.completeVisit(a, completeVisit) : undefined;
    return { ...out, change: fromCents(changeCents), ...(appointmentStatus ? { appointmentStatus } : {}) };
  }

  /** A paid checkout finishes the visit, as the calendar's Complete button does (review request, calendar update). */
  private async completeVisit(a: TenantAuth, appointmentId: string): Promise<string | undefined> {
    try {
      return (await this.appointments.setStatus(a, appointmentId, "complete", { scope: "one" })).status;
    } catch (err) {
      // The sale stands either way; the visit can still be completed from the calendar.
      this.log.warn(`Checkout of appointment ${appointmentId}: not marked completed (${(err as Error).message})`);
      return undefined;
    }
  }

  private async locked(tx: Tx, tenantId: string, id: string) {
    await tx.$queryRaw`SELECT id FROM sales WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const s = await tx.sale.findFirst({ where: { tenantId, id, deletedAt: null }, include });
    if (!s) throw notFound("Sale");
    return s;
  }

  /** POST /sales/:id/payments: pay the rest of an open or part-paid sale (one or more ways). */
  async addPayments(a: TenantAuth, id: string, payments: SalePaymentInput[]) {
    let changeCents = 0;
    let completeVisit: string | null = null;
    const out = await this.tx(a, async (tx) => {
      const s = await this.locked(tx, a.tenantId, id);
      if (s.status !== "open" && s.status !== "partially_paid")
        throw new ConflictException({ code: "SALE_CLOSED", message: `This sale is ${s.status.replace("_", " ")}: it takes no more payments` });
      const due = cents(s.total) - cents(s.paidTotal);
      const settled = settle(payments, due);
      changeCents = settled.changeCents;
      const paidCents = cents(s.paidTotal) + settled.rows.reduce((x, r) => x + r.cents, 0);
      const paid = paidCents >= cents(s.total);
      const t0 = Date.now();
      if (settled.rows.length)
        await tx.payment.createMany({
          data: settled.rows.map((r, i) => ({ createdAt: new Date(t0 + i), tenantId: a.tenantId, saleId: s.id, method: r.method, amount: dec(r.cents), reference: r.reference, receivedBy: a.userId || null })),
        });
      await tx.sale.update({
        where: { id: s.id },
        data: {
          paidTotal: dec(paidCents),
          status: paid ? "paid" : "partially_paid",
          ...(paid ? { closedAt: new Date(), invoiceNo: await this.invoiceNo(tx, a.tenantId) } : {}),
        },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "sale.pay",
        entity: "sale",
        entityId: s.id,
        ip: a.ip,
        diff: { payments: settled.rows.map((r) => ({ method: r.method, amount: fromCents(r.cents) })), paid },
      });
      if (paid && s.appointmentId) {
        const appt = await tx.appointment.findFirst({ where: { tenantId: a.tenantId, id: s.appointmentId, deletedAt: null }, select: { status: true } });
        if (appt && COMPLETABLE.includes(appt.status)) completeVisit = s.appointmentId;
      }
      return presentSale(await tx.sale.findUniqueOrThrow({ where: { id: s.id }, include }));
    });
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: out.id });
    const appointmentStatus = completeVisit ? await this.completeVisit(a, completeVisit) : undefined;
    return { ...out, change: fromCents(changeCents), ...(appointmentStatus ? { appointmentStatus } : {}) };
  }

  /** GET /sales/:id */
  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const s = await tx.sale.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null }, include });
      if (!s) throw notFound("Sale");
      return presentSale(s);
    });
  }

  /**
   * GET /sales: newest first, by day (the salon's time zone), client, status, or invoice number / client name; in pages
   * (`before` = the last sale's id).
   */
  list(a: TenantAuth, f: SaleListQuery) {
    return this.tx(a, async (tx) => {
      const tz = (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } })).timezone;
      const dayStart = (date: string) => new Date(localToInstant(date, 0, tz) ?? Date.parse(`${date}T00:00:00Z`));
      const nextDay = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      let cursor: { createdAt: Date; id: string } | null = null;
      if (f.before) {
        const c = await tx.sale.findFirst({ where: { tenantId: a.tenantId, id: f.before }, select: { createdAt: true, id: true } });
        if (!c) throw invalid("Not a sale of this salon", "before");
        cursor = c;
      }
      const q = f.q?.trim();
      const and: Prisma.SaleWhereInput[] = [];
      if (f.from || f.to) and.push({ createdAt: { ...(f.from ? { gte: dayStart(f.from) } : {}), ...(f.to ? { lt: dayStart(nextDay(f.to)) } : {}) } });
      if (q)
        and.push({
          OR: [
            { invoiceNo: { contains: q, mode: "insensitive" } },
            { client: { OR: [{ firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } }] } },
            { saleItems: { some: { name: { contains: q, mode: "insensitive" }, deletedAt: null } } },
          ],
        });
      if (cursor) and.push({ OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] });
      const where: Prisma.SaleWhereInput = {
        tenantId: a.tenantId,
        deletedAt: null,
        ...(f.clientId ? { clientId: f.clientId } : {}),
        ...(f.status ? { status: f.status } : {}),
        AND: and,
      };
      const rows = await tx.sale.findMany({ where, include, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: f.limit + 1 });
      const page = rows.slice(0, f.limit);
      return { data: page.map(presentSale), next: rows.length > f.limit ? page[page.length - 1]!.id : null };
    });
  }
}
