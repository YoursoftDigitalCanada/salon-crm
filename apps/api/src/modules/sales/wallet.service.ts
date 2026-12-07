// Client wallet (PLAN.md §2G "client wallet/credit", §5.7 wallet_ledger, Phase 8). Credit a client holds at the salon:
// bought at the till as a "Wallet top-up" line (credit when the sale is paid), given or taken off by hand with a note,
// spent as a way to pay, and given back when that payment is refunded. Refunding or voiding a top-up takes its credit
// back, and is refused if the credit has already been spent. Every change is a ledger row and moves the client's
// balance in the same transaction; the balance never goes below zero (a database check holds it).
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { fromCents, toCents } from "@salon/domain";
import type { WalletAdjustInput } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

type Reason = "sale" | "refund" | "void";
const cents = (d: Prisma.Decimal | string) => toCents(new Prisma.Decimal(d).toFixed(2));
const dec = (c: number) => new Prisma.Decimal(fromCents(c));
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

const lockClient = (tx: Tx, tenantId: string, clientId: string) => tx.$queryRaw`SELECT id FROM clients WHERE tenant_id = ${tenantId}::uuid AND id = ${clientId}::uuid FOR UPDATE`;
const balanceOf = async (tx: Tx, tenantId: string, clientId: string) =>
  cents((await tx.client.findFirstOrThrow({ where: { tenantId, id: clientId }, select: { walletBalance: true } })).walletBalance);

/** Write a ledger row and move the client's balance with it. */
async function post(tx: Tx, tenantId: string, clientId: string, amountCents: number, reason: string, ref: { saleId?: string; note?: string; userId?: string | null }) {
  if (!amountCents) return;
  await tx.walletEntry.create({
    data: { tenantId, clientId, amount: dec(amountCents), reason, refType: ref.saleId ? "sale" : null, refId: ref.saleId ?? null, note: ref.note ?? null, createdBy: ref.userId || null },
  });
  await tx.client.update({ where: { id: clientId }, data: { walletBalance: { increment: dec(amountCents) } } });
}

/**
 * Check paying `amountCents` from the client's wallet (locks the client). Throws a validation error on `payments`:
 * no client, a sale that tops the wallet up, or more than the client holds.
 */
export async function checkWalletPayment(tx: Tx, tenantId: string, clientId: string | null, amountCents: number, topsUp: boolean): Promise<void> {
  if (!clientId) throw invalid("Choose the client first: the credit is theirs", "payments");
  if (topsUp) throw invalid("Wallet credit can't pay for a wallet top-up", "payments");
  await lockClient(tx, tenantId, clientId);
  const has = await balanceOf(tx, tenantId, clientId);
  if (amountCents > has) throw invalid(`The client has ${fromCents(has)} in their wallet`, "payments");
}

/** The credit spent on a sale (after its payments are written). */
export async function spendWallet(tx: Tx, tenantId: string, clientId: string, saleId: string, amountCents: number, userId: string | null) {
  await post(tx, tenantId, clientId, -amountCents, "spend", { saleId, userId });
}

const spentError = (spent: number) =>
  new ConflictException({
    code: "WALLET_SPENT",
    message: `${fromCents(spent)} of this wallet credit was already spent: it can't be given back. Give back the rest by hand (the client's wallet) or as another refund.`,
  });

/**
 * Bring a sale's wallet rows in line with the sale, inside the transaction that changed it: once it's paid (`sale`)
 * its top-up lines become credit; after a refund (`refund`) or a void (`void`) refunded wallet payments go back on the
 * wallet and refunded top-ups come off it (refused when the credit has been spent). Safe to call again.
 */
export async function settleWallet(tx: Tx, tenantId: string, saleId: string, reason: Reason): Promise<void> {
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    include: {
      saleItems: { where: { deletedAt: null, itemType: "wallet" }, select: { id: true, total: true } },
      payments: { where: { deletedAt: null }, include: { refunds: { where: { deletedAt: null }, select: { saleItemId: true, amount: true } } } },
    },
  });
  if (!sale?.clientId) return;
  const viaWallet = sale.payments.filter((p) => p.method === "wallet");
  if (!sale.saleItems.length && !viaWallet.length) return;
  const rows = await tx.walletEntry.findMany({ where: { tenantId, refType: "sale", refId: saleId }, select: { amount: true, reason: true } });
  const sum = (r: string) => rows.filter((x) => x.reason === r).reduce((a, x) => a + cents(x.amount), 0);
  await lockClient(tx, tenantId, sale.clientId);

  // Wallet payments given back with the money: back on the wallet.
  const back = viaWallet.flatMap((p) => p.refunds).reduce((a, r) => a + cents(r.amount), 0);
  await post(tx, tenantId, sale.clientId, back - sum("spend_back"), "spend_back", { saleId });

  // Top-ups: credit once paid; what's given back of them comes off again.
  const credit = sale.saleItems.reduce((a, i) => a + cents(i.total), 0);
  if (!credit) return;
  const toppedUp = sum("top_up");
  if (!toppedUp) {
    if (reason === "sale" && sale.status === "paid") await post(tx, tenantId, sale.clientId, credit, "top_up", { saleId });
    return;
  }
  const lineIds = new Set(sale.saleItems.map((i) => i.id));
  const refunded = sale.payments.flatMap((p) => p.refunds).filter((r) => r.saleItemId && lineIds.has(r.saleItemId)).reduce((a, r) => a + cents(r.amount), 0);
  const takeBack = (sale.status === "void" ? toppedUp : Math.min(refunded, toppedUp)) + sum("top_up_back");
  if (takeBack <= 0) return;
  const has = await balanceOf(tx, tenantId, sale.clientId);
  if (takeBack > has) throw spentError(takeBack - has);
  await post(tx, tenantId, sale.clientId, -takeBack, "top_up_back", { saleId });
}

@Injectable()
export class WalletService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private async client(tx: Tx, tenantId: string, id: string) {
    const c = await tx.client.findFirst({ where: { tenantId, id, deletedAt: null }, select: { id: true } });
    if (!c) throw new NotFoundException({ code: "NOT_FOUND", message: "Client not found" });
    return c;
  }

  /** GET /clients/:id/wallet: the balance and the newest 100 rows behind it. */
  history(a: TenantAuth, clientId: string) {
    return this.tx(a, async (tx) => {
      await this.client(tx, a.tenantId, clientId);
      const balance = await balanceOf(tx, a.tenantId, clientId);
      const rows = await tx.walletEntry.findMany({
        where: { tenantId: a.tenantId, clientId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        include: { createdByRel: { select: { name: true } } },
      });
      const saleIds = [...new Set(rows.filter((r) => r.refType === "sale" && r.refId).map((r) => r.refId!))];
      const invoices = new Map((await tx.sale.findMany({ where: { tenantId: a.tenantId, id: { in: saleIds } }, select: { id: true, invoiceNo: true } })).map((x) => [x.id, x.invoiceNo]));
      return {
        balance: fromCents(balance),
        data: rows.map((r) => ({
          id: r.id,
          amount: new Prisma.Decimal(r.amount).toFixed(2),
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

  /** POST /clients/:id/wallet: credit given or taken off by hand, with why. Never below 0. */
  async adjust(a: TenantAuth, clientId: string, d: WalletAdjustInput) {
    const out = await this.tx(a, async (tx) => {
      await this.client(tx, a.tenantId, clientId);
      await lockClient(tx, a.tenantId, clientId);
      const has = await balanceOf(tx, a.tenantId, clientId);
      const change = toCents(d.amount.replace("-", "")) * (d.amount.startsWith("-") ? -1 : 1);
      if (has + change < 0)
        throw new ConflictException({ code: "NOT_ENOUGH_CREDIT", message: `The client has ${fromCents(has)} in their wallet`, fields: { amount: [`At most ${fromCents(has)} can be taken off`] } });
      await post(tx, a.tenantId, clientId, change, "adjust", { note: d.note, userId: a.userId });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "wallet.adjust", entity: "client", entityId: clientId, diff: { amount: fromCents(change), note: d.note }, ip: a.ip });
      return { balance: fromCents(has + change) };
    });
    this.realtime.toTenant(a.tenantId, "clients.changed", { id: clientId });
    return out;
  }
}
