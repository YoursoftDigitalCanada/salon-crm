// Inventory (PLAN.md §2H, §5.8, Phase 9): products (SKU, barcode, category, brand, unit, cost and sell price, tax,
// retail or professional use), their stock per branch, and the ledger of every change to it. Stock is changed by hand
// here (received, used in the salon, counted, moved to another branch), by sales and refunds (stock.ts settleStock),
// and later by purchase orders and stocktakes. Rules follow Pronto's inventory (units, low stock at or below the
// threshold, an adjustment sets the count, taking out never goes below 0); see PLAN.md's review log #34.
import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type {
  CategoryInput,
  MovementListQuery,
  ProductCreate,
  ProductListQuery,
  ProductUpdate,
  StockMovementInput,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { lockProduct, moveStock, stockAt } from "./stock";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const money = (d: Prisma.Decimal | string | number) => D(d).toFixed(2);
/** A quantity as text, without trailing zeros: "12", "12.5", "-3". */
export const qtyText = (d: Prisma.Decimal | string | number) => D(d).toDecimalPlaces(4).toString();
const invalid = (message: string, field: string) =>
  new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const notFound = (what: string, field?: string) =>
  new NotFoundException({
    code: "NOT_FOUND",
    message: `${what} not found`,
    ...(field ? { fields: { [field]: [`${what} not found`] } } : {}),
  });
const taken = (field: "sku" | "barcode") => {
  const message =
    field === "sku" ? "Another product has this SKU" : "Another product has this barcode";
  return new ConflictException({ code: "DUPLICATE", message, fields: { [field]: [message] } });
};

/** ok, low (at or below its threshold), or out (nothing left, or less: sales went past the count). */
export function stockStatus(qty: Prisma.Decimal, threshold: number): "ok" | "low" | "out" {
  if (qty.lte(0)) return "out";
  return threshold > 0 && qty.lte(threshold) ? "low" : "ok";
}

type ProductRow = Prisma.ProductGetPayload<{
  include: { category: { select: { id: true; name: true } } };
}>;
const include = { category: { select: { id: true, name: true } } } as const;
const fields = (p: ProductRow) => ({
  id: p.id,
  name: p.name,
  brand: p.brand,
  sku: p.sku,
  barcode: p.barcode,
  unit: p.unit,
  costPrice: money(p.costPrice),
  sellPrice: money(p.sellPrice),
  taxRateId: p.taxRateId,
  hsnCode: p.hsnCode,
  lowStockThreshold: p.lowStockThreshold,
  isRetail: p.isRetail,
  isProfessional: p.isProfessional,
  isActive: p.isActive,
  category: p.category ? { id: p.category.id, name: p.category.name } : null,
  createdAt: p.createdAt.toISOString(),
});

const REASON_OF = { receive: "purchase", use: "internal_use", adjust: "adjustment" } as const;

@Injectable()
export class InventoryService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(a: TenantAuth, productId?: string) {
    this.realtime.toTenant(a.tenantId, "inventory.changed", productId ? { productId } : {});
  }

  /** A branch of the salon (its default one when none is named). */
  private async branch(tx: Tx, tenantId: string, branchId: string | undefined, field = "branchId") {
    const b = branchId
      ? await tx.branch.findFirst({
          where: { tenantId, id: branchId, deletedAt: null },
          select: { id: true, name: true, isActive: true },
        })
      : await tx.branch.findFirst({
          where: { tenantId, isDefault: true, deletedAt: null },
          select: { id: true, name: true, isActive: true },
        });
    if (!b) throw notFound("Branch", field);
    return b;
  }

  private async product(tx: Tx, tenantId: string, id: string, field?: string) {
    const p = await tx.product.findFirst({ where: { tenantId, id, deletedAt: null }, include });
    if (!p) throw notFound("Product", field);
    return p;
  }

  /** The category, tax rate and codes a product points at are the salon's own; SKU and barcode are its alone. */
  private async check(tx: Tx, tenantId: string, d: Partial<ProductCreate>, self?: string) {
    if (
      d.categoryId &&
      !(await tx.productCategory.findFirst({
        where: { tenantId, id: d.categoryId, deletedAt: null },
        select: { id: true },
      }))
    )
      throw notFound("Category", "categoryId");
    if (
      d.taxRateId &&
      !(await tx.taxRate.findFirst({
        where: { tenantId, id: d.taxRateId, deletedAt: null },
        select: { id: true },
      }))
    )
      throw notFound("Tax rate", "taxRateId");
    for (const f of ["sku", "barcode"] as const) {
      const v = d[f];
      if (
        v &&
        (await tx.product.findFirst({
          where: { tenantId, [f]: v, deletedAt: null, ...(self ? { id: { not: self } } : {}) },
          select: { id: true },
        }))
      )
        throw taken(f);
    }
  }

  /** A unique index caught a duplicate another request made at the same time. */
  private duplicate(err: unknown, d: Partial<ProductCreate>): never {
    if (pgErrorCode(err) === PG.uniqueViolation)
      throw taken(d.barcode && !d.sku ? "barcode" : "sku");
    throw err;
  }

  /** GET /inventory/products: by name, brand, SKU or barcode, category, active or not, low or out of stock; stock at the branch. */
  list(a: TenantAuth, f: ProductListQuery) {
    return this.tx(a, async (tx) => {
      const branch = await this.branch(tx, a.tenantId, f.branchId);
      const q = f.q?.trim();
      const rows = await tx.product.findMany({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          ...(f.status ? { isActive: f.status === "active" } : {}),
          ...(f.categoryId ? { categoryId: f.categoryId } : {}),
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: "insensitive" as const } },
                  { brand: { contains: q, mode: "insensitive" as const } },
                  { sku: { contains: q, mode: "insensitive" as const } },
                  { barcode: q },
                ],
              }
            : {}),
        },
        include,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: 2000,
      });
      const levels = await tx.stockLevel.findMany({
        where: { tenantId: a.tenantId, productId: { in: rows.map((r) => r.id) } },
        select: { productId: true, branchId: true, qty: true },
      });
      const out = rows
        .map((p) => {
          const mine = levels.filter((l) => l.productId === p.id);
          const here = D(mine.find((l) => l.branchId === branch.id)?.qty ?? 0);
          const total = mine.reduce((s, l) => s.plus(l.qty), D(0));
          return {
            ...fields(p),
            stock: qtyText(here),
            stockAllBranches: qtyText(total),
            status: stockStatus(here, p.lowStockThreshold),
          };
        })
        .filter((p) => !f.stock || p.status === f.stock);
      return {
        branch: { id: branch.id, name: branch.name },
        data: out.slice(0, f.limit),
        total: out.length,
      };
    });
  }

  /** GET /inventory/products/:id: the product with its stock at each branch. */
  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const p = await this.product(tx, a.tenantId, id);
      return this.view(tx, a.tenantId, p);
    });
  }

  private async view(tx: Tx, tenantId: string, p: ProductRow) {
    const branches = await tx.branch.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: [{ isDefault: "desc" }, { name: "asc" }],
      select: { id: true, name: true },
    });
    const levels = await tx.stockLevel.findMany({
      where: { tenantId, productId: p.id },
      select: { branchId: true, qty: true },
    });
    const stock = branches.map((b) => {
      const qty = D(levels.find((l) => l.branchId === b.id)?.qty ?? 0);
      return {
        branchId: b.id,
        branchName: b.name,
        qty: qtyText(qty),
        status: stockStatus(qty, p.lowStockThreshold),
      };
    });
    return {
      ...fields(p),
      stock,
      stockAllBranches: qtyText(levels.reduce((s, l) => s.plus(l.qty), D(0))),
    };
  }

  /** POST /inventory/products: with what's on the shelf now, if anything (an adjustment, "Opening stock"). */
  async create(a: TenantAuth, d: ProductCreate) {
    const out = await this.tx(a, async (tx) => {
      await this.check(tx, a.tenantId, d);
      const branch =
        d.openingStock && Number(d.openingStock) > 0
          ? await this.branch(tx, a.tenantId, d.branchId)
          : null;
      const { openingStock, branchId: _b, costPrice, sellPrice, ...rest } = d;
      const p = await tx.product
        .create({
          data: {
            tenantId: a.tenantId,
            ...rest,
            unit: rest.unit ?? "pcs",
            costPrice: D(costPrice ?? 0),
            sellPrice: D(sellPrice),
          },
          include,
        })
        .catch((err: unknown) => this.duplicate(err, d));
      if (branch)
        await moveStock(tx, {
          tenantId: a.tenantId,
          productId: p.id,
          branchId: branch.id,
          qty: openingStock!,
          reason: "adjustment",
          note: "Opening stock",
          createdBy: a.userId || null,
        });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "product.create",
        entity: "product",
        entityId: p.id,
        ip: a.ip,
        diff: d as unknown as Prisma.InputJsonValue,
      });
      return this.view(tx, a.tenantId, p);
    });
    this.changed(a, out.id);
    return out;
  }

  /** PATCH /inventory/products/:id. */
  async update(a: TenantAuth, id: string, d: ProductUpdate) {
    const out = await this.tx(a, async (tx) => {
      const before = await this.product(tx, a.tenantId, id);
      await this.check(tx, a.tenantId, d, id);
      const { costPrice, sellPrice, ...rest } = d;
      const p = await tx.product
        .update({
          where: { id: before.id },
          data: {
            ...rest,
            ...(costPrice !== undefined ? { costPrice: D(costPrice) } : {}),
            ...(sellPrice !== undefined ? { sellPrice: D(sellPrice) } : {}),
          },
          include,
        })
        .catch((err: unknown) => this.duplicate(err, d));
      // Before and after of what changed, for the record.
      const was = fields(before) as Record<string, unknown>;
      const now = fields(p) as Record<string, unknown>;
      const diff = Object.fromEntries(
        Object.keys(d).map((k) => [
          k,
          {
            from: k === "categoryId" ? before.categoryId : was[k],
            to: k === "categoryId" ? p.categoryId : now[k],
          },
        ]),
      );
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "product.update",
        entity: "product",
        entityId: p.id,
        ip: a.ip,
        diff: diff as Prisma.InputJsonValue,
      });
      return this.view(tx, a.tenantId, p);
    });
    this.changed(a, id);
    return out;
  }

  /** DELETE /inventory/products/:id: gone from lists and the till; its history and past sales keep it. */
  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const p = await this.product(tx, a.tenantId, id);
      await tx.product.update({
        where: { id: p.id },
        data: { deletedAt: new Date(), isActive: false },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "product.delete",
        entity: "product",
        entityId: p.id,
        ip: a.ip,
        diff: { name: p.name },
      });
    });
    this.changed(a, id);
  }

  /* ---------------- categories ---------------- */

  categories(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const rows = await tx.productCategory.findMany({
        where: { tenantId: a.tenantId, deletedAt: null },
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          _count: { select: { products: { where: { deletedAt: null } } } },
        },
      });
      return { data: rows.map((c) => ({ id: c.id, name: c.name, products: c._count.products })) };
    });
  }

  private async categoryNameFree(tx: Tx, tenantId: string, name: string, self?: string) {
    const other = await tx.productCategory.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        name: { equals: name, mode: "insensitive" },
        ...(self ? { id: { not: self } } : {}),
      },
      select: { id: true },
    });
    if (other)
      throw new ConflictException({
        code: "DUPLICATE",
        message: "There's a category with this name",
        fields: { name: ["There's a category with this name"] },
      });
  }

  async createCategory(a: TenantAuth, d: CategoryInput) {
    const out = await this.tx(a, async (tx) => {
      await this.categoryNameFree(tx, a.tenantId, d.name);
      const c = await tx.productCategory.create({ data: { tenantId: a.tenantId, name: d.name } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "product_category.create",
        entity: "product_category",
        entityId: c.id,
        ip: a.ip,
        diff: { name: c.name },
      });
      return { id: c.id, name: c.name, products: 0 };
    });
    this.changed(a);
    return out;
  }

  async updateCategory(a: TenantAuth, id: string, d: CategoryInput) {
    const out = await this.tx(a, async (tx) => {
      const c = await tx.productCategory.findFirst({
        where: { tenantId: a.tenantId, id, deletedAt: null },
      });
      if (!c) throw notFound("Category");
      await this.categoryNameFree(tx, a.tenantId, d.name, id);
      await tx.productCategory.update({ where: { id }, data: { name: d.name } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "product_category.update",
        entity: "product_category",
        entityId: id,
        ip: a.ip,
        diff: { name: { from: c.name, to: d.name } },
      });
      return {
        id,
        name: d.name,
        products: await tx.product.count({
          where: { tenantId: a.tenantId, categoryId: id, deletedAt: null },
        }),
      };
    });
    this.changed(a);
    return out;
  }

  /** Its products stay, with no category. */
  async removeCategory(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const c = await tx.productCategory.findFirst({
        where: { tenantId: a.tenantId, id, deletedAt: null },
      });
      if (!c) throw notFound("Category");
      await tx.product.updateMany({
        where: { tenantId: a.tenantId, categoryId: id },
        data: { categoryId: null },
      });
      await tx.productCategory.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "product_category.delete",
        entity: "product_category",
        entityId: id,
        ip: a.ip,
        diff: { name: c.name },
      });
    });
    this.changed(a);
  }

  /* ---------------- stock by hand ---------------- */

  /**
   * POST /inventory/movements: received (with its cost), used in the salon, counted (the count becomes what's in stock),
   * or moved to another branch. Taking out (use, transfer) never takes more than the branch holds.
   */
  async move(a: TenantAuth, d: StockMovementInput) {
    const out = await this.tx(a, async (tx) => {
      const p = await this.product(tx, a.tenantId, d.productId, "productId");
      await lockProduct(tx, a.tenantId, p.id);
      const from = await this.branch(tx, a.tenantId, d.branchId);
      const has = await stockAt(tx, a.tenantId, p.id, from.id);
      const qty = D(d.qty);
      const base = {
        tenantId: a.tenantId,
        productId: p.id,
        note: d.note ?? null,
        createdBy: a.userId || null,
      };
      const unit = p.unit;
      if ((d.kind === "use" || d.kind === "transfer") && qty.gt(has))
        throw invalid(
          has.gt(0)
            ? `Only ${qtyText(has)} ${unit} in stock at ${from.name}`
            : `None in stock at ${from.name}`,
          "qty",
        );
      let to: { id: string; name: string; isActive: boolean } | null = null;
      if (d.kind === "transfer") {
        to = await this.branch(tx, a.tenantId, d.toBranchId, "toBranchId");
        if (to.id === from.id) throw invalid("Another branch than the one it's in", "toBranchId");
        if (!to.isActive) throw invalid("This branch is closed", "toBranchId");
        const ref = randomUUID();
        await moveStock(tx, {
          ...base,
          branchId: from.id,
          qty: qty.neg(),
          reason: "transfer_out",
          refType: "transfer",
          refId: ref,
        });
        await moveStock(tx, {
          ...base,
          branchId: to.id,
          qty,
          reason: "transfer_in",
          refType: "transfer",
          refId: ref,
        });
      } else if (d.kind === "adjust") {
        if (qty.eq(has)) throw invalid(`${qtyText(has)} ${unit} in stock already`, "qty");
        await moveStock(tx, {
          ...base,
          branchId: from.id,
          qty: qty.minus(has),
          reason: REASON_OF.adjust,
        });
      } else {
        await moveStock(tx, {
          ...base,
          branchId: from.id,
          qty: d.kind === "receive" ? qty : qty.neg(),
          reason: REASON_OF[d.kind],
          unitCost: d.unitCost ?? null,
        });
      }
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: `stock.${d.kind}`,
        entity: "product",
        entityId: p.id,
        ip: a.ip,
        diff: {
          branch: from.name,
          ...(to ? { to: to.name } : {}),
          qty: qtyText(qty),
          before: qtyText(has),
          ...(d.unitCost ? { unitCost: d.unitCost } : {}),
          ...(d.note ? { note: d.note } : {}),
        },
      });
      return this.view(tx, a.tenantId, p);
    });
    this.changed(a, d.productId);
    return out;
  }

  /** GET /inventory/products/:id/movements: newest first; what each came from (a sale's invoice number). */
  movements(a: TenantAuth, productId: string, f: MovementListQuery) {
    return this.tx(a, async (tx) => {
      const p = await tx.product.findFirst({
        where: { tenantId: a.tenantId, id: productId },
        select: { id: true },
      });
      if (!p) throw notFound("Product");
      let cursor: { createdAt: Date; id: string } | null = null;
      if (f.before)
        cursor = await tx.stockMovement.findFirst({
          where: { tenantId: a.tenantId, id: f.before, productId },
          select: { createdAt: true, id: true },
        });
      const rows = await tx.stockMovement.findMany({
        where: {
          tenantId: a.tenantId,
          productId,
          ...(f.branchId ? { branchId: f.branchId } : {}),
          ...(cursor
            ? {
                OR: [
                  { createdAt: { lt: cursor.createdAt } },
                  { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: f.limit + 1,
        include: {
          branch: { select: { id: true, name: true } },
          createdByRel: { select: { name: true } },
        },
      });
      const page = rows.slice(0, f.limit);
      const saleIds = [
        ...new Set(page.filter((m) => m.refType === "sale" && m.refId).map((m) => m.refId!)),
      ];
      const sales = saleIds.length
        ? await tx.sale.findMany({
            where: { tenantId: a.tenantId, id: { in: saleIds } },
            select: { id: true, invoiceNo: true },
          })
        : [];
      const poIds = [
        ...new Set(
          page.filter((m) => m.refType === "purchase_order" && m.refId).map((m) => m.refId!),
        ),
      ];
      const orders = poIds.length
        ? await tx.purchaseOrder.findMany({
            where: { tenantId: a.tenantId, id: { in: poIds } },
            select: { id: true, number: true },
          })
        : [];
      return {
        data: page.map((m) => ({
          id: m.id,
          at: m.createdAt.toISOString(),
          reason: m.reason,
          qty: qtyText(m.qtyChange),
          branch: m.branch,
          by: m.createdByRel?.name ?? null,
          unitCost: m.unitCost ? money(m.unitCost) : null,
          note: m.note,
          ref: m.refType
            ? {
                type: m.refType,
                id: m.refId,
                label:
                  m.refType === "sale"
                    ? (sales.find((s) => s.id === m.refId)?.invoiceNo ?? null)
                    : m.refType === "purchase_order"
                      ? (orders.find((o) => o.id === m.refId)?.number ?? null)
                      : null,
              }
            : null,
        })),
        next: rows.length > f.limit ? page[page.length - 1]!.id : null,
      };
    });
  }
}
