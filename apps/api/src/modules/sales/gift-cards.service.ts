// Gift cards (PLAN.md §2G "gift cards", §5.7 gift_cards, Phase 8). The till sells a gift card as a line with its face
// value (no tax now: tax is charged on what the card later pays for; no discount). Once the sale is paid the card
// exists with its own code, and the line's name carries the code, so the receipt shows it. The card pays at the till
// like any other way of paying, by its code; each payment points at the card. Its balance is always the face value less
// what it paid plus what was given back on those payments (recounted, so a refund or void puts it back). A card is given
// back (refund or void of its line) only while unused. Cards don't expire (decision in PLAN.md's review log #32).
import { randomInt } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { fromCents, toCents } from "@salon/domain";
import { GIFT_CODE_ALPHABET, type GiftCardListQuery, normalizeGiftCode } from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";

type Reason = "sale" | "refund" | "void";
const cents = (d: Prisma.Decimal | string) => toCents(new Prisma.Decimal(d).toFixed(2));
const dec = (c: number) => new Prisma.Decimal(fromCents(c));
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const notFound = (field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: "No gift card with this code", ...(field ? { fields: { [field]: ["No gift card with this code"] } } : {}) });

/** The name a gift card line is kept under; once the card exists, its code follows. */
export const GIFT_CARD_LINE = "Gift card";

/** A new code: 12 characters from the readable alphabet, in groups of 4. */
function newCode() {
  const c = Array.from({ length: 12 }, () => GIFT_CODE_ALPHABET[randomInt(GIFT_CODE_ALPHABET.length)]).join("");
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
}

const lockCard = (tx: Tx, tenantId: string, id: string) => tx.$queryRaw`SELECT id FROM gift_cards WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;

/** Face value less what the card paid, plus what was given back on those payments; written to the card. */
export async function recountGiftCard(tx: Tx, tenantId: string, id: string): Promise<number> {
  const card = await tx.giftCard.findFirstOrThrow({ where: { tenantId, id } });
  const pays = await tx.payment.findMany({
    where: { tenantId, giftCardId: id, deletedAt: null },
    select: { amount: true, refunds: { where: { deletedAt: null }, select: { amount: true } } },
  });
  const spent = pays.reduce((a, p) => a + cents(p.amount) - p.refunds.reduce((x, r) => x + cents(r.amount), 0), 0);
  const balance = Math.max(0, cents(card.initialAmount) - spent);
  if (balance !== cents(card.balance)) await tx.giftCard.update({ where: { id }, data: { balance: dec(balance) } });
  return balance;
}

/**
 * Check the gift card payments of a sale before anything is written (locks the cards): each needs a code of a card of
 * this salon that isn't refunded and holds enough (two payments on one card together). Returns code → card id.
 */
export async function checkGiftCardPayments(tx: Tx, tenantId: string, rows: { method: string; cents: number; reference: string | null }[], sellsGiftCard: boolean) {
  const cards = new Map<string, string>();
  const want = new Map<string, number>();
  for (const r of rows.filter((x) => x.method === "gift_card")) {
    if (sellsGiftCard) throw invalid("A gift card can't pay for a gift card", "payments");
    const code = normalizeGiftCode(r.reference);
    if (!code) throw invalid("Enter the gift card's code (12 letters and digits)", "payments");
    want.set(code, (want.get(code) ?? 0) + r.cents);
  }
  for (const [code, c] of want) {
    const card = await tx.giftCard.findFirst({ where: { tenantId, code } });
    if (!card) throw notFound("payments");
    if (card.deletedAt) throw invalid(`Gift card ${code} was refunded`, "payments");
    await lockCard(tx, tenantId, card.id);
    const has = await recountGiftCard(tx, tenantId, card.id);
    if (c > has) throw invalid(has > 0 ? `Gift card ${code} holds ${fromCents(has)}` : `Gift card ${code} is used up`, "payments");
    cards.set(code, card.id);
  }
  return cards;
}

/** After a sale's payments are written: point its gift card payments at their cards and take the amounts off. */
export async function spendGiftCards(tx: Tx, tenantId: string, saleId: string, cards: Map<string, string>) {
  if (!cards.size) return;
  const pays = await tx.payment.findMany({ where: { tenantId, saleId, method: "gift_card", giftCardId: null, deletedAt: null }, select: { id: true, reference: true } });
  for (const p of pays) {
    const id = cards.get(normalizeGiftCode(p.reference) ?? "");
    if (id) await tx.payment.update({ where: { id: p.id }, data: { giftCardId: id, reference: normalizeGiftCode(p.reference) } });
  }
  for (const id of new Set(cards.values())) await recountGiftCard(tx, tenantId, id);
}

const usedError = (code: string) =>
  new ConflictException({ code: "GIFT_CARD_USED", message: `Gift card ${code} has already paid for something: it can't be given back.` });

/**
 * Bring a sale's gift cards in line with the sale, inside the transaction that changed it: once it's paid (`sale`)
 * each gift card line becomes a card (its code added to the line's name); a refund or void of a line gives its card
 * back (refused once the card has paid for anything); a refund or void of a gift card payment puts it back on the card.
 * Safe to call again.
 */
export async function settleGiftCards(tx: Tx, tenantId: string, saleId: string, reason: Reason): Promise<void> {
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    include: {
      saleItems: { where: { deletedAt: null, itemType: "gift_card" }, select: { id: true, total: true } },
      payments: { where: { deletedAt: null }, include: { refunds: { where: { deletedAt: null }, select: { saleItemId: true, amount: true } } } },
    },
  });
  if (!sale) return;
  // Cards this sale paid with: recounted (a refund or void puts the money back on them).
  for (const id of new Set(sale.payments.map((p) => p.giftCardId).filter((x): x is string => Boolean(x)))) await recountGiftCard(tx, tenantId, id);

  for (const line of sale.saleItems) {
    const card = await tx.giftCard.findFirst({ where: { tenantId, saleItemId: line.id } });
    if (reason === "sale") {
      if (sale.status !== "paid" || card) continue;
      let code = newCode();
      while (await tx.giftCard.findFirst({ where: { tenantId, code }, select: { id: true } })) code = newCode();
      await tx.giftCard.create({ data: { tenantId, code, initialAmount: line.total, balance: line.total, clientId: sale.clientId, saleId: sale.id, saleItemId: line.id } });
      await tx.saleItem.update({ where: { id: line.id }, data: { name: `${GIFT_CARD_LINE} ${code}` } });
      continue;
    }
    if (!card || card.deletedAt) continue;
    const refunded = sale.status === "void" || sale.payments.flatMap((p) => p.refunds).some((r) => r.saleItemId === line.id);
    if (!refunded) continue;
    await lockCard(tx, tenantId, card.id);
    if ((await recountGiftCard(tx, tenantId, card.id)) < cents(card.initialAmount)) throw usedError(card.code);
    await tx.giftCard.update({ where: { id: card.id }, data: { deletedAt: new Date() } });
  }
}

type CardRow = Prisma.GiftCardGetPayload<{ include: { client: { select: { id: true; firstName: true; lastName: true } }; sale: { select: { invoiceNo: true } } } }>;
const statusOf = (c: { deletedAt: Date | null; balance: Prisma.Decimal }) => (c.deletedAt ? "refunded" : cents(c.balance) <= 0 ? "used_up" : "active");
const present = (c: CardRow) => ({
  id: c.id,
  code: c.code,
  initialAmount: new Prisma.Decimal(c.initialAmount).toFixed(2),
  balance: c.deletedAt ? "0.00" : new Prisma.Decimal(c.balance).toFixed(2),
  status: statusOf(c),
  /** Who bought it (when the sale had a client). */
  client: c.client ? { id: c.client.id, name: [c.client.firstName, c.client.lastName].filter(Boolean).join(" ") } : null,
  saleId: c.saleId,
  invoiceNo: c.sale?.invoiceNo ?? null,
  createdAt: c.createdAt.toISOString(),
});
const include = { client: { select: { id: true, firstName: true, lastName: true } }, sale: { select: { invoiceNo: true } } } as const;

@Injectable()
export class GiftCardsService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** GET /gift-cards: newest first; by code or buyer, or by status. */
  list(a: TenantAuth, f: GiftCardListQuery) {
    return this.tx(a, async (tx) => {
      const q = f.q?.trim();
      const code = q ? q.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
      const where: Prisma.GiftCardWhereInput = {
        tenantId: a.tenantId,
        ...(f.status === "refunded" ? { deletedAt: { not: null } } : f.status ? { deletedAt: null, balance: f.status === "used_up" ? { lte: 0 } : { gt: 0 } } : {}),
        ...(q
          ? {
              OR: [
                // A code typed without its dashes ("ABCDEF") as kept ("ABCD-EF").
                ...(code.length >= 4 ? [{ code: { contains: code.slice(0, 12).match(/.{1,4}/g)!.join("-") } }] : []),
                { client: { OR: [{ firstName: { contains: q, mode: "insensitive" as const } }, { lastName: { contains: q, mode: "insensitive" as const } }] } },
              ],
            }
          : {}),
      };
      const rows = await tx.giftCard.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200, include });
      return { data: rows.map(present) };
    });
  }

  /**
   * GET /gift-cards/:code: the card a code is for, with every payment it made and what was given back. The front desk
   * checks a balance before taking it; a mistyped code is a 404 like any other.
   */
  byCode(a: TenantAuth, raw: string) {
    return this.tx(a, async (tx) => {
      const code = normalizeGiftCode(raw);
      const card = code ? await tx.giftCard.findFirst({ where: { tenantId: a.tenantId, code }, include }) : null;
      if (!card) throw notFound();
      const pays = await tx.payment.findMany({
        where: { tenantId: a.tenantId, giftCardId: card.id, deletedAt: null },
        orderBy: { createdAt: "desc" },
        include: { sale: { select: { id: true, invoiceNo: true } }, refunds: { where: { deletedAt: null }, select: { amount: true } } },
      });
      return {
        ...present(card),
        uses: pays.map((p) => ({
          saleId: p.sale.id,
          invoiceNo: p.sale.invoiceNo,
          amount: new Prisma.Decimal(p.amount).toFixed(2),
          givenBack: fromCents(p.refunds.reduce((x, r) => x + cents(r.amount), 0)),
          at: p.createdAt.toISOString(),
        })),
      };
    });
  }
}
