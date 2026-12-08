// POS sales (PLAN.md §2G "POS & checkout", §5.7, Phase 8): ring up services and products with discounts, sales tax
// (Canada GST/HST + PST/RST/QST by the branch's province, India CGST/SGST or IGST) and a tip; take one or more
// payments; a paid sale gets the next gap-free invoice number. Checking out a booking counts its paid online deposit
// and marks the visit completed. The money is worked out by @salon/domain (saleTotals), the same code as the POS screen.
import { EbillService } from "../whatsapp/ebill.service";
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  type Discount,
  fromCents,
  indiaGst,
  localToInstant,
  saleTotals,
  type TaxComponent,
  toCents,
} from "@salon/domain";
import {
  type DiscountInput,
  STATUS_ACTIONS,
  type SaleCreate,
  type SaleListQuery,
  type SalePaymentInput,
  type SaleQuoteInput,
  type SaleRefundInput,
  type SaleSyncInput,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "../appointments/appointments.service";
import { PaymentsService } from "../payments/payments.service";
import { partsOf } from "../setup/setup.service";
import { settleCommissions } from "./commissions.service";
import { couponForCart } from "./coupons.service";
import {
  checkGiftCardPayments,
  GIFT_CARD_LINE,
  settleGiftCards,
  spendGiftCards,
} from "./gift-cards.service";
import { invalidMembership, memberBenefits, settleMemberships } from "./memberships.service";
import { checkPackageUse, settlePackages } from "./packages.service";
import { pointsFor, settleLoyalty, spendPoints } from "./loyalty.service";
import { checkWalletPayment, settleWallet, spendWallet } from "./wallet.service";
import { settleStock } from "../inventory/stock";
import { RegisterService } from "./register.service";

/** The name a wallet top-up line is kept under (on receipts and in sales history). */
export const WALLET_LINE = "Wallet top-up";

const notFound = (what: string, field?: string) =>
  new NotFoundException({
    code: "NOT_FOUND",
    message: `${what} not found`,
    ...(field ? { fields: { [field]: [`${what} not found`] } } : {}),
  });
const invalid = (message: string, field: string) =>
  new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

const money = (d: Prisma.Decimal | number | string) => new Prisma.Decimal(d).toFixed(2);
const cents = (d: Prisma.Decimal | string) => toCents(new Prisma.Decimal(d).toString());
const dec = (c: number) => new Prisma.Decimal(fromCents(c));
const discountOf = (d: DiscountInput | null | undefined): Discount | null =>
  !d
    ? null
    : d.type === "percent"
      ? { type: "percent", value: d.value }
      : { type: "fixed", cents: toCents(d.amount) };

/** How far back an offline sale may be dated when it syncs (older ones are refused: the till was offline too long). */
export const OFFLINE_MAX_DAYS = 30;

/** Visits that checkout may still complete (as the calendar's Complete button). */
const COMPLETABLE: readonly string[] = STATUS_ACTIONS.complete.from;

const include = {
  saleItems: { where: { deletedAt: null }, orderBy: { createdAt: "asc" } },
  payments: {
    where: { deletedAt: null },
    orderBy: { createdAt: "asc" },
    include: { refunds: { where: { deletedAt: null }, orderBy: { createdAt: "asc" } } },
  },
  client: { select: { id: true, firstName: true, lastName: true, phoneE164: true } },
  coupon: { select: { id: true, code: true } },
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
  const refunds = s.payments
    .flatMap((p) => p.refunds)
    .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
  const refundedCents = refunds.reduce((a, r) => a + cents(r.amount), 0);
  const name = s.client ? [s.client.firstName, s.client.lastName].filter(Boolean).join(" ") : null;
  return {
    id: s.id,
    invoiceNo: s.invoiceNo,
    status: s.status,
    branchId: s.branchId,
    client: s.client ? { id: s.client.id, name, phone: s.client.phoneE164 } : null,
    appointmentId: s.appointmentId,
    registerSessionId: s.registerSessionId,
    coupon: s.coupon ? { id: s.coupon.id, code: s.coupon.code } : null,
    subtotal: money(s.subtotal),
    discountTotal: money(s.discountTotal),
    taxTotal: money(s.taxTotal),
    tipTotal: money(s.tipTotal),
    total: money(s.total),
    paidTotal: money(s.paidTotal),
    balance: money(new Prisma.Decimal(s.total).minus(s.paidTotal)),
    refundedTotal: fromCents(refundedCents),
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
      taxes: Object.fromEntries(
        Object.entries(i.taxes as Record<string, string>).map(([k, v]) => [k, money(v)]),
      ),
      total: money(i.total),
      staffId: i.staffId,
      /** The client's package this session came from (the line costs nothing). */
      clientPackageId: i.clientPackageId,
      sacOrHsn: i.sacOrHsn,
      refundedQty: refunds.filter((r) => r.saleItemId === i.id).reduce((a, r) => a + r.qty, 0),
    })),
    payments: s.payments.map((p) => ({
      id: p.id,
      method: p.method,
      amount: money(p.amount),
      reference: p.reference,
      provider: p.provider,
      status: p.status,
      refunded: fromCents(p.refunds.reduce((a, r) => a + cents(r.amount), 0)),
      createdAt: p.createdAt.toISOString(),
    })),
    refunds: refunds.map((r) => ({
      id: r.id,
      paymentId: r.paymentId,
      itemId: r.saleItemId,
      qty: r.qty,
      amount: money(r.amount),
      reason: r.reason,
      restock: r.restock,
      createdAt: r.createdAt.toISOString(),
    })),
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
  const rows = payments.map((p) => ({
    method: p.method,
    cents: toCents(p.amount),
    reference: p.reference ?? null,
  }));
  const nonCash = rows.filter((r) => r.method !== "cash").reduce((a, r) => a + r.cents, 0);
  const all = rows.reduce((a, r) => a + r.cents, 0);
  if (nonCash > dueCents)
    throw invalid(
      `More than the ${fromCents(Math.max(dueCents, 0))} due: only cash can be more (it gives change)`,
      "payments",
    );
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
    private readonly payments: PaymentsService,
    private readonly ebill: EbillService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    // No user for the system (a provider's webhook paying a "Pay balance" link).
    return withTenant(this.prisma, a.tenantId, fn, a.userId ? { userId: a.userId } : {});
  }

  /** The next invoice number of the salon: gap-free, because it is taken in the same transaction as the sale it numbers. */
  private async invoiceNo(tx: Tx, tenantId: string): Promise<string> {
    const [row] = await tx.$queryRaw<{ value: bigint }[]>`
      INSERT INTO tenant_counters (tenant_id, key, value) VALUES (${tenantId}::uuid, 'invoice', 1)
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = tenant_counters.value + 1, updated_at = now()
      RETURNING value`;
    const settings = await tx.tenantSettings.findFirst({
      where: { tenantId },
      select: { invoicePrefix: true },
    });
    return `${settings?.invoicePrefix ?? "INV-"}${String(row!.value).padStart(6, "0")}`;
  }

  /** The tax parts on an item, from its own rate or the salon's default (products: the products default first). */
  private async taxFor(tx: Tx, tenantId: string) {
    const rates = await tx.taxRate.findMany({ where: { tenantId, deletedAt: null } });
    const byId = new Map(rates.map((r) => [r.id, r]));
    const services = rates.find((r) => r.isDefault) ?? null;
    const products = rates.find((r) => r.isProductDefault) ?? services;
    return (type: "service" | "product", rateId: string | null) => {
      const r =
        (rateId ? byId.get(rateId) : null) ??
        (rateId ? null : type === "product" ? products : services);
      return r ? { rate: r, parts: partsOf(r) } : null;
    };
  }

  /**
   * What a cart costs: the branch, the client (a booking's own), a paid booking deposit, and each line's price (a
   * stylist's own price, a price typed at the till), tax parts and totals. Used to ring up a sale and to quote one.
   */
  private async price(tx: Tx, a: TenantAuth, d: Omit<SaleCreate, "payments">, lock: boolean) {
    let completeVisit: string | null = null;
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: a.tenantId },
      select: { country: true, timezone: true },
    });
    const india = tenant.country === "IN";
    if (!india && d.placeOfSupply) throw invalid("Only for salons in India", "placeOfSupply");
    if (!india && d.clientGstin) throw invalid("Only for salons in India", "clientGstin");

    const branch = d.branchId
      ? await tx.branch.findFirst({
          where: { tenantId: a.tenantId, id: d.branchId, deletedAt: null },
        })
      : await tx.branch.findFirst({
          where: { tenantId: a.tenantId, isDefault: true, deletedAt: null },
        });
    if (!branch) throw notFound("Branch", "branchId");
    if (!branch.isActive) throw invalid("This branch is closed", "branchId");
    if (india && d.placeOfSupply && !branch.region)
      throw invalid("Set this branch's state first (Settings → Branches)", "placeOfSupply");
    const interState = Boolean(
      india && d.placeOfSupply && branch.region && d.placeOfSupply !== branch.region,
    );

    // The booking being checked out (locked so two tills can't check it out at once).
    let clientId = d.clientId ?? null;
    let deposit: { cents: number; provider: string | null; paymentId: string | null } | null = null;
    if (d.appointmentId) {
      if (lock)
        await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${a.tenantId}::uuid AND id = ${d.appointmentId}::uuid FOR UPDATE`;
      const appt = await tx.appointment.findFirst({
        where: { tenantId: a.tenantId, id: d.appointmentId, deletedAt: null },
      });
      if (!appt) throw notFound("Appointment", "appointmentId");
      if (appt.status === "cancelled" || appt.status === "no_show")
        throw new ConflictException({
          code: "INVALID_STATUS",
          message: `A ${appt.status.replace("_", "-")} appointment can't be checked out`,
        });
      const live = await tx.sale.findFirst({
        where: {
          tenantId: a.tenantId,
          appointmentId: appt.id,
          deletedAt: null,
          status: { not: "void" },
        },
        select: { id: true },
      });
      if (live)
        throw new ConflictException({
          code: "ALREADY_CHECKED_OUT",
          message: "This appointment already has a sale",
          details: { saleId: live.id },
        });
      if (clientId && appt.clientId && clientId !== appt.clientId)
        throw invalid("This isn't the client of the appointment", "clientId");
      clientId = clientId ?? appt.clientId;
      if (appt.depositStatus === "paid" && new Prisma.Decimal(appt.depositAmount).gt(0))
        deposit = {
          cents: cents(appt.depositAmount),
          provider: appt.depositProvider,
          paymentId: appt.depositPaymentId,
        };
      if (COMPLETABLE.includes(appt.status)) completeVisit = appt.id;
    }
    if (
      clientId &&
      !(await tx.client.findFirst({
        where: { tenantId: a.tenantId, id: clientId, deletedAt: null },
        select: { id: true },
      }))
    )
      throw notFound("Client", "clientId");

    // A member gets their plan's percent off services and products (a line's own discount replaces it).
    const member = await memberBenefits(tx, a.tenantId, clientId);
    // What is sold, at what price, with which tax.
    const tax = await this.taxFor(tx, a.tenantId);
    const lines = [];
    const uses: { index: number; clientPackageId: string; serviceId: string; qty: number }[] = [];
    for (const [i, raw] of d.items.entries()) {
      // A wallet top-up: credit kept for later at its face value; no tax, discount or stylist.
      if (raw.type === "wallet") {
        if (!clientId)
          throw invalid(
            "Choose the client first: the credit goes on their wallet",
            `items.${i}.amount`,
          );
        lines.push({
          input: {
            key: String(i),
            unitPriceCents: toCents(raw.amount),
            qty: 1,
            discount: null,
            components: [] as TaxComponent[],
            inclusive: false,
          },
          item: {
            type: "wallet" as const,
            refId: null as string | null,
            qty: 1,
            staffId: null as string | null,
            unitPrice: undefined as string | undefined,
            clientPackageId: null as string | null,
          },
          name: WALLET_LINE,
          code: null,
          listPrice: money(raw.amount),
          rate: new Prisma.Decimal(0),
        });
        continue;
      }
      // A gift card: its face value, paid now and spent later by its code; no tax (charged on what it pays for),
      // discount or stylist. Anyone can buy one, with or without a client.
      if (raw.type === "gift_card") {
        lines.push({
          input: {
            key: String(i),
            unitPriceCents: toCents(raw.amount),
            qty: 1,
            discount: null,
            components: [] as TaxComponent[],
            inclusive: false,
          },
          item: {
            type: "gift_card" as const,
            refId: null as string | null,
            qty: 1,
            staffId: null as string | null,
            unitPrice: undefined as string | undefined,
            clientPackageId: null as string | null,
          },
          name: GIFT_CARD_LINE,
          code: null,
          listPrice: money(raw.amount),
          rate: new Prisma.Decimal(0),
        });
        continue;
      }
      // A package of sessions: for a client, at the package's price, taxed as the salon's services are.
      if (raw.type === "package") {
        if (!clientId)
          throw invalid("Choose the client first: the package is theirs", `items.${i}.refId`);
        const p = await tx.package.findFirst({
          where: { tenantId: a.tenantId, id: raw.refId, deletedAt: null },
        });
        if (!p) throw notFound("Package", `items.${i}.refId`);
        if (!p.isActive) throw invalid("This package isn't on sale", `items.${i}.refId`);
        const t = tax("service", null);
        let parts: TaxComponent[] = t?.parts ?? [];
        if (india && t && parts.length === 1 && parts[0]!.code === "TAX")
          parts = indiaGst(t.rate.rate.toString(), interState);
        lines.push({
          input: {
            key: String(i),
            unitPriceCents: cents(p.price),
            qty: raw.qty,
            discount: null,
            components: parts,
            inclusive: t?.rate.isInclusive ?? false,
          },
          item: {
            type: "package" as const,
            refId: p.id as string | null,
            qty: raw.qty,
            staffId: null,
            unitPrice: undefined,
            clientPackageId: null,
          },
          name: p.name,
          code: null,
          listPrice: money(p.price),
          rate: parts.reduce((x, c) => x.plus(new Prisma.Decimal(c.rate)), new Prisma.Decimal(0)),
        });
        continue;
      }
      // One period of a membership plan: for a client, at the plan's price, taxed as the salon's services are.
      if (raw.type === "membership") {
        if (!clientId)
          throw invalidMembership(
            "Choose the client first: the membership is theirs",
            `items.${i}.refId`,
          );
        const p = await tx.membershipPlan.findFirst({
          where: { tenantId: a.tenantId, id: raw.refId, deletedAt: null },
        });
        if (!p) throw notFound("Membership plan", `items.${i}.refId`);
        if (!p.isActive)
          throw invalidMembership("This membership isn't on sale", `items.${i}.refId`);
        const t = tax("service", null);
        let parts: TaxComponent[] = t?.parts ?? [];
        if (india && t && parts.length === 1 && parts[0]!.code === "TAX")
          parts = indiaGst(t.rate.rate.toString(), interState);
        lines.push({
          input: {
            key: String(i),
            unitPriceCents: cents(p.price),
            qty: 1,
            discount: null,
            components: parts,
            inclusive: t?.rate.isInclusive ?? false,
          },
          item: {
            type: "membership" as const,
            refId: p.id as string | null,
            qty: 1,
            staffId: null,
            unitPrice: undefined,
            clientPackageId: null,
          },
          name: p.name,
          code: null,
          listPrice: money(p.price),
          rate: parts.reduce((x, c) => x.plus(new Prisma.Decimal(c.rate)), new Prisma.Decimal(0)),
        });
        continue;
      }
      const it = raw;
      if (it.clientPackageId) {
        if (it.type !== "service")
          throw invalid("Only a service can use a package", `items.${i}.clientPackageId`);
        if (it.unitPrice !== undefined || it.discount)
          throw invalid(
            "A session from a package has no price or discount",
            `items.${i}.clientPackageId`,
          );
        uses.push({
          index: i,
          clientPackageId: it.clientPackageId,
          serviceId: it.refId,
          qty: it.qty,
        });
      }
      if (
        it.staffId &&
        !(await tx.staff.findFirst({
          where: { tenantId: a.tenantId, id: it.staffId, deletedAt: null },
          select: { id: true },
        }))
      )
        throw notFound("Staff member", `items.${i}.staffId`);
      let name: string;
      let price: Prisma.Decimal;
      let rateId: string | null;
      let code: string | null;
      if (it.type === "service") {
        const s = await tx.service.findFirst({
          where: { tenantId: a.tenantId, id: it.refId, deletedAt: null },
        });
        if (!s) throw notFound("Service", `items.${i}.refId`);
        const own = it.staffId
          ? await tx.staffService.findFirst({
              where: { tenantId: a.tenantId, staffId: it.staffId, serviceId: s.id },
              select: { priceOverride: true },
            })
          : null;
        name = s.name;
        price = own?.priceOverride ?? s.price;
        rateId = s.taxRateId;
        code = s.sacCode;
      } else {
        const p = await tx.product.findFirst({
          where: { tenantId: a.tenantId, id: it.refId, deletedAt: null },
        });
        if (!p || !p.isActive) throw notFound("Product", `items.${i}.refId`);
        name = p.name;
        price = p.sellPrice;
        rateId = p.taxRateId;
        code = p.hsnCode;
      }
      const t = tax(it.type, rateId);
      // The member's percent, on a line with no discount of its own (a session from a package costs nothing anyway).
      const memberPct =
        member && !it.discount && !it.clientPackageId
          ? it.type === "service"
            ? member.servicesPct
            : member.productsPct
          : 0;
      let parts: TaxComponent[] = t?.parts ?? [];
      // India: a plain GST rate becomes CGST + SGST, or IGST for a client from another state.
      if (india && t && parts.length === 1 && parts[0]!.code === "TAX")
        parts = indiaGst(t.rate.rate.toString(), interState);
      lines.push({
        // A session from a package costs nothing here: it was paid for when the package was sold.
        input: {
          key: String(i),
          unitPriceCents: it.clientPackageId
            ? 0
            : it.unitPrice !== undefined
              ? toCents(it.unitPrice)
              : cents(price),
          qty: it.qty,
          discount:
            memberPct > 0
              ? discountOf({ type: "percent", value: String(memberPct) })
              : discountOf(it.discount),
          components: parts,
          inclusive: t?.rate.isInclusive ?? false,
        },
        item: {
          type: it.type,
          refId: it.refId as string | null,
          qty: it.qty,
          staffId: it.staffId ?? null,
          unitPrice: it.unitPrice,
          clientPackageId: it.clientPackageId ?? null,
        },
        memberPct,
        name,
        code,
        listPrice: money(price),
        rate: parts.reduce((s, c) => s.plus(new Prisma.Decimal(c.rate)), new Prisma.Decimal(0)),
      });
    }
    await checkPackageUse(tx, a.tenantId, clientId, uses, lock);
    // A coupon the client brings: on the lines it is for, from its least spend (what is left after line discounts).
    // Discounts and coupons are on what is sold, never on wallet credit.
    const goods = lines.filter((l) => l.item.type !== "wallet" && l.item.type !== "gift_card");
    const onlyGoods = goods.length < lines.length ? goods.map((l) => l.input.key) : null;
    if ((d.couponCode || d.cartDiscount) && !goods.length)
      throw invalid(
        lines.some((l) => l.item.type === "wallet")
          ? "A discount can't go on wallet credit"
          : "A discount can't go on a gift card",
        d.couponCode ? "couponCode" : "cartDiscount",
      );
    let coupon: Awaited<ReturnType<typeof couponForCart>> | null = null;
    if (d.couponCode) {
      if (d.cartDiscount) throw invalid("A coupon or a cart discount, not both", "couponCode");
      const bare = saleTotals(lines.map((l) => l.input));
      coupon = await couponForCart(
        tx,
        a.tenantId,
        d.couponCode,
        lines.flatMap((l, i) =>
          l.item.type === "wallet" ||
          l.item.type === "gift_card" ||
          l.item.type === "package" ||
          l.item.type === "membership"
            ? []
            : [
                {
                  key: l.input.key,
                  type: l.item.type,
                  afterLineCents: bare.lines[i]!.grossCents - bare.lines[i]!.lineDiscountCents,
                },
              ],
        ),
        { lock, tz: tenant.timezone },
      );
    }
    const totals = saleTotals(
      lines.map((l) => l.input),
      {
        cartDiscount: coupon ? coupon.discount : discountOf(d.cartDiscount),
        cartDiscountKeys: coupon?.keys ?? onlyGoods,
        tipCents: d.tip !== undefined ? toCents(d.tip) : 0,
      },
    );
    return { branch, india, clientId, deposit, completeVisit, lines, totals, coupon, member };
  }

  /** POST /sales/quote: the money of a cart as the sale would charge it; nothing is saved or locked. */
  quote(a: TenantAuth, d: SaleQuoteInput) {
    return this.tx(a, async (tx) => {
      const { lines, totals, deposit, coupon, member } = await this.price(tx, a, d, false);
      const depositCents = deposit?.cents ?? 0;
      return {
        items: lines.map((l, i) => {
          const r = totals.lines[i]!;
          return {
            name: l.name,
            qty: l.item.qty,
            unitPrice: fromCents(l.input.unitPriceCents),
            listPrice: l.listPrice,
            discount: fromCents(r.lineDiscountCents + r.cartDiscountCents),
            tax: fromCents(r.taxCents),
            taxRate: l.rate.toFixed(4).replace(/\.?0+$/, ""),
            taxInclusive: l.input.inclusive,
            total: fromCents(r.totalCents),
            /** The member's percent taken off this line (0: none). */
            memberPct: "memberPct" in l ? l.memberPct : 0,
          };
        }),
        taxes: totals.taxes.map((x) => ({
          code: x.code,
          name: x.name,
          rate: x.rate,
          base: fromCents(x.baseCents),
          amount: fromCents(x.taxCents),
        })),
        subtotal: fromCents(totals.subtotalCents),
        discountTotal: fromCents(totals.discountCents),
        taxTotal: fromCents(totals.taxCents),
        tipTotal: fromCents(totals.tipCents),
        total: fromCents(totals.totalCents),
        /** A paid booking deposit, already counted towards the total. */
        deposit: fromCents(Math.min(depositCents, totals.totalCents)),
        /** The coupon taken, and what it takes off (before tax). */
        coupon: coupon
          ? {
              code: coupon.coupon.code,
              type: coupon.coupon.type,
              value: money(coupon.coupon.value),
              discount: fromCents(totals.lines.reduce((x, l) => x + l.cartDiscountCents, 0)),
            }
          : null,
        due: fromCents(Math.max(0, totals.totalCents - depositCents)),
        /** The client's membership: what they get off and until when (null: not a member now). */
        member: member
          ? {
              plans: member.plans,
              servicesPct: member.servicesPct,
              productsPct: member.productsPct,
              until: member.until.toISOString(),
            }
          : null,
      };
    });
  }

  /**
   * POST /sales. A sale rung up offline (`offline`) keeps the till's own id (a resend finds it, never a second sale) and
   * the time it was rung up; it gets its invoice number now, when it reaches the server.
   */
  async create(
    a: TenantAuth,
    d: SaleCreate,
    offline?: { id: string; at: Date },
  ): Promise<SaleView & { change: string; appointmentStatus?: string }> {
    let changeCents = 0;
    const at = offline?.at ?? new Date();
    let completeVisit: string | null = null;
    let out: SaleView;
    try {
      out = await this.tx(a, async (tx) => {
        const { branch, india, clientId, deposit, lines, totals, coupon, ...priced } =
          await this.price(tx, a, d, true);
        completeVisit = priced.completeVisit;

        // Payments: a paid booking deposit first, then the till's.
        const depositCents = deposit?.cents ?? 0;
        if (depositCents > totals.totalCents)
          throw new ConflictException({
            code: "DEPOSIT_EXCEEDS_TOTAL",
            message: `The deposit paid online (${fromCents(depositCents)}) is more than this sale: add the booked services, or refund the difference`,
          });
        const settled = settle(d.payments, totals.totalCents - depositCents);
        changeCents = settled.changeCents;
        // Paid with the client's points: checked (and the client locked) before anything is written.
        const pointsCents = settled.rows
          .filter((r) => r.method === "loyalty")
          .reduce((x, r) => x + r.cents, 0);
        const points = pointsCents
          ? await pointsFor(tx, a.tenantId, clientId, pointsCents, totals.totalCents)
          : 0;
        const walletCents = settled.rows
          .filter((r) => r.method === "wallet")
          .reduce((x, r) => x + r.cents, 0);
        if (walletCents)
          await checkWalletPayment(
            tx,
            a.tenantId,
            clientId,
            walletCents,
            lines.some((l) => l.item.type === "wallet"),
          );
        const giftCards = await checkGiftCardPayments(
          tx,
          a.tenantId,
          settled.rows,
          lines.some((l) => l.item.type === "gift_card"),
        );
        const paidCents = depositCents + settled.rows.reduce((s, r) => s + r.cents, 0);
        const paid = paidCents >= totals.totalCents;
        const status = paid ? "paid" : paidCents > 0 ? "partially_paid" : "open";

        const sale = await tx.sale.create({
          data: {
            tenantId: a.tenantId,
            branchId: branch.id,
            // Rung up on the branch's open register, if any (its Z-report counts the sale).
            registerSessionId:
              (await RegisterService.openFor(tx, a.tenantId, branch.id))?.id ?? null,
            clientId,
            appointmentId: d.appointmentId ?? null,
            couponId: coupon?.coupon.id ?? null,
            status,
            invoiceNo: paid ? await this.invoiceNo(tx, a.tenantId) : null,
            subtotal: dec(totals.subtotalCents),
            discountTotal: dec(totals.discountCents),
            taxTotal: dec(totals.taxCents),
            tipTotal: dec(totals.tipCents),
            total: dec(totals.totalCents),
            paidTotal: dec(paidCents),
            taxes: totals.taxes.map((x) => ({
              code: x.code,
              name: x.name,
              rate: x.rate,
              base: fromCents(x.baseCents),
              amount: fromCents(x.taxCents),
            })) as unknown as Prisma.InputJsonValue,
            placeOfSupply: d.placeOfSupply ?? (india ? branch.region : null),
            clientGstin: d.clientGstin ?? null,
            note: d.note ?? null,
            createdBy: a.userId || null,
            closedAt: paid ? at : null,
            ...(offline ? { offlineClientId: offline.id, createdAt: at } : {}),
          },
        });
        // One statement stamps every row with the same time: give each its own millisecond so lines and payments read
        // back in the order they were rung up.
        const t0 = at.getTime();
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
              taxes: Object.fromEntries(
                Object.entries(r.byComponent).map(([k, v]) => [k, fromCents(v)]),
              ),
              taxInclusive: l.input.inclusive,
              sacOrHsn: l.code,
              total: dec(r.totalCents),
              staffId: l.item.staffId ?? null,
              clientPackageId: l.item.clientPackageId ?? null,
            };
          }),
        });
        // The coupon is used (its row is locked since it was checked).
        if (coupon)
          await tx.coupon.update({
            where: { id: coupon.coupon.id },
            data: { usedCount: { increment: 1 } },
          });
        const payments = [
          ...(deposit && depositCents > 0
            ? [
                {
                  method: "online" as const,
                  cents: depositCents,
                  reference: "Booking deposit",
                  provider: deposit.provider,
                  providerPaymentId: deposit.paymentId,
                },
              ]
            : []),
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
            ...(coupon ? { coupon: coupon.coupon.code } : {}),
            ...(offline ? { offline: true, at: at.toISOString() } : {}),
            // Prices typed at the till instead of the menu's, for the record (an offline till sends the price it showed:
            // only a different one is a change).
            ...(lines.some(
              (l) => l.item.unitPrice !== undefined && money(l.item.unitPrice) !== l.listPrice,
            )
              ? {
                  priceChanges: lines
                    .filter(
                      (l) =>
                        l.item.unitPrice !== undefined && money(l.item.unitPrice) !== l.listPrice,
                    )
                    .map((l) => ({
                      name: l.name,
                      from: l.listPrice,
                      to: money(l.item.unitPrice!),
                    })),
                }
              : {}),
          },
        });
        if (points) await spendPoints(tx, a.tenantId, clientId!, sale.id, points, a.userId || null);
        if (walletCents)
          await spendWallet(tx, a.tenantId, clientId!, sale.id, walletCents, a.userId || null);
        await spendGiftCards(tx, a.tenantId, sale.id, giftCards);
        await settlePackages(tx, a.tenantId, sale.id, "sale");
        await settleMemberships(tx, a.tenantId, sale.id, "sale");
        await settleGiftCards(tx, a.tenantId, sale.id, "sale");
        await settleStock(tx, a.tenantId, sale.id, a.userId || null);
        if (!paid) completeVisit = null;
        else {
          await settleCommissions(tx, a.tenantId, sale.id, "sale");
          await settleLoyalty(tx, a.tenantId, sale.id, "sale");
          await settleWallet(tx, a.tenantId, sale.id, "sale");
        }
        return presentSale(await tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include }));
      });
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation && d.appointmentId)
        throw new ConflictException({
          code: "ALREADY_CHECKED_OUT",
          message: "This appointment already has a sale",
        });
      throw err;
    }
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: out.id });
    if (out.status === "paid") await this.ebill.onPaid(a.tenantId, out.id);
    const appointmentStatus = completeVisit
      ? await this.completeVisit(a, completeVisit)
      : undefined;
    return {
      ...out,
      change: fromCents(changeCents),
      ...(appointmentStatus ? { appointmentStatus } : {}),
    };
  }

  /**
   * GET /sales/price-book: what an offline till needs to ring up services and products while the internet is down
   * (PLAN.md §2G "Offline POS"): the default branch, each active service (with stylists' own prices) and product at its
   * price with its tax parts, and the stylists. The till keeps it on the device; the server prices the sale again when
   * it syncs.
   */
  priceBook(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: a.tenantId },
        select: { country: true, currency: true },
      });
      const india = tenant.country === "IN";
      const branch = await tx.branch.findFirst({
        where: { tenantId: a.tenantId, isDefault: true, deletedAt: null },
        select: { id: true, name: true, region: true },
      });
      const tax = await this.taxFor(tx, a.tenantId);
      // A sale at the till is to someone in the salon's own state (India: CGST + SGST).
      const partsFor = (type: "service" | "product", rateId: string | null) => {
        const t = tax(type, rateId);
        let parts: TaxComponent[] = t?.parts ?? [];
        if (india && t && parts.length === 1 && parts[0]!.code === "TAX")
          parts = indiaGst(t.rate.rate.toString(), false);
        return {
          components: parts.map((c) => ({ code: c.code, name: c.name, rate: String(c.rate) })),
          inclusive: t?.rate.isInclusive ?? false,
        };
      };
      // One after another: a transaction is one connection.
      const services = await tx.service.findMany({
        where: { tenantId: a.tenantId, deletedAt: null, isActive: true },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        include: {
          staffServices: {
            where: { priceOverride: { not: null } },
            select: { staffId: true, priceOverride: true },
          },
        },
      });
      const products = await tx.product.findMany({
        where: { tenantId: a.tenantId, deletedAt: null, isActive: true, isRetail: true },
        orderBy: { name: "asc" },
      });
      const staff = await tx.staff.findMany({
        where: { tenantId: a.tenantId, deletedAt: null, isActive: true },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: { id: true, name: true },
      });
      return {
        at: new Date().toISOString(),
        currency: tenant.currency,
        india,
        branch,
        services: services.map((s) => ({
          id: s.id,
          name: s.name,
          price: money(s.price),
          /** A stylist's own price for this service. */
          staffPrices: Object.fromEntries(
            s.staffServices.map((x) => [x.staffId, money(x.priceOverride!)]),
          ),
          ...partsFor("service", s.taxRateId),
        })),
        products: products.map((p) => ({
          id: p.id,
          name: p.name,
          price: money(p.sellPrice),
          sku: p.sku,
          barcode: p.barcode,
          ...partsFor("product", p.taxRateId),
        })),
        staff,
      };
    });
  }

  /**
   * POST /sales/sync: the sales an offline till rang up, one at a time and in order. Each is created with the till's
   * id; one already here (a resend, two tabs syncing at once) gives back the first. One that can't be rung up (a
   * product gone, a payment the server refuses) is reported and the rest go on; the till keeps it for someone to look at.
   */
  async sync(a: TenantAuth, d: SaleSyncInput) {
    const results = [];
    const now = Date.now();
    for (const x of d.sales) {
      const existing = () =>
        this.tx(a, (tx) =>
          tx.sale
            .findFirst({ where: { tenantId: a.tenantId, offlineClientId: x.offlineId }, include })
            .then((s) => (s ? presentSale(s) : null)),
        );
      const found = await existing();
      if (found) {
        results.push({ offlineId: x.offlineId, status: "duplicate" as const, sale: found });
        continue;
      }
      // A till's clock can run ahead: never later than now. One offline for too long is refused.
      const at = Math.min(new Date(x.at).getTime(), now);
      if (at < now - OFFLINE_MAX_DAYS * 86_400_000) {
        results.push({
          offlineId: x.offlineId,
          status: "failed" as const,
          error: {
            code: "TOO_OLD",
            message: `Rung up more than ${OFFLINE_MAX_DAYS} days ago: ring it up again`,
          },
        });
        continue;
      }
      try {
        const sale = await this.create(a, x.sale, { id: x.offlineId, at: new Date(at) });
        results.push({ offlineId: x.offlineId, status: "created" as const, sale });
      } catch (err) {
        // Two syncs of the same sale at once: the other one made it.
        const raced = pgErrorCode(err) === PG.uniqueViolation ? await existing() : null;
        if (raced)
          results.push({ offlineId: x.offlineId, status: "duplicate" as const, sale: raced });
        else if (err instanceof HttpException) {
          const r = err.getResponse() as {
            code?: string;
            message?: string;
            fields?: Record<string, string[]>;
          };
          results.push({
            offlineId: x.offlineId,
            status: "failed" as const,
            error: {
              code: r.code ?? "ERROR",
              message: r.message ?? err.message,
              ...(r.fields ? { fields: r.fields } : {}),
            },
          });
        } else throw err;
      }
    }
    return { results };
  }

  /** A paid checkout finishes the visit, as the calendar's Complete button does (review request, calendar update). */
  private async completeVisit(a: TenantAuth, appointmentId: string): Promise<string | undefined> {
    try {
      return (await this.appointments.setStatus(a, appointmentId, "complete", { scope: "one" }))
        .status;
    } catch (err) {
      // The sale stands either way; the visit can still be completed from the calendar.
      this.log.warn(
        `Checkout of appointment ${appointmentId}: not marked completed (${(err as Error).message})`,
      );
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
  /** `online`: paid through the salon's provider (a "Pay balance" link), so a refund goes back through it too. */
  async addPayments(a: TenantAuth, id: string, payments: SalePaymentInput[], online?: { provider: string; paymentId: string | null }) {
    let changeCents = 0;
    let completeVisit: string | null = null;
    const out = await this.tx(a, async (tx) => {
      const s = await this.locked(tx, a.tenantId, id);
      if (s.status !== "open" && s.status !== "partially_paid")
        throw new ConflictException({
          code: "SALE_CLOSED",
          message: `This sale is ${s.status.replace("_", " ")}: it takes no more payments`,
        });
      const due = cents(s.total) - cents(s.paidTotal);
      const settled = settle(payments, due);
      changeCents = settled.changeCents;
      const pointsCents = settled.rows
        .filter((r) => r.method === "loyalty")
        .reduce((x, r) => x + r.cents, 0);
      const earlier = s.payments
        .filter((p) => p.method === "loyalty")
        .reduce((x, p) => x + cents(p.amount), 0);
      const points = pointsCents
        ? await pointsFor(tx, a.tenantId, s.clientId, pointsCents, cents(s.total), earlier)
        : 0;
      const walletCents = settled.rows
        .filter((r) => r.method === "wallet")
        .reduce((x, r) => x + r.cents, 0);
      if (walletCents)
        await checkWalletPayment(
          tx,
          a.tenantId,
          s.clientId,
          walletCents,
          s.saleItems.some((i) => i.itemType === "wallet"),
        );
      const giftCards = await checkGiftCardPayments(
        tx,
        a.tenantId,
        settled.rows,
        s.saleItems.some((i) => i.itemType === "gift_card"),
      );
      const paidCents = cents(s.paidTotal) + settled.rows.reduce((x, r) => x + r.cents, 0);
      const paid = paidCents >= cents(s.total);
      const t0 = Date.now();
      if (settled.rows.length)
        await tx.payment.createMany({
          data: settled.rows.map((r, i) => ({
            createdAt: new Date(t0 + i),
            tenantId: a.tenantId,
            saleId: s.id,
            method: r.method,
            amount: dec(r.cents),
            reference: r.reference,
            receivedBy: a.userId || null,
            ...(online ? { provider: online.provider, providerPaymentId: online.paymentId } : {}),
          })),
        });
      await tx.sale.update({
        where: { id: s.id },
        data: {
          paidTotal: dec(paidCents),
          status: paid ? "paid" : "partially_paid",
          ...(paid
            ? { closedAt: new Date(), invoiceNo: await this.invoiceNo(tx, a.tenantId) }
            : {}),
        },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "sale.pay",
        entity: "sale",
        entityId: s.id,
        ip: a.ip,
        diff: {
          payments: settled.rows.map((r) => ({ method: r.method, amount: fromCents(r.cents) })),
          paid,
        },
      });
      if (points) await spendPoints(tx, a.tenantId, s.clientId!, s.id, points, a.userId || null);
      if (walletCents)
        await spendWallet(tx, a.tenantId, s.clientId!, s.id, walletCents, a.userId || null);
      await spendGiftCards(tx, a.tenantId, s.id, giftCards);
      if (paid) {
        await settleCommissions(tx, a.tenantId, s.id, "sale");
        await settleLoyalty(tx, a.tenantId, s.id, "sale");
        await settleWallet(tx, a.tenantId, s.id, "sale");
        await settlePackages(tx, a.tenantId, s.id, "sale");
        await settleMemberships(tx, a.tenantId, s.id, "sale");
        await settleGiftCards(tx, a.tenantId, s.id, "sale");
        await settleStock(tx, a.tenantId, s.id, a.userId || null);
      }
      if (paid && s.appointmentId) {
        const appt = await tx.appointment.findFirst({
          where: { tenantId: a.tenantId, id: s.appointmentId, deletedAt: null },
          select: { status: true },
        });
        if (appt && COMPLETABLE.includes(appt.status)) completeVisit = s.appointmentId;
      }
      return presentSale(await tx.sale.findUniqueOrThrow({ where: { id: s.id }, include }));
    });
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: out.id });
    if (out.status === "paid") await this.ebill.onPaid(a.tenantId, out.id);
    const appointmentStatus = completeVisit
      ? await this.completeVisit(a, completeVisit)
      : undefined;
    return {
      ...out,
      change: fromCents(changeCents),
      ...(appointmentStatus ? { appointmentStatus } : {}),
    };
  }

  /**
   * Give money back on the sale's own payments, newest first; a payment taken through Stripe or Razorpay (a booking
   * deposit) last, and through the provider. Each row records the payment, the line (or none: the tip) and how many.
   */
  private async giveBack(
    tx: Tx,
    a: TenantAuth,
    s: SaleRow,
    parts: { itemId: string | null; qty: number; cents: number }[],
    reason: string,
    restock: boolean,
    skip: (p: SaleRow["payments"][number]) => boolean = () => false,
  ) {
    const pays = s.payments
      .filter((p) => p.status === "succeeded" && !skip(p))
      .map((p, i) => ({
        p,
        i,
        left: cents(p.amount) - p.refunds.reduce((x, r) => x + cents(r.amount), 0),
      }))
      .sort(
        (x, y) =>
          Number(Boolean(x.p.providerPaymentId)) - Number(Boolean(y.p.providerPaymentId)) ||
          y.i - x.i,
      );
    const rows: { paymentId: string; itemId: string | null; qty: number; cents: number }[] = [];
    for (const part of parts) {
      let need = part.cents;
      let first = true;
      for (const x of pays) {
        if (need <= 0) break;
        const take = Math.min(need, x.left);
        if (take <= 0) continue;
        rows.push({
          paymentId: x.p.id,
          itemId: part.itemId,
          qty: first ? part.qty : 0,
          cents: take,
        });
        x.left -= take;
        need -= take;
        first = false;
      }
      if (need > 0)
        throw new ConflictException({
          code: "NOTHING_TO_REFUND",
          message: "There's no money left on this sale to give back",
        });
    }
    // One call per provider payment, before anything is written: a refusal leaves the sale as it was.
    const providerRefund = new Map<string, string>();
    for (const x of pays) {
      const total = rows.filter((r) => r.paymentId === x.p.id).reduce((t, r) => t + r.cents, 0);
      if (!total || !x.p.provider || !x.p.providerPaymentId) continue;
      try {
        providerRefund.set(
          x.p.id,
          await this.payments.refundProviderPayment(
            tx,
            a.tenantId,
            x.p.provider,
            x.p.providerPaymentId,
            total,
          ),
        );
      } catch (err) {
        this.log.error(`Sale ${s.id}: ${x.p.provider} refund failed (${(err as Error).message})`);
        throw new BadGatewayException({
          code: "REFUND_FAILED",
          message: `${x.p.provider === "razorpay" ? "Razorpay" : "Stripe"} didn't give the ${fromCents(total)} back: nothing was refunded. Try again, or refund that part from its dashboard.`,
        });
      }
    }
    const t0 = Date.now();
    await tx.refund.createMany({
      data: rows.map((r, i) => ({
        createdAt: new Date(t0 + i),
        tenantId: a.tenantId,
        paymentId: r.paymentId,
        saleItemId: r.itemId,
        qty: r.qty,
        amount: dec(r.cents),
        reason,
        restock:
          restock &&
          r.itemId !== null &&
          s.saleItems.find((it) => it.id === r.itemId)?.itemType === "product",
        providerRefundId: providerRefund.get(r.paymentId) ?? null,
        createdBy: a.userId || null,
      })),
    });
    // A payment given back in full is marked refunded.
    for (const x of pays)
      if (x.left === 0 && rows.some((r) => r.paymentId === x.p.id))
        await tx.payment.update({ where: { id: x.p.id }, data: { status: "refunded" } });
    return rows;
  }

  /**
   * POST /sales/:id/refund: all that's left (no `items`), or some of the lines (and the tip). Only a fully paid sale;
   * once everything paid is given back, the sale is refunded. Line amounts are shared so that refunding a line one
   * piece at a time gives back exactly what was paid for it.
   */
  async refund(a: TenantAuth, id: string, d: SaleRefundInput) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.locked(tx, a.tenantId, id);
      if (s.status === "void")
        throw new ConflictException({
          code: "SALE_VOID",
          message: "This sale was voided: there's nothing to refund",
        });
      if (s.status === "refunded")
        throw new ConflictException({
          code: "NOTHING_TO_REFUND",
          message: "This sale was already refunded in full",
        });
      if (s.status !== "paid")
        throw new ConflictException({
          code: "SALE_NOT_PAID",
          message: "This sale isn't paid in full: take the rest of the payment, or void it",
        });
      const refunds = s.payments.flatMap((p) => p.refunds);
      const lineLeft = (itemId: string) => {
        const it = s.saleItems.find((x) => x.id === itemId)!;
        const rs = refunds.filter((r) => r.saleItemId === itemId);
        return {
          it,
          qty: Number(it.qty),
          doneQty: rs.reduce((x, r) => x + r.qty, 0),
          doneCents: rs.reduce((x, r) => x + cents(r.amount), 0),
        };
      };
      const tipLeft =
        cents(s.tipTotal) -
        refunds.filter((r) => r.saleItemId === null).reduce((x, r) => x + cents(r.amount), 0);
      const wanted = d.items
        ? d.items.map((w, i) => {
            if (!s.saleItems.some((x) => x.id === w.itemId))
              throw notFound("Sale line", `items.${i}.itemId`);
            const l = lineLeft(w.itemId);
            const left = l.qty - l.doneQty;
            if (w.qty > left)
              throw invalid(
                left ? `Only ${left} left to refund` : "Already refunded",
                `items.${i}.qty`,
              );
            return { itemId: w.itemId, qty: w.qty };
          })
        : s.saleItems
            .map((it) => ({ itemId: it.id, qty: Number(it.qty) - lineLeft(it.id).doneQty }))
            .filter((w) => w.qty > 0);
      const parts = wanted
        .map((w) => {
          const l = lineLeft(w.itemId);
          const total = cents(l.it.total);
          const upTo =
            l.doneQty + w.qty === l.qty ? total : Math.round((total * (l.doneQty + w.qty)) / l.qty);
          return { itemId: w.itemId as string | null, qty: w.qty, cents: upTo - l.doneCents };
        })
        .filter((p) => p.cents > 0 || p.qty > 0);
      if ((!d.items || d.tip) && tipLeft > 0) parts.push({ itemId: null, qty: 0, cents: tipLeft });
      const money_ = parts.filter((p) => p.cents > 0);
      if (!money_.length)
        throw new ConflictException({
          code: "NOTHING_TO_REFUND",
          message: "Nothing left to give back on this sale",
        });
      const rows = await this.giveBack(tx, a, s, money_, d.reason, d.restock);
      const refundedNow = rows.reduce((x, r) => x + r.cents, 0);
      const refundedAll = refunds.reduce((x, r) => x + cents(r.amount), 0) + refundedNow;
      const full = refundedAll >= cents(s.paidTotal);
      if (full) await tx.sale.update({ where: { id: s.id }, data: { status: "refunded" } });
      // Money back takes back that share of the stylists' commission.
      await settleCommissions(tx, a.tenantId, s.id, "refund");
      await settleLoyalty(tx, a.tenantId, s.id, "refund");
      await settleWallet(tx, a.tenantId, s.id, "refund");
      await settlePackages(tx, a.tenantId, s.id, "refund");
      await settleMemberships(tx, a.tenantId, s.id, "refund");
      await settleGiftCards(tx, a.tenantId, s.id, "refund");
      await settleStock(tx, a.tenantId, s.id, a.userId || null);
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "sale.refund",
        entity: "sale",
        entityId: s.id,
        ip: a.ip,
        diff: {
          amount: fromCents(refundedNow),
          reason: d.reason,
          restock: d.restock,
          full,
          lines: parts
            .filter((p) => p.itemId)
            .map((p) => ({
              name: s.saleItems.find((x) => x.id === p.itemId)!.name,
              qty: p.qty,
              amount: fromCents(p.cents),
            })),
          ...(parts.some((p) => !p.itemId)
            ? { tip: fromCents(parts.find((p) => !p.itemId)!.cents) }
            : {}),
        },
      });
      return {
        ...presentSale(await tx.sale.findUniqueOrThrow({ where: { id: s.id }, include })),
        refunded: fromCents(refundedNow),
      };
    });
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: out.id });
    return out;
  }

  /**
   * POST /sales/:id/void: a sale rung up by mistake. The till's payments are given back (as refunds, so the drawer
   * still adds up); a booking deposit taken online stays with the booking, which can then be checked out again. The
   * invoice number is kept (the series stays gap-free) and shows as void.
   */
  async void(a: TenantAuth, id: string, reason: string) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.locked(tx, a.tenantId, id);
      if (s.status === "void")
        throw new ConflictException({ code: "SALE_VOID", message: "This sale is already void" });
      if (s.status === "refunded" || s.payments.some((p) => p.refunds.length))
        throw new ConflictException({
          code: "HAS_REFUNDS",
          message: "Money was already given back on this sale: refund the rest instead",
        });
      const deposit = (p: SaleRow["payments"][number]) =>
        Boolean(s.appointmentId && p.providerPaymentId && p.reference === "Booking deposit");
      const till = s.payments.filter((p) => !deposit(p) && p.status === "succeeded");
      const back = till.reduce((x, p) => x + cents(p.amount), 0);
      if (back > 0)
        await this.giveBack(
          tx,
          a,
          s,
          [{ itemId: null, qty: 0, cents: back }],
          `Void: ${reason}`,
          false,
          deposit,
        );
      await tx.sale.update({
        where: { id: s.id },
        data: { status: "void", closedAt: s.closedAt ?? new Date() },
      });
      await settleCommissions(tx, a.tenantId, s.id, "void");
      await settleLoyalty(tx, a.tenantId, s.id, "void");
      await settleWallet(tx, a.tenantId, s.id, "void");
      await settlePackages(tx, a.tenantId, s.id, "void");
      await settleMemberships(tx, a.tenantId, s.id, "void");
      await settleGiftCards(tx, a.tenantId, s.id, "void");
      await settleStock(tx, a.tenantId, s.id, a.userId || null);
      // The coupon's use is given back (a sale rung up by mistake didn't use it).
      if (s.couponId)
        await tx.$executeRaw`UPDATE coupons SET used_count = GREATEST(used_count - 1, 0), updated_at = now() WHERE tenant_id = ${a.tenantId}::uuid AND id = ${s.couponId}::uuid`;
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "sale.void",
        entity: "sale",
        entityId: s.id,
        ip: a.ip,
        diff: { reason, from: s.status, invoiceNo: s.invoiceNo, givenBack: fromCents(back) },
      });
      return presentSale(await tx.sale.findUniqueOrThrow({ where: { id: s.id }, include }));
    });
    this.realtime.toTenant(a.tenantId, "sales.changed", { id: out.id });
    return out;
  }

  /** A sale as the API shows it, inside a transaction the caller holds (receipts); null when there is none. */
  async view(tx: Tx, tenantId: string, id: string): Promise<SaleView | null> {
    const s = await tx.sale.findFirst({ where: { tenantId, id, deletedAt: null }, include });
    return s ? presentSale(s) : null;
  }

  /** GET /sales/:id */
  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const s = await tx.sale.findFirst({
        where: { tenantId: a.tenantId, id, deletedAt: null },
        include,
      });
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
      const tz = (
        await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } })
      ).timezone;
      const dayStart = (date: string) =>
        new Date(localToInstant(date, 0, tz) ?? Date.parse(`${date}T00:00:00Z`));
      const nextDay = (date: string) =>
        new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      let cursor: { createdAt: Date; id: string } | null = null;
      if (f.before) {
        const c = await tx.sale.findFirst({
          where: { tenantId: a.tenantId, id: f.before },
          select: { createdAt: true, id: true },
        });
        if (!c) throw invalid("Not a sale of this salon", "before");
        cursor = c;
      }
      const q = f.q?.trim();
      const and: Prisma.SaleWhereInput[] = [];
      if (f.from || f.to)
        and.push({
          createdAt: {
            ...(f.from ? { gte: dayStart(f.from) } : {}),
            ...(f.to ? { lt: dayStart(nextDay(f.to)) } : {}),
          },
        });
      if (q)
        and.push({
          OR: [
            { invoiceNo: { contains: q, mode: "insensitive" } },
            {
              client: {
                OR: [
                  { firstName: { contains: q, mode: "insensitive" } },
                  { lastName: { contains: q, mode: "insensitive" } },
                ],
              },
            },
            {
              saleItems: { some: { name: { contains: q, mode: "insensitive" }, deletedAt: null } },
            },
          ],
        });
      if (cursor)
        and.push({
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        });
      const where: Prisma.SaleWhereInput = {
        tenantId: a.tenantId,
        deletedAt: null,
        ...(f.clientId ? { clientId: f.clientId } : {}),
        ...(f.status ? { status: f.status } : {}),
        AND: and,
      };
      const rows = await tx.sale.findMany({
        where,
        include,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: f.limit + 1,
      });
      const page = rows.slice(0, f.limit);
      return {
        data: page.map(presentSale),
        next: rows.length > f.limit ? page[page.length - 1]!.id : null,
      };
    });
  }
}
