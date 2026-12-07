// Stocktake (PLAN.md §2H "stock-take", §5.8, Phase 9). Pronto has none; the rules are ours (PLAN.md review log #36).
// Starting a count at a branch writes down what the books say is on the shelf of every active product (or one
// category's); counts are then entered as the shelf is gone through, over as long as it takes, and can be changed.
// Completing it puts right the difference between what was counted and what the books said at the start, so sales
// made while counting still come off. Products not counted are left alone. One open count per branch at a time.
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { StocktakeCount, StocktakeListQuery, StocktakeStart } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { qtyText } from "./inventory.service";
import { lockProduct, moveStock } from "./stock";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const money = (d: Prisma.Decimal) => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2);
const notFound = (what: string, field?: string) =>
  new NotFoundException({
    code: "NOT_FOUND",
    message: `${what} not found`,
    ...(field ? { fields: { [field]: [`${what} not found`] } } : {}),
  });
const conflict = (message: string) => new ConflictException({ code: "INVALID_STATE", message });

const include = {
  branch: { select: { id: true, name: true } },
  category: { select: { id: true, name: true } },
  startedByRel: { select: { name: true } },
  stocktakeItems: {
    include: {
      product: {
        select: {
          id: true,
          name: true,
          brand: true,
          sku: true,
          barcode: true,
          unit: true,
          costPrice: true,
        },
      },
    },
  },
} as const satisfies Prisma.StocktakeInclude;
type Row = Prisma.StocktakeGetPayload<{ include: typeof include }>;

/** What a count found: per line the difference and what it's worth at cost; in all, how many lines differ. */
function view(s: Row) {
  const items = s.stocktakeItems
    .map((it) => {
      const diff = it.countedQty === null ? null : D(it.countedQty).minus(it.expectedQty);
      return {
        id: it.id,
        product: {
          id: it.product.id,
          name: it.product.name,
          brand: it.product.brand,
          sku: it.product.sku,
          barcode: it.product.barcode,
          unit: it.product.unit,
        },
        expected: qtyText(it.expectedQty),
        counted: it.countedQty === null ? null : qtyText(it.countedQty),
        difference: diff ? qtyText(diff) : null,
        value: diff ? money(diff.times(it.product.costPrice)) : null,
      };
    })
    .sort((a, b) => a.product.name.localeCompare(b.product.name));
  const counted = items.filter((i) => i.counted !== null);
  const off = counted.filter((i) => i.difference !== "0");
  return {
    id: s.id,
    status: s.status as "open" | "completed" | "cancelled",
    branch: s.branch,
    category: s.category,
    startedBy: s.startedByRel?.name ?? null,
    startedAt: s.createdAt.toISOString(),
    completedAt: s.completedAt?.toISOString() ?? null,
    lines: items.length,
    counted: counted.length,
    differences: off.length,
    value: money(off.reduce((t, i) => t.plus(i.value!), D(0))),
    items,
  };
}

@Injectable()
export class StocktakeService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(a: TenantAuth) {
    this.realtime.toTenant(a.tenantId, "inventory.changed", { what: "stocktake" });
  }

  private log(tx: Tx, a: TenantAuth, action: string, id: string, diff: unknown) {
    return this.audit.write(tx, {
      tenantId: a.tenantId,
      userId: a.userId || null,
      action,
      entity: "stocktake",
      entityId: id,
      ip: a.ip,
      diff: diff as Prisma.InputJsonValue,
    });
  }

  private async take(tx: Tx, tenantId: string, id: string, lock = false) {
    if (lock)
      await tx.$queryRaw`SELECT id FROM stocktakes WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const s = await tx.stocktake.findFirst({ where: { tenantId, id, deletedAt: null }, include });
    if (!s) throw notFound("Stock count");
    return s;
  }

  /** GET /inventory/stocktakes: newest first, without their lines. */
  list(a: TenantAuth, f: StocktakeListQuery) {
    return this.tx(a, async (tx) => {
      const rows = await tx.stocktake.findMany({
        where: { tenantId: a.tenantId, deletedAt: null, ...(f.status ? { status: f.status } : {}) },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: f.limit,
        include,
      });
      return { data: rows.map((s) => ({ ...view(s), items: undefined })) };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => view(await this.take(tx, a.tenantId, id)));
  }

  /** POST /inventory/stocktakes: what the books say now, for every active product (of the category) at the branch. */
  async start(a: TenantAuth, d: StocktakeStart) {
    const out = await this.tx(a, async (tx) => {
      const branch = await tx.branch.findFirst({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          ...(d.branchId ? { id: d.branchId } : { isDefault: true }),
        },
        select: { id: true, name: true },
      });
      if (!branch) throw notFound("Branch", "branchId");
      if (
        d.categoryId &&
        !(await tx.productCategory.findFirst({
          where: { tenantId: a.tenantId, id: d.categoryId, deletedAt: null },
          select: { id: true },
        }))
      )
        throw notFound("Category", "categoryId");
      const products = await tx.product.findMany({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          isActive: true,
          ...(d.categoryId ? { categoryId: d.categoryId } : {}),
        },
        select: { id: true },
      });
      if (!products.length)
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: d.categoryId ? "No products in this category to count" : "No products to count",
        });
      const levels = await tx.stockLevel.findMany({
        where: {
          tenantId: a.tenantId,
          branchId: branch.id,
          productId: { in: products.map((p) => p.id) },
        },
        select: { productId: true, qty: true },
      });
      const has = new Map(levels.map((l) => [l.productId, D(l.qty)]));
      const s = await tx.stocktake
        .create({
          data: {
            tenantId: a.tenantId,
            branchId: branch.id,
            categoryId: d.categoryId ?? null,
            startedBy: a.userId || null,
            stocktakeItems: {
              create: products.map((p) => ({
                tenantId: a.tenantId,
                productId: p.id,
                expectedQty: has.get(p.id) ?? D(0),
              })),
            },
          },
        })
        .catch((err: unknown) => {
          if (pgErrorCode(err) === PG.uniqueViolation)
            throw conflict(`A count is open at ${branch.name} already: finish or cancel it first`);
          throw err;
        });
      await this.log(tx, a, "stocktake.start", s.id, {
        branch: branch.name,
        lines: products.length,
      });
      return view(await this.take(tx, a.tenantId, s.id));
    });
    this.changed(a);
    return out;
  }

  /** PATCH /inventory/stocktakes/:id: counts entered (or taken back with null) while the count is open. */
  async count(a: TenantAuth, id: string, d: StocktakeCount) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.take(tx, a.tenantId, id, true);
      if (s.status !== "open") throw conflict("This count is closed");
      for (const [i, c] of d.items.entries()) {
        const line = s.stocktakeItems.find((it) => it.id === c.itemId);
        if (!line) throw notFound("Line", `items.${i}.itemId`);
        await tx.stocktakeItem.update({
          where: { id: line.id },
          data: { countedQty: c.counted === null ? null : D(c.counted) },
        });
      }
      return view(await this.take(tx, a.tenantId, id));
    });
    this.changed(a);
    return out;
  }

  /**
   * POST /inventory/stocktakes/:id/complete: each counted product's stock moves by what the count found against the
   * books at the start (a `stocktake` movement); sales since then stay. Nothing counted, nothing to complete.
   */
  async complete(a: TenantAuth, id: string) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.take(tx, a.tenantId, id, true);
      if (s.status !== "open") throw conflict("This count is closed");
      const counted = s.stocktakeItems.filter((it) => it.countedQty !== null);
      if (!counted.length)
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: "Count at least one product first",
        });
      let moved = 0;
      for (const it of counted.sort((x, y) => x.productId.localeCompare(y.productId))) {
        const diff = D(it.countedQty!).minus(it.expectedQty);
        if (diff.isZero()) continue;
        await lockProduct(tx, a.tenantId, it.productId);
        await moveStock(tx, {
          tenantId: a.tenantId,
          productId: it.productId,
          branchId: s.branchId,
          qty: diff,
          reason: "stocktake",
          refType: "stocktake",
          refId: s.id,
          note: `Counted ${qtyText(it.countedQty!)}, the books said ${qtyText(it.expectedQty)}`,
          createdBy: a.userId || null,
        });
        moved++;
      }
      await tx.stocktake.update({
        where: { id },
        data: { status: "completed", completedAt: new Date() },
      });
      const v = view(await this.take(tx, a.tenantId, id));
      await this.log(tx, a, "stocktake.complete", id, {
        branch: s.branch.name,
        counted: counted.length,
        changed: moved,
        value: v.value,
      });
      return v;
    });
    this.changed(a);
    return out;
  }

  /** POST /inventory/stocktakes/:id/cancel: the count is dropped; stock stays as it was. */
  async cancel(a: TenantAuth, id: string) {
    const out = await this.tx(a, async (tx) => {
      const s = await this.take(tx, a.tenantId, id, true);
      if (s.status !== "open") throw conflict("This count is closed");
      await tx.stocktake.update({ where: { id }, data: { status: "cancelled" } });
      await this.log(tx, a, "stocktake.cancel", id, { branch: s.branch.name });
      return view(await this.take(tx, a.tenantId, id));
    });
    this.changed(a);
    return out;
  }
}
