// Loyalty points (PLAN.md §2G "Loyalty points", §3 "sales paid → … loyalty rows", Phase 8). A salon turns it on in
// Settings → Loyalty: a client earns points for what they spend (before tax, after discounts, not on what they paid
// with points) and spends them at the till as a way to pay, each point worth a set amount. Every change is a ledger
// row (earned on a sale, taken back by a refund or a void, spent, given back when that payment is refunded, adjusted
// by hand with a note) and moves the client's balance in the same transaction. Rows are only ever added.
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { fromCents, toCents } from "@salon/domain";
import { LOYALTY_DEFAULTS, type LoyaltyAdjustInput, type LoyaltySettings, loyaltySettingsSchema } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

type Reason = "sale" | "refund" | "void";
const cents = (d: Prisma.Decimal | string) => toCents(new Prisma.Decimal(d).toFixed(2));
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

/** The salon's loyalty settings; anything never saved (or no longer valid) is the default. */
export async function loyaltySettings(tx: Tx, tenantId: string): Promise<LoyaltySettings> {
  const s = await tx.tenantSettings.findFirst({ where: { tenantId }, select: { loyalty: true } });
  const parsed = loyaltySettingsSchema.safeParse({ ...LOYALTY_DEFAULTS, ...((s?.loyalty as object | null) ?? {}) });
  return parsed.success ? parsed.data : LOYALTY_DEFAULTS;
}

/** Write a ledger row and move the client's balance with it. */
async function post(tx: Tx, tenantId: string, clientId: string, points: number, reason: string, ref: { saleId?: string; note?: string; userId?: string | null }) {
  if (!points) return;
  await tx.loyaltyEntry.create({
    data: { tenantId, clientId, points, reason, refType: ref.saleId ? "sale" : null, refId: ref.saleId ?? null, note: ref.note ?? null, createdBy: ref.userId || null },
  });
  await tx.client.update({ where: { id: clientId }, data: { loyaltyPoints: { increment: points } } });
}

const lockClient = (tx: Tx, tenantId: string, clientId: string) => tx.$queryRaw`SELECT id FROM clients WHERE tenant_id = ${tenantId}::uuid AND id = ${clientId}::uuid FOR UPDATE`;

/**
 * Check paying `newCents` with points on a sale of `totalCents` for this client (`earlierCents` already paid with
 * points on it), and say how many points that is. Throws a validation error on `payments` otherwise. Locks the client.
 */
export async function pointsFor(tx: Tx, tenantId: string, clientId: string | null, newCents: number, totalCents: number, earlierCents = 0): Promise<number> {
  if (!clientId) throw invalid("Choose the client first: points are theirs", "payments");
  const s = await loyaltySettings(tx, tenantId);
  if (!s.enabled) throw invalid("Loyalty points are off (Settings → Loyalty)", "payments");
  const worth = toCents(s.pointValue);
  if (newCents % worth !== 0) throw invalid(`Points pay in steps of ${fromCents(worth)} (one point each)`, "payments");
  const points = newCents / worth;
  if (points < s.minRedeem) throw invalid(`At least ${s.minRedeem} points at a time`, "payments");
  if ((earlierCents + newCents) * 100 > totalCents * s.maxRedeemPct) throw invalid(`Points can pay at most ${s.maxRedeemPct} % of a sale`, "payments");
  await lockClient(tx, tenantId, clientId);
  const c = await tx.client.findFirstOrThrow({ where: { tenantId, id: clientId }, select: { loyaltyPoints: true } });
  if (points > c.loyaltyPoints) throw invalid(`The client has ${Math.max(c.loyaltyPoints, 0)} points`, "payments");
  return points;
}

/** The points spent on a sale (after its payments are written). */
export async function spendPoints(tx: Tx, tenantId: string, clientId: string, saleId: string, points: number, userId: string | null) {
  await post(tx, tenantId, clientId, -points, "redeem", { saleId, userId });
}

/**
 * Bring a sale's loyalty rows in line with the sale, inside the transaction that changed it: on its being paid
 * (`sale`: it earns), after a refund (`refund`) or a void (`void`): that share of what it earned is taken back, and
 * points it was paid with that were given back return to the client. Safe to call again: it only adds what's missing.
 */
export async function settleLoyalty(tx: Tx, tenantId: string, saleId: string, reason: Reason): Promise<void> {
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    include: {
      // Wallet top-ups are credit for later: points come when the credit is spent.
      saleItems: { where: { deletedAt: null, itemType: { notIn: ["wallet", "gift_card"] } }, select: { id: true, qty: true, total: true, tax: true } },
      payments: { where: { deletedAt: null }, include: { refunds: { where: { deletedAt: null }, select: { saleItemId: true, qty: true, amount: true } } } },
    },
  });
  if (!sale?.clientId) return;
  const rows = await tx.loyaltyEntry.findMany({ where: { tenantId, refType: "sale", refId: saleId }, select: { points: true, reason: true } });
  const sum = (...rs: string[]) => rows.filter((r) => rs.includes(r.reason)).reduce((a, r) => a + r.points, 0);
  const viaPoints = sale.payments.filter((p) => p.method === "loyalty");
  if (!rows.length && !(reason === "sale" && sale.status === "paid")) return;
  await lockClient(tx, tenantId, sale.clientId);

  // Points it was paid with, given back with the money: the same share of the points spent.
  const spent = -sum("redeem");
  const paidCents = viaPoints.reduce((a, p) => a + cents(p.amount), 0);
  const backCents = viaPoints.flatMap((p) => p.refunds).reduce((a, r) => a + cents(r.amount), 0);
  if (spent > 0 && paidCents > 0) {
    const due = Math.round((spent * backCents) / paidCents) - sum("redeem_back");
    await post(tx, tenantId, sale.clientId, due, "redeem_back", { saleId });
  }

  // Earned once, when paid: on the lines before tax, less what points paid for.
  const fullBase = sale.saleItems.reduce((a, it) => a + cents(it.total) - cents(it.tax), 0);
  let earned = sum("earn");
  if (reason === "sale" && sale.status === "paid" && !rows.some((r) => r.reason === "earn")) {
    const s = await loyaltySettings(tx, tenantId);
    if (!s.enabled) return;
    earned = Math.floor((Math.max(0, fullBase - paidCents) / 100) * Number(s.earnPerUnit) + 1e-9);
    await post(tx, tenantId, sale.clientId, earned, "earn", { saleId });
    return;
  }
  if (earned <= 0) return;
  // What's left of the sale keeps its share; a void keeps nothing.
  const refundedQty = new Map<string, number>();
  for (const r of sale.payments.flatMap((p) => p.refunds)) if (r.saleItemId) refundedQty.set(r.saleItemId, (refundedQty.get(r.saleItemId) ?? 0) + r.qty);
  const leftBase = sale.saleItems.reduce((a, it) => a + ((cents(it.total) - cents(it.tax)) * Math.max(0, Number(it.qty) - (refundedQty.get(it.id) ?? 0))) / Number(it.qty), 0);
  const keep = sale.status === "void" || fullBase <= 0 ? 0 : Math.floor((earned * leftBase) / fullBase + 1e-9);
  const now = earned + sum("refund", "void");
  await post(tx, tenantId, sale.clientId, keep - now, sale.status === "void" ? "void" : "refund", { saleId });
}

const SETTINGS_AREA = "loyalty";

@Injectable()
export class LoyaltyService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** GET /loyalty-settings */
  settings(a: TenantAuth) {
    return this.tx(a, (tx) => loyaltySettings(tx, a.tenantId));
  }

  /** PUT /loyalty-settings */
  async save(a: TenantAuth, d: LoyaltySettings) {
    const out = await this.tx(a, async (tx) => {
      const s = await tx.tenantSettings.upsert({
        where: { tenantId: a.tenantId },
        create: { tenantId: a.tenantId, loyalty: d as unknown as Prisma.InputJsonValue },
        update: { loyalty: d as unknown as Prisma.InputJsonValue },
        select: { id: true },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "loyalty_settings.update", entity: SETTINGS_AREA, entityId: s.id, diff: d as unknown as Prisma.InputJsonValue, ip: a.ip });
      return d;
    });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: SETTINGS_AREA });
    return out;
  }

  private async client(tx: Tx, tenantId: string, id: string) {
    const c = await tx.client.findFirst({ where: { tenantId, id, deletedAt: null }, select: { id: true, loyaltyPoints: true } });
    if (!c) throw new NotFoundException({ code: "NOT_FOUND", message: "Client not found" });
    return c;
  }

  /** GET /clients/:id/loyalty: the balance, what it's worth at the till, and the newest 100 rows behind it. */
  history(a: TenantAuth, clientId: string) {
    return this.tx(a, async (tx) => {
      const c = await this.client(tx, a.tenantId, clientId);
      const s = await loyaltySettings(tx, a.tenantId);
      const rows = await tx.loyaltyEntry.findMany({
        where: { tenantId: a.tenantId, clientId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        include: { createdByRel: { select: { name: true } } },
      });
      const saleIds = [...new Set(rows.filter((r) => r.refType === "sale" && r.refId).map((r) => r.refId!))];
      const invoices = new Map((await tx.sale.findMany({ where: { tenantId: a.tenantId, id: { in: saleIds } }, select: { id: true, invoiceNo: true } })).map((x) => [x.id, x.invoiceNo]));
      return {
        balance: c.loyaltyPoints,
        worth: fromCents(Math.max(0, c.loyaltyPoints) * toCents(s.pointValue)),
        enabled: s.enabled,
        data: rows.map((r) => ({
          id: r.id,
          points: r.points,
          reason: r.reason,
          saleId: r.refType === "sale" ? r.refId : null,
          invoiceNo: r.refType === "sale" && r.refId ? (invoices.get(r.refId) ?? null) : null,
          note: r.note,
          by: r.createdByRel?.name ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  /** POST /clients/:id/loyalty: points given or taken off by hand, with why. A balance can't go below 0 this way. */
  async adjust(a: TenantAuth, clientId: string, d: LoyaltyAdjustInput) {
    const out = await this.tx(a, async (tx) => {
      await lockClient(tx, a.tenantId, clientId);
      const c = await this.client(tx, a.tenantId, clientId);
      if (c.loyaltyPoints + d.points < 0)
        throw new ConflictException({ code: "NOT_ENOUGH_POINTS", message: `The client has ${Math.max(c.loyaltyPoints, 0)} points`, fields: { points: [`At most ${Math.max(c.loyaltyPoints, 0)} can be taken off`] } });
      await post(tx, a.tenantId, clientId, d.points, "adjust", { note: d.note, userId: a.userId });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "loyalty.adjust", entity: "client", entityId: clientId, diff: { points: d.points, note: d.note }, ip: a.ip });
      return { balance: c.loyaltyPoints + d.points };
    });
    this.realtime.toTenant(a.tenantId, "clients.changed", { id: clientId });
    return out;
  }
}
