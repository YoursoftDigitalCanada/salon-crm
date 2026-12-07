// The stock ledger (PLAN.md §2H "Stock movements ledger", §5.8, §5.12): every change of stock is a row in
// `stock_movements`; the database trigger keeps `stock_levels` (per product and branch) in step with it. Nothing writes
// `stock_levels` directly.
import { Prisma, type StockReason, type Tx } from "@salon/db";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);

/** Lock a product for a stock change (two tills, a transfer and a count can't interleave on it). */
export async function lockProduct(tx: Tx, tenantId: string, productId: string) {
  await tx.$queryRaw`SELECT id FROM products WHERE tenant_id = ${tenantId}::uuid AND id = ${productId}::uuid FOR UPDATE`;
}

/** What a branch holds of a product now (0 when it never had any). */
export async function stockAt(
  tx: Tx,
  tenantId: string,
  productId: string,
  branchId: string,
): Promise<Prisma.Decimal> {
  const l = await tx.stockLevel.findFirst({
    where: { tenantId, productId, branchId },
    select: { qty: true },
  });
  return l ? D(l.qty) : D(0);
}

export interface Move {
  tenantId: string;
  productId: string;
  branchId: string;
  /** Signed: in is more than 0, out less. */
  qty: Prisma.Decimal | string | number;
  reason: StockReason;
  refType?: string | null;
  refId?: string | null;
  unitCost?: string | null;
  note?: string | null;
  createdBy?: string | null;
}

/** Write one movement (nothing for a change of 0). */
export async function moveStock(tx: Tx, m: Move) {
  const qty = D(m.qty);
  if (qty.isZero()) return null;
  return tx.stockMovement.create({
    data: {
      tenantId: m.tenantId,
      productId: m.productId,
      branchId: m.branchId,
      qtyChange: qty,
      reason: m.reason,
      refType: m.refType ?? null,
      refId: m.refId ?? null,
      unitCost: m.unitCost ?? null,
      note: m.note ?? null,
      createdBy: m.createdBy ?? null,
    },
  });
}

/** Whether the salon counts stock (its Inventory module is on). */
export async function countsStock(tx: Tx, tenantId: string) {
  const t = await tx.tenant.findUnique({
    where: { id: tenantId },
    select: { enabledModules: true },
  });
  return Boolean(t?.enabledModules.includes("inventory"));
}

/**
 * Bring a sale's stock movements in line with the sale, inside the transaction that changed it (PLAN.md acceptance
 * #6 "stock decremented"). Once the sale is paid its products leave the shelf of its branch; a refund marked
 * "back on the shelf" puts those back; a void puts back all of them. Worked out from the sale each time and written as
 * the difference, so it is safe to call again. A sale never waits for stock: the shelf can go below 0 (the count was
 * off) until a stocktake or an adjustment puts it right. Only while the salon counts stock.
 */
export async function settleStock(
  tx: Tx,
  tenantId: string,
  saleId: string,
  userId: string | null = null,
): Promise<void> {
  if (!(await countsStock(tx, tenantId))) return;
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    select: {
      id: true,
      branchId: true,
      status: true,
      invoiceNo: true,
      saleItems: {
        where: { deletedAt: null, itemType: "product" },
        select: { id: true, refId: true, qty: true },
      },
      payments: {
        select: {
          refunds: {
            where: { deletedAt: null, restock: true },
            select: { saleItemId: true, qty: true },
          },
        },
      },
    },
  });
  if (!sale) return;
  // A sale leaves the shelf once it is paid (it has its invoice number from then on, a void keeps it).
  const sold = sale.invoiceNo !== null;
  const want = new Map<string, Prisma.Decimal>();
  for (const it of sale.saleItems) {
    if (!it.refId) continue;
    const back = sale.payments
      .flatMap((p) => p.refunds)
      .filter((r) => r.saleItemId === it.id)
      .reduce((a, r) => a.plus(r.qty), D(0));
    const out =
      sale.status === "void" || !sold ? D(0) : D(it.qty).minus(Prisma.Decimal.min(back, D(it.qty)));
    want.set(it.refId, (want.get(it.refId) ?? D(0)).minus(out));
  }
  const had = await tx.stockMovement.groupBy({
    by: ["productId"],
    where: { tenantId, refType: "sale", refId: sale.id },
    _sum: { qtyChange: true },
  });
  for (const h of had) if (!want.has(h.productId)) want.set(h.productId, D(0));
  for (const [productId, target] of want) {
    const now = D(had.find((h) => h.productId === productId)?._sum.qtyChange ?? 0);
    const diff = target.minus(now);
    if (diff.isZero()) continue;
    await moveStock(tx, {
      tenantId,
      productId,
      branchId: sale.branchId,
      qty: diff,
      reason: diff.isNegative() ? "sale" : "return",
      refType: "sale",
      refId: sale.id,
      createdBy: userId,
    });
  }
}
