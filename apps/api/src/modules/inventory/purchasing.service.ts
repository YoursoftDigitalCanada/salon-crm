// Suppliers and purchase orders (PLAN.md §2H "Suppliers + purchase orders → receive stock", §5.8, Phase 9). Pronto
// has neither; the rules are ours (PLAN.md review log #35). An order is drafted (changed freely), sent ("ordered"),
// then received line by line, all at once or in parts ("partial" until every line is in, then "received"); each
// receipt is a `purchase` movement in the ledger at the line's cost, referring to the order. A draft can be deleted;
// an order sent can only be cancelled, which keeps what already came in.
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { pgErrorCode, PG, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type {
  PoListQuery,
  PoReceiveInput,
  PurchaseOrderInput,
  PurchaseOrderUpdate,
  SupplierInput,
  SupplierUpdate,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { qtyText } from "./inventory.service";
import { lockProduct, moveStock } from "./stock";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const money = (d: Prisma.Decimal | string | number) => D(d).toFixed(2);
const invalid = (message: string, field: string) =>
  new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const notFound = (what: string, field?: string) =>
  new NotFoundException({
    code: "NOT_FOUND",
    message: `${what} not found`,
    ...(field ? { fields: { [field]: [`${what} not found`] } } : {}),
  });
const conflict = (message: string, code = "INVALID_STATE") =>
  new ConflictException({ code, message });
const supplierTaken = () =>
  new ConflictException({
    code: "DUPLICATE",
    message: "There's a supplier with this name",
    fields: { name: ["There's a supplier with this name"] },
  });

type SupplierRow = Prisma.SupplierGetPayload<object>;
const supplierFields = (s: SupplierRow) => ({
  id: s.id,
  name: s.name,
  phone: s.phone,
  email: s.email,
  taxNumber: s.gstin,
  address: s.address,
});

const poInclude = {
  supplier: { select: { id: true, name: true, phone: true, email: true } },
  branch: { select: { id: true, name: true } },
  purchaseOrderItems: {
    orderBy: { createdAt: "asc" },
    include: { product: { select: { id: true, name: true, unit: true, sku: true, brand: true } } },
  },
} as const satisfies Prisma.PurchaseOrderInclude;
type PoRow = Prisma.PurchaseOrderGetPayload<{ include: typeof poInclude }>;

const lineTotal = (qty: Prisma.Decimal | string, cost: Prisma.Decimal | string) =>
  D(qty).times(cost).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

const poView = (p: PoRow) => ({
  id: p.id,
  number: p.number,
  status: p.status,
  supplier: p.supplier,
  branch: p.branch,
  expectedAt: p.expectedAt ? p.expectedAt.toISOString().slice(0, 10) : null,
  note: p.note,
  total: money(p.total),
  orderedAt: p.orderedAt?.toISOString() ?? null,
  receivedAt: p.receivedAt?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(),
  items: p.purchaseOrderItems.map((it) => ({
    id: it.id,
    product: it.product,
    qty: qtyText(it.qtyOrdered),
    received: qtyText(it.qtyReceived),
    left: qtyText(D(it.qtyOrdered).minus(it.qtyReceived)),
    unitCost: money(it.unitCost),
    total: money(lineTotal(it.qtyOrdered, it.unitCost)),
  })),
});

@Injectable()
export class PurchasingService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(a: TenantAuth, what: "suppliers" | "orders" | "stock") {
    this.realtime.toTenant(a.tenantId, "inventory.changed", { what });
  }

  private log(
    tx: Tx,
    a: TenantAuth,
    action: string,
    entity: string,
    entityId: string,
    diff: unknown,
  ) {
    return this.audit.write(tx, {
      tenantId: a.tenantId,
      userId: a.userId || null,
      action,
      entity,
      entityId,
      ip: a.ip,
      diff: diff as Prisma.InputJsonValue,
    });
  }

  /* ---------------- suppliers ---------------- */

  /** GET /inventory/suppliers: by name, with how many products and open orders each has. */
  suppliers(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const rows = await tx.supplier.findMany({
        where: { tenantId: a.tenantId, deletedAt: null },
        orderBy: { name: "asc" },
        include: {
          _count: {
            select: {
              products: { where: { deletedAt: null } },
              purchaseOrders: {
                where: { deletedAt: null, status: { in: ["ordered", "partial"] } },
              },
            },
          },
        },
      });
      return {
        data: rows.map((s) => ({
          ...supplierFields(s),
          products: s._count.products,
          openOrders: s._count.purchaseOrders,
        })),
      };
    });
  }

  private async supplier(tx: Tx, tenantId: string, id: string, field?: string) {
    const s = await tx.supplier.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!s) throw notFound("Supplier", field);
    return s;
  }

  private async supplierNameFree(tx: Tx, tenantId: string, name: string, self?: string) {
    const other = await tx.supplier.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        name: { equals: name, mode: "insensitive" },
        ...(self ? { id: { not: self } } : {}),
      },
      select: { id: true },
    });
    if (other) throw supplierTaken();
  }

  private uniqueName(err: unknown): never {
    if (pgErrorCode(err) === PG.uniqueViolation) throw supplierTaken();
    throw err;
  }

  async createSupplier(a: TenantAuth, d: SupplierInput) {
    const out = await this.tx(a, async (tx) => {
      await this.supplierNameFree(tx, a.tenantId, d.name);
      const s = await tx.supplier
        .create({
          data: {
            tenantId: a.tenantId,
            name: d.name,
            phone: d.phone ?? null,
            email: d.email ?? null,
            gstin: d.taxNumber ?? null,
            address: d.address ?? null,
          },
        })
        .catch((err: unknown) => this.uniqueName(err));
      await this.log(tx, a, "supplier.create", "supplier", s.id, { name: s.name });
      return { ...supplierFields(s), products: 0, openOrders: 0 };
    });
    this.changed(a, "suppliers");
    return out;
  }

  async updateSupplier(a: TenantAuth, id: string, d: SupplierUpdate) {
    const out = await this.tx(a, async (tx) => {
      const before = await this.supplier(tx, a.tenantId, id);
      if (d.name !== undefined) await this.supplierNameFree(tx, a.tenantId, d.name, id);
      const s = await tx.supplier
        .update({
          where: { id },
          data: {
            ...(d.name !== undefined ? { name: d.name } : {}),
            ...(d.phone !== undefined ? { phone: d.phone } : {}),
            ...(d.email !== undefined ? { email: d.email } : {}),
            ...(d.taxNumber !== undefined ? { gstin: d.taxNumber } : {}),
            ...(d.address !== undefined ? { address: d.address } : {}),
          },
        })
        .catch((err: unknown) => this.uniqueName(err));
      const was = supplierFields(before) as Record<string, unknown>;
      const now = supplierFields(s) as Record<string, unknown>;
      await this.log(
        tx,
        a,
        "supplier.update",
        "supplier",
        id,
        Object.fromEntries(Object.keys(d).map((k) => [k, { from: was[k], to: now[k] }])),
      );
      const [products, openOrders] = [
        await tx.product.count({
          where: { tenantId: a.tenantId, supplierId: id, deletedAt: null },
        }),
        await tx.purchaseOrder.count({
          where: {
            tenantId: a.tenantId,
            supplierId: id,
            deletedAt: null,
            status: { in: ["ordered", "partial"] },
          },
        }),
      ];
      return { ...supplierFields(s), products, openOrders };
    });
    this.changed(a, "suppliers");
    return out;
  }

  /** Gone from the list; its products lose it; its orders keep its name. Not while an order to it is still coming in. */
  async removeSupplier(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const s = await this.supplier(tx, a.tenantId, id);
      const open = await tx.purchaseOrder.count({
        where: {
          tenantId: a.tenantId,
          supplierId: id,
          deletedAt: null,
          status: { in: ["ordered", "partial"] },
        },
      });
      if (open)
        throw conflict(
          open === 1
            ? "An order to this supplier is still coming in: receive or cancel it first"
            : `${open} orders to this supplier are still coming in: receive or cancel them first`,
        );
      await tx.product.updateMany({
        where: { tenantId: a.tenantId, supplierId: id },
        data: { supplierId: null },
      });
      await tx.supplier.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.log(tx, a, "supplier.delete", "supplier", id, { name: s.name });
    });
    this.changed(a, "suppliers");
  }

  /* ---------------- purchase orders ---------------- */

  /** GET /inventory/purchase-orders: newest first. */
  orders(a: TenantAuth, f: PoListQuery) {
    return this.tx(a, async (tx) => {
      const rows = await tx.purchaseOrder.findMany({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          ...(f.status ? { status: f.status } : {}),
          ...(f.supplierId ? { supplierId: f.supplierId } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: f.limit,
        include: poInclude,
      });
      return {
        data: rows.map((p) => {
          const v = poView(p);
          return { ...v, lines: v.items.length, items: undefined };
        }),
      };
    });
  }

  private async po(tx: Tx, tenantId: string, id: string) {
    const p = await tx.purchaseOrder.findFirst({
      where: { tenantId, id, deletedAt: null },
      include: poInclude,
    });
    if (!p) throw notFound("Purchase order");
    return p;
  }

  /** Lock the order for a change (two people receiving the same delivery count it once). */
  private async lockPo(tx: Tx, tenantId: string, id: string) {
    await tx.$queryRaw`SELECT id FROM purchase_orders WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    return this.po(tx, tenantId, id);
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => poView(await this.po(tx, a.tenantId, id)));
  }

  /** The products on the order are the salon's own (deleted ones can't be ordered). */
  private async lines(tx: Tx, tenantId: string, items: PurchaseOrderInput["items"]) {
    const found = await tx.product.findMany({
      where: { tenantId, id: { in: items.map((i) => i.productId) }, deletedAt: null },
      select: { id: true },
    });
    const ok = new Set(found.map((p) => p.id));
    items.forEach((it, i) => {
      if (!ok.has(it.productId)) throw notFound("Product", `items.${i}.productId`);
    });
    const total = items.reduce((t, it) => t.plus(lineTotal(it.qty, it.unitCost)), D(0));
    return { total };
  }

  /** The next order number of the salon (PO-000001), taken in the order's own transaction. */
  private async number(tx: Tx, tenantId: string) {
    const [row] = await tx.$queryRaw<{ value: bigint }[]>`
      INSERT INTO tenant_counters (tenant_id, key, value) VALUES (${tenantId}::uuid, 'purchase_order', 1)
      ON CONFLICT (tenant_id, key) DO UPDATE SET value = tenant_counters.value + 1, updated_at = now()
      RETURNING value`;
    return `PO-${String(row!.value).padStart(6, "0")}`;
  }

  /** The branch it is delivered to (the default one when none is named). */
  private async branch(tx: Tx, tenantId: string, branchId?: string) {
    const b = await tx.branch.findFirst({
      where: { tenantId, deletedAt: null, ...(branchId ? { id: branchId } : { isDefault: true }) },
      select: { id: true, isActive: true },
    });
    if (!b) throw notFound("Branch", "branchId");
    if (!b.isActive) throw invalid("This branch is closed", "branchId");
    return b;
  }

  async create(a: TenantAuth, d: PurchaseOrderInput) {
    const out = await this.tx(a, async (tx) => {
      await this.supplier(tx, a.tenantId, d.supplierId, "supplierId");
      const branch = await this.branch(tx, a.tenantId, d.branchId);
      const { total } = await this.lines(tx, a.tenantId, d.items);
      const po = await tx.purchaseOrder.create({
        data: {
          tenantId: a.tenantId,
          branchId: branch.id,
          supplierId: d.supplierId,
          number: await this.number(tx, a.tenantId),
          total,
          expectedAt: d.expectedAt ? new Date(`${d.expectedAt}T00:00:00Z`) : null,
          note: d.note ?? null,
          purchaseOrderItems: {
            create: d.items.map((it) => ({
              tenantId: a.tenantId,
              productId: it.productId,
              qtyOrdered: D(it.qty),
              unitCost: D(it.unitCost),
            })),
          },
        },
      });
      await this.log(tx, a, "purchase_order.create", "purchase_order", po.id, {
        number: po.number,
        total: money(total),
        lines: d.items.length,
      });
      return poView(await this.po(tx, a.tenantId, po.id));
    });
    this.changed(a, "orders");
    return out;
  }

  /** PATCH: a draft only; new lines replace the old ones. */
  async update(a: TenantAuth, id: string, d: PurchaseOrderUpdate) {
    const out = await this.tx(a, async (tx) => {
      const po = await this.lockPo(tx, a.tenantId, id);
      if (po.status !== "draft") throw conflict("Only a draft can be changed");
      if (d.supplierId) await this.supplier(tx, a.tenantId, d.supplierId, "supplierId");
      let total: Prisma.Decimal | undefined;
      if (d.items) {
        total = (await this.lines(tx, a.tenantId, d.items)).total;
        await tx.purchaseOrderItem.deleteMany({ where: { tenantId: a.tenantId, poId: id } });
        await tx.purchaseOrderItem.createMany({
          data: d.items.map((it) => ({
            tenantId: a.tenantId,
            poId: id,
            productId: it.productId,
            qtyOrdered: D(it.qty),
            unitCost: D(it.unitCost),
          })),
        });
      }
      await tx.purchaseOrder.update({
        where: { id },
        data: {
          ...(d.supplierId ? { supplierId: d.supplierId } : {}),
          ...(d.expectedAt !== undefined
            ? { expectedAt: d.expectedAt ? new Date(`${d.expectedAt}T00:00:00Z`) : null }
            : {}),
          ...(d.note !== undefined ? { note: d.note } : {}),
          ...(total ? { total } : {}),
        },
      });
      await this.log(tx, a, "purchase_order.update", "purchase_order", id, {
        number: po.number,
        changed: Object.keys(d),
        ...(total ? { total: { from: money(po.total), to: money(total) } } : {}),
      });
      return poView(await this.po(tx, a.tenantId, id));
    });
    this.changed(a, "orders");
    return out;
  }

  /** POST :id/order: the draft is sent to the supplier; from now on it is received or cancelled. */
  async place(a: TenantAuth, id: string) {
    const out = await this.tx(a, async (tx) => {
      const po = await this.lockPo(tx, a.tenantId, id);
      if (po.status !== "draft") throw conflict("This order was sent already");
      await tx.purchaseOrder.update({
        where: { id },
        data: { status: "ordered", orderedAt: new Date() },
      });
      await this.log(tx, a, "purchase_order.order", "purchase_order", id, { number: po.number });
      return poView(await this.po(tx, a.tenantId, id));
    });
    this.changed(a, "orders");
    return out;
  }

  /**
   * POST :id/receive: what came in of each line, onto the shelf of the order's branch at the line's cost. Never more
   * than is still to come on a line; the order is "partial" until every line is in, then "received".
   */
  async receive(a: TenantAuth, id: string, d: PoReceiveInput) {
    const out = await this.tx(a, async (tx) => {
      const po = await this.lockPo(tx, a.tenantId, id);
      if (po.status === "draft") throw conflict("Send the order before receiving it");
      if (po.status === "received" || po.status === "cancelled")
        throw conflict("This order is closed");
      const seen = new Set<string>();
      const got: { product: string; qty: string }[] = [];
      for (const [i, r] of d.items.entries()) {
        const line = po.purchaseOrderItems.find((it) => it.id === r.itemId);
        if (!line) throw notFound("Line", `items.${i}.itemId`);
        if (seen.has(line.id)) throw invalid("This line is here twice", `items.${i}.itemId`);
        seen.add(line.id);
        const left = D(line.qtyOrdered).minus(line.qtyReceived);
        const qty = D(r.qty);
        if (qty.gt(left))
          throw invalid(
            left.gt(0)
              ? `Only ${qtyText(left)} ${line.product.unit} left to receive`
              : "All of it came in already",
            `items.${i}.qty`,
          );
        await lockProduct(tx, a.tenantId, line.productId);
        await moveStock(tx, {
          tenantId: a.tenantId,
          productId: line.productId,
          branchId: po.branchId,
          qty,
          reason: "purchase",
          refType: "purchase_order",
          refId: po.id,
          unitCost: money(line.unitCost),
          note: d.note ?? null,
          createdBy: a.userId || null,
        });
        await tx.purchaseOrderItem.update({
          where: { id: line.id },
          data: { qtyReceived: D(line.qtyReceived).plus(qty) },
        });
        got.push({ product: line.product.name, qty: qtyText(qty) });
      }
      const after = await tx.purchaseOrderItem.findMany({
        where: { tenantId: a.tenantId, poId: id },
        select: { qtyOrdered: true, qtyReceived: true },
      });
      const all = after.every((it) => D(it.qtyReceived).gte(it.qtyOrdered));
      await tx.purchaseOrder.update({
        where: { id },
        data: all ? { status: "received", receivedAt: new Date() } : { status: "partial" },
      });
      await this.log(tx, a, "purchase_order.receive", "purchase_order", id, {
        number: po.number,
        received: got,
        ...(d.note ? { note: d.note } : {}),
      });
      return poView(await this.po(tx, a.tenantId, id));
    });
    this.changed(a, "stock");
    return out;
  }

  /** POST :id/cancel: nothing more is coming; what came in stays on the shelf. */
  async cancel(a: TenantAuth, id: string) {
    const out = await this.tx(a, async (tx) => {
      const po = await this.lockPo(tx, a.tenantId, id);
      if (po.status === "received" || po.status === "cancelled")
        throw conflict("This order is closed");
      await tx.purchaseOrder.update({ where: { id }, data: { status: "cancelled" } });
      await this.log(tx, a, "purchase_order.cancel", "purchase_order", id, {
        number: po.number,
        was: po.status,
      });
      return poView(await this.po(tx, a.tenantId, id));
    });
    this.changed(a, "orders");
    return out;
  }

  /** DELETE: a draft only (an order sent is cancelled instead, so the supplier's copy still matches ours). */
  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const po = await this.lockPo(tx, a.tenantId, id);
      if (po.status !== "draft")
        throw conflict("Only a draft can be deleted: cancel the order instead");
      await tx.purchaseOrder.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.log(tx, a, "purchase_order.delete", "purchase_order", id, { number: po.number });
    });
    this.changed(a, "orders");
  }
}
