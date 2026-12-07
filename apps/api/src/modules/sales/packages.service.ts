// Packages of prepaid sessions (PLAN.md §2G "memberships/packages (prepaid N sessions)", §5.7 packages /
// client_packages, Phase 8). Owners and managers set up packages ("5 cuts for 225": services and how many of each,
// a price, how many days it can be used). The till sells them like anything else; once the sale is paid each one
// bought becomes the client's package. A service line can then use one of its sessions: the line costs nothing (it
// was paid for when the package was sold). Sessions used are the lines that used them on sales not voided, so voiding
// a sale gives its sessions back; `remaining` keeps the count for reading. A package sold can't be refunded or voided
// once a session of it has been used.
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { PackageCreate, PackageListQuery, PackageUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

type Reason = "sale" | "refund" | "void";
const notFound = (what = "Package", field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const money = (d: Prisma.Decimal | string) => new Prisma.Decimal(d).toFixed(2);
const DAY = 86_400_000;

interface PackageItem {
  serviceId: string;
  qty: number;
}
/** What a client's package holds, per service: how many it came with and how many are left. */
export interface Remaining {
  serviceId: string;
  name: string;
  total: number;
  left: number;
}

const itemsOf = (j: Prisma.JsonValue) => (Array.isArray(j) ? (j as unknown as PackageItem[]) : []);
const remainingOf = (j: Prisma.JsonValue) => (Array.isArray(j) ? (j as unknown as Remaining[]) : []);

/** How many sessions of each service a client's package has used: its lines on sales that aren't void. */
async function usedOf(tx: Tx, tenantId: string, clientPackageId: string) {
  const rows = await tx.saleItem.findMany({
    where: { tenantId, clientPackageId, deletedAt: null, sale: { status: { not: "void" }, deletedAt: null } },
    select: { refId: true, qty: true },
  });
  const used = new Map<string, number>();
  for (const r of rows) if (r.refId) used.set(r.refId, (used.get(r.refId) ?? 0) + Number(r.qty));
  return used;
}

/** Count a client's package again (after a session is used, or given back). */
export async function recountPackage(tx: Tx, tenantId: string, clientPackageId: string) {
  const cp = await tx.clientPackage.findFirst({ where: { tenantId, id: clientPackageId } });
  if (!cp) return;
  const used = await usedOf(tx, tenantId, cp.id);
  const remaining = remainingOf(cp.remaining).map((r) => ({ ...r, left: Math.max(0, r.total - (used.get(r.serviceId) ?? 0)) }));
  await tx.clientPackage.update({ where: { id: cp.id }, data: { remaining: remaining as unknown as Prisma.InputJsonValue } });
}

/**
 * Check the sessions a cart wants from the client's packages: each package the client's, not expired or given back,
 * holding the service, with enough left (all the cart's lines on it together). Locks the packages when ringing up.
 * Errors name the line (`items.N.clientPackageId`).
 */
export async function checkPackageUse(tx: Tx, tenantId: string, clientId: string | null, uses: { index: number; clientPackageId: string; serviceId: string; qty: number }[], lock: boolean) {
  const ids = [...new Set(uses.map((u) => u.clientPackageId))];
  for (const id of ids) {
    const mine = uses.filter((u) => u.clientPackageId === id);
    const field = `items.${mine[0]!.index}.clientPackageId`;
    if (!clientId) throw invalid("Choose the client first: the package is theirs", field);
    if (lock) await tx.$queryRaw`SELECT id FROM client_packages WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const cp = await tx.clientPackage.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!cp || cp.clientId !== clientId) throw notFound("Package", field);
    if (cp.expiresAt && cp.expiresAt.getTime() <= Date.now()) throw invalid("This package has expired", field);
    const used = await usedOf(tx, tenantId, cp.id);
    for (const u of mine) {
      const r = remainingOf(cp.remaining).find((x) => x.serviceId === u.serviceId);
      if (!r) throw invalid("This package doesn't include this service", `items.${u.index}.clientPackageId`);
      const want = mine.filter((x) => x.serviceId === u.serviceId).reduce((a, x) => a + x.qty, 0);
      const left = r.total - (used.get(u.serviceId) ?? 0);
      if (want > left) throw invalid(left > 0 ? `Only ${left} left on this package` : "No sessions of this service left on this package", `items.${u.index}.clientPackageId`);
    }
  }
}

const usedError = () =>
  new ConflictException({ code: "PACKAGE_USED", message: "A session of this package has already been used: it can't be given back. Void the visits that used it first." });

/**
 * Bring a sale's packages in line with the sale, inside the transaction that changed it: once it's paid (`sale`)
 * each package bought becomes the client's; a refund (`refund`) of package lines gives back that many unused
 * packages, a void all of them (refused when a session has been used); a void also gives back the sessions the sale
 * used. Safe to call again.
 */
export async function settlePackages(tx: Tx, tenantId: string, saleId: string, reason: Reason): Promise<void> {
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    include: {
      saleItems: { where: { deletedAt: null }, select: { id: true, itemType: true, refId: true, qty: true, clientPackageId: true } },
      payments: { include: { refunds: { where: { deletedAt: null }, select: { saleItemId: true, qty: true } } } },
    },
  });
  if (!sale) return;
  // Sessions this sale used: a void gives them back (a recount), anything else keeps them.
  for (const id of new Set(sale.saleItems.map((i) => i.clientPackageId).filter((x): x is string => Boolean(x)))) await recountPackage(tx, tenantId, id);

  const bought = sale.saleItems.filter((i) => i.itemType === "package");
  if (!bought.length || !sale.clientId) return;
  const tz = { at: new Date() };
  for (const line of bought) {
    const have = await tx.clientPackage.findMany({ where: { tenantId, saleItemId: line.id }, orderBy: { createdAt: "asc" } });
    if (reason === "sale") {
      if (sale.status !== "paid" || have.length) continue;
      const p = await tx.package.findFirst({ where: { tenantId, id: line.refId! } });
      if (!p) continue;
      const names = new Map((await tx.service.findMany({ where: { tenantId, id: { in: itemsOf(p.items).map((x) => x.serviceId) } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
      const remaining: Remaining[] = itemsOf(p.items).map((x) => ({ serviceId: x.serviceId, name: names.get(x.serviceId) ?? "", total: x.qty, left: x.qty }));
      const t0 = tz.at.getTime();
      await tx.clientPackage.createMany({
        data: Array.from({ length: Number(line.qty) }, (_, i) => ({
          createdAt: new Date(t0 + i),
          tenantId,
          clientId: sale.clientId!,
          packageId: p.id,
          saleId: sale.id,
          saleItemId: line.id,
          remaining: remaining as unknown as Prisma.InputJsonValue,
          expiresAt: p.validityDays ? new Date(t0 + p.validityDays * DAY) : null,
        })),
      });
      continue;
    }
    // Given back: as many of this line's packages as were refunded (all on a void), unused ones only.
    const refunded = sale.status === "void" ? Number(line.qty) : sale.payments.flatMap((p) => p.refunds).filter((r) => r.saleItemId === line.id).reduce((a, r) => a + r.qty, 0);
    const live = have.filter((c) => !c.deletedAt);
    const toCancel = refunded - (have.length - live.length);
    if (toCancel <= 0) continue;
    const unused = [];
    for (const c of live) if (!(await usedOf(tx, tenantId, c.id)).size) unused.push(c);
    if (unused.length < toCancel) throw usedError();
    await tx.clientPackage.updateMany({ where: { id: { in: unused.slice(-toCancel).map((c) => c.id) } }, data: { deletedAt: new Date() } });
  }
}

function present(p: Prisma.PackageGetPayload<object>, services: Map<string, { name: string; price: Prisma.Decimal }>, sold: number) {
  const items = itemsOf(p.items).map((x) => ({ serviceId: x.serviceId, name: services.get(x.serviceId)?.name ?? null, qty: x.qty }));
  // What the sessions would cost one by one (to show the saving).
  const worth = itemsOf(p.items).reduce((a, x) => a.plus(new Prisma.Decimal(services.get(x.serviceId)?.price ?? 0).times(x.qty)), new Prisma.Decimal(0));
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    price: money(p.price),
    validityDays: p.validityDays,
    items,
    sessions: items.reduce((a, x) => a + x.qty, 0),
    worth: money(worth),
    isActive: p.isActive,
    sold,
    createdAt: p.createdAt.toISOString(),
  };
}

@Injectable()
export class PackagesService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(a: TenantAuth) {
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "packages" });
  }

  private async services(tx: Tx, tenantId: string, ids: string[]) {
    return new Map((await tx.service.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, name: true, price: true } })).map((s) => [s.id, s]));
  }

  private async view(tx: Tx, tenantId: string, rows: Prisma.PackageGetPayload<object>[]) {
    const svc = await this.services(tx, tenantId, [...new Set(rows.flatMap((p) => itemsOf(p.items).map((x) => x.serviceId)))]);
    const counts = await tx.clientPackage.groupBy({ by: ["packageId"], where: { tenantId, packageId: { in: rows.map((p) => p.id) }, deletedAt: null }, _count: { _all: true } });
    return rows.map((p) => present(p, svc, counts.find((c) => c.packageId === p.id)?._count._all ?? 0));
  }

  /** The services must be this salon's and not deleted. */
  private async checkServices(tx: Tx, tenantId: string, items: PackageItem[]) {
    const ok = new Set((await tx.service.findMany({ where: { tenantId, id: { in: items.map((x) => x.serviceId) }, deletedAt: null }, select: { id: true } })).map((s) => s.id));
    items.forEach((x, i) => {
      if (!ok.has(x.serviceId)) throw notFound("Service", `items.${i}.serviceId`);
    });
  }

  /** GET /packages: active first, then by name; by name or service, or active / not on sale. */
  list(a: TenantAuth, f: PackageListQuery) {
    return this.tx(a, async (tx) => {
      const q = f.q?.trim();
      const rows = await tx.package.findMany({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          ...(f.status ? { isActive: f.status === "active" } : {}),
          ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }] } : {}),
        },
        orderBy: [{ isActive: "desc" }, { name: "asc" }, { id: "asc" }],
        take: 500,
      });
      return { data: await this.view(tx, a.tenantId, rows) };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const p = await tx.package.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!p) throw notFound();
      return (await this.view(tx, a.tenantId, [p]))[0]!;
    });
  }

  async create(a: TenantAuth, d: PackageCreate) {
    const out = await this.tx(a, async (tx) => {
      await this.checkServices(tx, a.tenantId, d.items);
      const p = await tx.package.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          description: d.description ?? null,
          price: new Prisma.Decimal(d.price),
          validityDays: d.validityDays,
          items: d.items as unknown as Prisma.InputJsonValue,
          isActive: d.isActive,
        },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "package.create", entity: "package", entityId: p.id, ip: a.ip, diff: d as unknown as Prisma.InputJsonValue });
      return (await this.view(tx, a.tenantId, [p]))[0]!;
    });
    this.changed(a);
    return out;
  }

  /** PATCH /packages/:id: packages already sold keep the sessions and end date they were sold with. */
  async update(a: TenantAuth, id: string, d: PackageUpdate) {
    const out = await this.tx(a, async (tx) => {
      const p = await tx.package.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!p) throw notFound();
      if (d.items) await this.checkServices(tx, a.tenantId, d.items);
      const next = await tx.package.update({
        where: { id: p.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.price !== undefined ? { price: new Prisma.Decimal(d.price) } : {}),
          ...(d.validityDays !== undefined ? { validityDays: d.validityDays } : {}),
          ...(d.items !== undefined ? { items: d.items as unknown as Prisma.InputJsonValue } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "package.update", entity: "package", entityId: p.id, ip: a.ip, diff: d as unknown as Prisma.InputJsonValue });
      return (await this.view(tx, a.tenantId, [next]))[0]!;
    });
    this.changed(a);
    return out;
  }

  /** DELETE /packages/:id: no longer sold; clients who have it keep using it. */
  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const p = await tx.package.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!p) throw notFound();
      await tx.package.update({ where: { id: p.id }, data: { deletedAt: new Date(), isActive: false } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "package.delete", entity: "package", entityId: p.id, ip: a.ip, diff: { name: p.name } });
    });
    this.changed(a);
  }

  /**
   * GET /clients/:id/packages: the client's packages, newest first, with what's left of each service, when it ends,
   * the invoice it was bought on, and whether it can still be used (`active`, `expired`, `used_up`, `refunded`).
   */
  clientPackages(a: TenantAuth, clientId: string) {
    return this.tx(a, async (tx) => {
      const c = await tx.client.findFirst({ where: { tenantId: a.tenantId, id: clientId, deletedAt: null }, select: { id: true } });
      if (!c) throw notFound("Client");
      const rows = await tx.clientPackage.findMany({
        where: { tenantId: a.tenantId, clientId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 200,
        include: { package: { select: { name: true } }, sale: { select: { invoiceNo: true } } },
      });
      const now = Date.now();
      return {
        data: rows.map((r) => {
          const remaining = remainingOf(r.remaining);
          const status = r.deletedAt ? "refunded" : r.expiresAt && r.expiresAt.getTime() <= now ? "expired" : remaining.every((x) => x.left <= 0) ? "used_up" : "active";
          return {
            id: r.id,
            packageId: r.packageId,
            name: r.package.name,
            remaining,
            left: remaining.reduce((x, y) => x + y.left, 0),
            expiresAt: r.expiresAt?.toISOString() ?? null,
            saleId: r.saleId,
            invoiceNo: r.sale?.invoiceNo ?? null,
            status,
            createdAt: r.createdAt.toISOString(),
          };
        }),
      };
    });
  }
}
