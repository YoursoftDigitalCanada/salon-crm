import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { ResourceCreate, ResourceUpdate, ServiceCategoryCreate, ServiceCategoryUpdate, ServiceCreate, ServiceUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

const notFound = (what: string, field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });

const serviceInclude = { category: { select: { name: true } }, serviceResources: { select: { resourceId: true } } } as const;
type ServiceRow = Prisma.ServiceGetPayload<{ include: typeof serviceInclude }>;
/** What a service pays its stylist is only shown to people who manage settings (as staff pay). */
const serviceOut = (s: ServiceRow, seePay = false) => ({
  id: s.id,
  name: s.name,
  description: s.description,
  categoryId: s.categoryId,
  category: s.category?.name ?? null,
  durationMin: s.durationMin,
  bufferBeforeMin: s.bufferBeforeMin,
  bufferAfterMin: s.bufferAfterMin,
  price: s.price.toFixed(2),
  priceType: s.priceType,
  taxRateId: s.taxRateId,
  color: s.color,
  capacity: s.capacity,
  onlineBookable: s.onlineBookable,
  depositOverride: s.depositOverride,
  imageUrl: s.imageUrl,
  isActive: s.isActive,
  sort: s.sort,
  sacCode: s.sacCode,
  rebookIntervalDays: s.rebookIntervalDays,
  resourceIds: s.serviceResources.map((r) => r.resourceId).sort(),
  ...(seePay ? { commissionFixed: s.commissionFixed?.toFixed(2) ?? null } : {}),
});
const categoryOut = (c: Prisma.ServiceCategoryGetPayload<object>) => ({ id: c.id, name: c.name, sort: c.sort });
const resourceOut = (r: Prisma.ResourceGetPayload<object>) => ({ id: r.id, name: r.name, type: r.type, branchId: r.branchId });

/**
 * The service menu (PLAN.md §6 "Services"): categories, services and the rooms/chairs/machines they need. The whole salon
 * reads it (booking, POS, the AI receptionist); changing it needs `settings.manage`.
 */
@Injectable()
export class CatalogService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private async change<T>(a: TenantAuth, area: string, action: string, fn: (tx: Tx) => Promise<{ out: T; entityId?: string; diff?: Prisma.InputJsonValue }>): Promise<T> {
    const out = await this.tx(a, async (tx) => {
      const r = await fn(tx);
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity: area, entityId: r.entityId, diff: r.diff, ip: a.ip });
      return r.out;
    });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area });
    return out;
  }

  /* ---------------- categories ---------------- */

  /** Names are unique per salon, ignoring case (two "Hair" sections would confuse clients). */
  private async uniqueCategoryName(tx: Tx, tenantId: string, name: string, except?: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:category-names`}, 0))`;
    const clash = await tx.serviceCategory.findFirst({ where: { tenantId, deletedAt: null, name: { equals: name, mode: "insensitive" }, ...(except ? { id: { not: except } } : {}) } });
    if (clash) throw new ConflictException({ code: "NAME_TAKEN", message: "A category with this name already exists", fields: { name: ["A category with this name already exists"] } });
  }

  listCategories(a: TenantAuth) {
    return this.tx(a, async (tx) => ({
      data: (await tx.serviceCategory.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }] })).map(categoryOut),
    }));
  }

  createCategory(a: TenantAuth, d: ServiceCategoryCreate) {
    return this.change(a, "services", "service_category.create", async (tx) => {
      await this.uniqueCategoryName(tx, a.tenantId, d.name);
      const sort = d.sort ?? (await tx.serviceCategory.count({ where: { tenantId: a.tenantId, deletedAt: null } }));
      const c = await tx.serviceCategory.create({ data: { tenantId: a.tenantId, name: d.name, sort } });
      return { out: categoryOut(c), entityId: c.id };
    });
  }

  updateCategory(a: TenantAuth, id: string, d: ServiceCategoryUpdate) {
    return this.change(a, "services", "service_category.update", async (tx) => {
      const c = await tx.serviceCategory.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!c) throw notFound("Category");
      if (d.name !== undefined) await this.uniqueCategoryName(tx, a.tenantId, d.name, c.id);
      const next = await tx.serviceCategory.update({ where: { id: c.id }, data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.sort !== undefined ? { sort: d.sort } : {}) } });
      return { out: categoryOut(next), entityId: c.id };
    });
  }

  /** Its services stay, without a category. */
  removeCategory(a: TenantAuth, id: string) {
    return this.change(a, "services", "service_category.delete", async (tx) => {
      const n = await tx.serviceCategory.updateMany({ where: { tenantId: a.tenantId, id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!n.count) throw notFound("Category");
      await tx.service.updateMany({ where: { tenantId: a.tenantId, categoryId: id }, data: { categoryId: null } });
      return { out: undefined, entityId: id };
    });
  }

  /* ---------------- services ---------------- */

  private async service(tx: Tx, tenantId: string, id: string) {
    const s = await tx.service.findFirst({ where: { tenantId, id, deletedAt: null }, include: serviceInclude });
    if (!s) throw notFound("Service");
    return s;
  }

  /** Ids the caller sent must be this salon's live rows; anything else reads as "not found", never as someone else's. */
  private async checkRefs(tx: Tx, tenantId: string, d: { categoryId?: string | null; taxRateId?: string | null; resourceIds?: string[] }) {
    if (d.categoryId && !(await tx.serviceCategory.findFirst({ where: { tenantId, id: d.categoryId, deletedAt: null }, select: { id: true } }))) throw notFound("Category", "categoryId");
    if (d.taxRateId && !(await tx.taxRate.findFirst({ where: { tenantId, id: d.taxRateId, deletedAt: null }, select: { id: true } }))) throw notFound("Tax rate", "taxRateId");
    if (d.resourceIds?.length) {
      const n = await tx.resource.count({ where: { tenantId, id: { in: d.resourceIds }, deletedAt: null } });
      if (n !== d.resourceIds.length) throw notFound("Resource", "resourceIds");
    }
  }

  private async setResources(tx: Tx, tenantId: string, serviceId: string, ids: string[]) {
    await tx.serviceResource.deleteMany({ where: { tenantId, serviceId, resourceId: { notIn: ids } } });
    const have = new Set((await tx.serviceResource.findMany({ where: { tenantId, serviceId }, select: { resourceId: true } })).map((r) => r.resourceId));
    const add = ids.filter((id) => !have.has(id));
    if (add.length) await tx.serviceResource.createMany({ data: add.map((resourceId) => ({ tenantId, serviceId, resourceId })) });
  }

  listServices(a: TenantAuth, q: { categoryId?: string; active?: boolean }) {
    return this.tx(a, async (tx) => ({
      data: (
        await tx.service.findMany({
          where: { tenantId: a.tenantId, deletedAt: null, ...(q.categoryId ? { categoryId: q.categoryId } : {}), ...(q.active !== undefined ? { isActive: q.active } : {}) },
          include: serviceInclude,
          orderBy: [{ sort: "asc" }, { createdAt: "asc" }],
        })
      ).map((s) => serviceOut(s, a.perms.includes("settings.manage"))),
    }));
  }

  getService(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => serviceOut(await this.service(tx, a.tenantId, id), a.perms.includes("settings.manage")));
  }

  createService(a: TenantAuth, d: ServiceCreate) {
    return this.change(a, "services", "service.create", async (tx) => {
      await this.checkRefs(tx, a.tenantId, d);
      // No tax rate given: the salon's default applies, as for services made in the setup wizard.
      const taxRateId = d.taxRateId !== undefined ? d.taxRateId : ((await tx.taxRate.findFirst({ where: { tenantId: a.tenantId, isDefault: true, deletedAt: null }, select: { id: true } }))?.id ?? null);
      const sort = (await tx.service.aggregate({ where: { tenantId: a.tenantId, deletedAt: null }, _max: { sort: true } }))._max.sort;
      const s = await tx.service.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          description: d.description ?? null,
          categoryId: d.categoryId ?? null,
          durationMin: d.durationMin,
          bufferBeforeMin: d.bufferBeforeMin ?? 0,
          bufferAfterMin: d.bufferAfterMin ?? 0,
          price: new Prisma.Decimal(d.priceType === "free" ? "0" : d.price),
          priceType: d.priceType ?? "fixed",
          taxRateId,
          color: d.color?.toLowerCase() ?? null,
          capacity: d.capacity ?? 1,
          onlineBookable: d.onlineBookable ?? true,
          depositOverride: d.depositOverride ?? Prisma.DbNull,
          isActive: d.isActive ?? true,
          sacCode: d.sacCode ?? null,
          rebookIntervalDays: d.rebookIntervalDays ?? null,
          commissionFixed: d.commissionFixed ? new Prisma.Decimal(d.commissionFixed) : null,
          sort: sort === null ? 0 : sort + 1,
        },
      });
      if (d.resourceIds) await this.setResources(tx, a.tenantId, s.id, d.resourceIds);
      return { out: serviceOut(await this.service(tx, a.tenantId, s.id), true), entityId: s.id };
    });
  }

  updateService(a: TenantAuth, id: string, d: ServiceUpdate) {
    return this.change(a, "services", "service.update", async (tx) => {
      const s = await this.service(tx, a.tenantId, id);
      await this.checkRefs(tx, a.tenantId, d);
      const priceType = d.priceType ?? s.priceType;
      await tx.service.update({
        where: { id: s.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.categoryId !== undefined ? { categoryId: d.categoryId } : {}),
          ...(d.durationMin !== undefined ? { durationMin: d.durationMin } : {}),
          ...(d.bufferBeforeMin !== undefined ? { bufferBeforeMin: d.bufferBeforeMin } : {}),
          ...(d.bufferAfterMin !== undefined ? { bufferAfterMin: d.bufferAfterMin } : {}),
          ...(priceType === "free" ? { price: new Prisma.Decimal(0) } : d.price !== undefined ? { price: new Prisma.Decimal(d.price) } : {}),
          ...(d.priceType !== undefined ? { priceType: d.priceType } : {}),
          ...(d.taxRateId !== undefined ? { taxRateId: d.taxRateId } : {}),
          ...(d.color !== undefined ? { color: d.color?.toLowerCase() ?? null } : {}),
          ...(d.capacity !== undefined ? { capacity: d.capacity } : {}),
          ...(d.onlineBookable !== undefined ? { onlineBookable: d.onlineBookable } : {}),
          ...(d.depositOverride !== undefined ? { depositOverride: d.depositOverride ?? Prisma.DbNull } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          ...(d.sacCode !== undefined ? { sacCode: d.sacCode } : {}),
          ...(d.rebookIntervalDays !== undefined ? { rebookIntervalDays: d.rebookIntervalDays } : {}),
          ...(d.commissionFixed !== undefined ? { commissionFixed: d.commissionFixed ? new Prisma.Decimal(d.commissionFixed) : null } : {}),
        },
      });
      if (d.resourceIds) await this.setResources(tx, a.tenantId, s.id, d.resourceIds);
      return { out: serviceOut(await this.service(tx, a.tenantId, s.id), true), entityId: s.id, diff: d as Prisma.InputJsonValue };
    });
  }

  /** Booked history keeps pointing at it; it just leaves the menu. */
  removeService(a: TenantAuth, id: string) {
    return this.change(a, "services", "service.delete", async (tx) => {
      const n = await tx.service.updateMany({ where: { tenantId: a.tenantId, id, deletedAt: null }, data: { deletedAt: new Date(), isActive: false } });
      if (!n.count) throw notFound("Service");
      return { out: undefined, entityId: id };
    });
  }

  /** The menu order: the listed services first, in this order; the rest keep their relative order after them. */
  reorderServices(a: TenantAuth, ids: string[]) {
    return this.change(a, "services", "service.reorder", async (tx) => {
      const all = await tx.service.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ sort: "asc" }, { createdAt: "asc" }], select: { id: true } });
      const known = new Set(all.map((s) => s.id));
      if (ids.some((id) => !known.has(id))) throw notFound("Service", "ids");
      const listed = new Set(ids);
      const order = [...ids, ...all.map((s) => s.id).filter((id) => !listed.has(id))];
      for (const [sort, sid] of order.entries()) await tx.service.update({ where: { id: sid }, data: { sort } });
      return { out: { ids: order } };
    });
  }

  /* ---------------- resources ---------------- */

  listResources(a: TenantAuth, q: { branchId?: string }) {
    return this.tx(a, async (tx) => ({
      data: (
        await tx.resource.findMany({
          // A branch sees its own resources and the ones shared by every branch.
          where: { tenantId: a.tenantId, deletedAt: null, ...(q.branchId ? { OR: [{ branchId: q.branchId }, { branchId: null }] } : {}) },
          orderBy: [{ name: "asc" }],
        })
      ).map(resourceOut),
    }));
  }

  private async checkBranch(tx: Tx, tenantId: string, branchId: string | null | undefined) {
    if (branchId && !(await tx.branch.findFirst({ where: { tenantId, id: branchId, deletedAt: null }, select: { id: true } }))) throw notFound("Branch", "branchId");
  }

  createResource(a: TenantAuth, d: ResourceCreate) {
    return this.change(a, "resources", "resource.create", async (tx) => {
      await this.checkBranch(tx, a.tenantId, d.branchId);
      const r = await tx.resource.create({ data: { tenantId: a.tenantId, name: d.name, type: d.type ?? null, branchId: d.branchId ?? null } });
      return { out: resourceOut(r), entityId: r.id };
    });
  }

  updateResource(a: TenantAuth, id: string, d: ResourceUpdate) {
    return this.change(a, "resources", "resource.update", async (tx) => {
      const r = await tx.resource.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!r) throw notFound("Resource");
      await this.checkBranch(tx, a.tenantId, d.branchId);
      const next = await tx.resource.update({
        where: { id: r.id },
        data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.type !== undefined ? { type: d.type } : {}), ...(d.branchId !== undefined ? { branchId: d.branchId } : {}) },
      });
      return { out: resourceOut(next), entityId: r.id };
    });
  }

  /** Services stop needing it. */
  removeResource(a: TenantAuth, id: string) {
    return this.change(a, "resources", "resource.delete", async (tx) => {
      const n = await tx.resource.updateMany({ where: { tenantId: a.tenantId, id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!n.count) throw notFound("Resource");
      await tx.serviceResource.deleteMany({ where: { tenantId: a.tenantId, resourceId: id } });
      return { out: undefined, entityId: id };
    });
  }
}
