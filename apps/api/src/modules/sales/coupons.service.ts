// Coupons (PLAN.md §2G "Discounts (line/cart, % or fixed, coupon codes)", §8 API "CRUD /coupons", Phase 8): codes the
// salon hands out — 10 % off, or an amount off — on the whole cart or only its services or only its products, from a
// least spend, between two days (the salon's dates), at most N times. The till takes a code; the sale counts the use
// in the same transaction (the coupon row is locked), and voiding the sale gives the use back.
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { PG, pgErrorCode, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { fromCents, localDate, localToInstant, toCents } from "@salon/domain";
import type { CouponCreate, CouponListQuery, CouponScope, CouponUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Coupon not found" });
const invalid = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const money = (d: Prisma.Decimal) => d.toFixed(2);

type CouponRow = Prisma.CouponGetPayload<object>;
export type CouponStatus = "active" | "paused" | "scheduled" | "expired" | "used_up";

const scopeOf = (c: CouponRow): CouponScope => {
  const s = (c.appliesTo as { items?: string } | null)?.items;
  return s === "services" || s === "products" ? s : "all";
};

export function couponStatus(c: CouponRow, now = Date.now()): CouponStatus {
  if (!c.isActive) return "paused";
  if (c.maxUses !== null && c.usedCount >= c.maxUses) return "used_up";
  if (c.validTo && c.validTo.getTime() <= now) return "expired";
  if (c.validFrom && c.validFrom.getTime() > now) return "scheduled";
  return "active";
}

/** A day of the salon as the instant it starts (the last day is kept as the start of the day after it). */
const dayStart = (date: string, tz: string) => new Date(localToInstant(date, 0, tz) ?? Date.parse(`${date}T00:00:00Z`));
const dayAfter = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function present(c: CouponRow, tz: string) {
  return {
    id: c.id,
    code: c.code,
    type: c.type,
    value: money(c.value),
    minSpend: money(c.minSpend),
    maxUses: c.maxUses,
    usedCount: c.usedCount,
    validFrom: c.validFrom ? localDate(c.validFrom.getTime(), tz) : null,
    validTo: c.validTo ? localDate(c.validTo.getTime() - 1, tz) : null,
    appliesTo: scopeOf(c),
    description: c.description,
    isActive: c.isActive,
    status: couponStatus(c),
    createdAt: c.createdAt.toISOString(),
  };
}
export type CouponView = ReturnType<typeof present>;

/** The lines of a cart a coupon looks at: their key, what they are and what is left on them after their own discount. */
export interface CartLine {
  key: string;
  type: "service" | "product";
  afterLineCents: number;
}

/**
 * The coupon a cart brings, checked against the cart: which lines it takes money off. With `lock`, the coupon row is
 * locked until the sale is saved (two tills can't use the last use at once). Each refusal says why, on `couponCode`.
 */
export async function couponForCart(tx: Tx, tenantId: string, code: string, lines: CartLine[], opts: { lock: boolean; tz: string }) {
  if (opts.lock) await tx.$queryRaw`SELECT id FROM coupons WHERE tenant_id = ${tenantId}::uuid AND code = ${code}::citext AND deleted_at IS NULL FOR UPDATE`;
  const c = await tx.coupon.findFirst({ where: { tenantId, code, deletedAt: null } });
  if (!c) throw invalid("No coupon with this code", "couponCode");
  const status = couponStatus(c);
  if (status === "paused") throw invalid("This coupon is paused", "couponCode");
  if (status === "used_up") throw invalid("This coupon has been used up", "couponCode");
  if (status === "expired") throw invalid(`This coupon ended on ${localDate(c.validTo!.getTime() - 1, opts.tz)}`, "couponCode");
  if (status === "scheduled") throw invalid(`This coupon starts on ${localDate(c.validFrom!.getTime(), opts.tz)}`, "couponCode");
  const scope = scopeOf(c);
  const keys = lines.filter((l) => scope === "all" || (scope === "services" ? l.type === "service" : l.type === "product")).map((l) => l.key);
  if (!keys.length) throw invalid(scope === "services" ? "This coupon is for services: there are none in the cart" : "This coupon is for products: there are none in the cart", "couponCode");
  const spend = lines.reduce((a, l) => a + l.afterLineCents, 0);
  const min = toCents(c.minSpend.toString());
  if (spend < min) throw invalid(`Spend at least ${fromCents(min)} to use this coupon`, "couponCode");
  return {
    coupon: c,
    keys,
    discount: c.type === "percent" ? ({ type: "percent", value: c.value.toString() } as const) : ({ type: "fixed", cents: toCents(c.value.toString()) } as const),
  };
}

@Injectable()
export class CouponsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private async tx<T>(a: TenantAuth, fn: (tx: Tx, tz: string) => Promise<T>): Promise<T> {
    try {
      return await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => fn(tx, (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } })).timezone),
        { userId: a.userId },
      );
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation)
        throw new ConflictException({ code: "CODE_TAKEN", message: "Another coupon has this code", fields: { code: ["Another coupon has this code"] } });
      throw err;
    }
  }

  private changed(a: TenantAuth) {
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "coupons" });
  }

  /** GET /coupons: newest first; by code or note, or by status. */
  list(a: TenantAuth, f: CouponListQuery) {
    return this.tx(a, async (tx, tz) => {
      const q = f.q?.trim();
      const rows = await tx.coupon.findMany({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          ...(q ? { OR: [{ code: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }] } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 500,
      });
      return { data: rows.map((c) => present(c, tz)).filter((c) => !f.status || c.status === f.status) };
    });
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx, tz) => {
      const c = await tx.coupon.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!c) throw notFound();
      return present(c, tz);
    });
  }

  async create(a: TenantAuth, d: CouponCreate) {
    const out = await this.tx(a, async (tx, tz) => {
      const c = await tx.coupon.create({
        data: {
          tenantId: a.tenantId,
          code: d.code,
          type: d.type,
          value: new Prisma.Decimal(d.value),
          minSpend: new Prisma.Decimal(d.minSpend),
          maxUses: d.maxUses,
          validFrom: d.validFrom ? dayStart(d.validFrom, tz) : null,
          validTo: d.validTo ? dayStart(dayAfter(d.validTo), tz) : null,
          appliesTo: { items: d.appliesTo },
          description: d.description ?? null,
          isActive: d.isActive,
        },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "coupon.create", entity: "coupon", entityId: c.id, ip: a.ip, diff: d as unknown as Prisma.InputJsonValue });
      return present(c, tz);
    });
    this.changed(a);
    return out;
  }

  /** PATCH /coupons/:id: the result is checked as a whole (a percent coupon at most 100 %, the days in order). */
  async update(a: TenantAuth, id: string, d: CouponUpdate) {
    const out = await this.tx(a, async (tx, tz) => {
      await tx.$queryRaw`SELECT id FROM coupons WHERE tenant_id = ${a.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
      const c = await tx.coupon.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!c) throw notFound();
      const now = present(c, tz);
      const type = d.type ?? c.type;
      const value = d.value !== undefined ? new Prisma.Decimal(d.value) : c.value;
      if (type === "percent" && value.gt(100)) throw invalid("At most 100 %", "value");
      const from = d.validFrom !== undefined ? d.validFrom : now.validFrom;
      const to = d.validTo !== undefined ? d.validTo : now.validTo;
      if (from && to && to < from) throw invalid("On or after the first day", "validTo");
      if (d.maxUses !== undefined && d.maxUses !== null && d.maxUses < c.usedCount) throw invalid(`Already used ${c.usedCount} times`, "maxUses");
      const next = await tx.coupon.update({
        where: { id: c.id },
        data: {
          ...(d.code !== undefined ? { code: d.code } : {}),
          ...(d.type !== undefined ? { type: d.type } : {}),
          ...(d.value !== undefined ? { value } : {}),
          ...(d.minSpend !== undefined ? { minSpend: new Prisma.Decimal(d.minSpend) } : {}),
          ...(d.maxUses !== undefined ? { maxUses: d.maxUses } : {}),
          ...(d.validFrom !== undefined ? { validFrom: d.validFrom ? dayStart(d.validFrom, tz) : null } : {}),
          ...(d.validTo !== undefined ? { validTo: d.validTo ? dayStart(dayAfter(d.validTo), tz) : null } : {}),
          ...(d.appliesTo !== undefined ? { appliesTo: { items: d.appliesTo } } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "coupon.update", entity: "coupon", entityId: c.id, ip: a.ip, diff: d as unknown as Prisma.InputJsonValue });
      return present(next, tz);
    });
    this.changed(a);
    return out;
  }

  /** DELETE /coupons/:id: it stops working; past sales keep showing its code, and the code can be used again. */
  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const c = await tx.coupon.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!c) throw notFound();
      await tx.coupon.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "coupon.delete", entity: "coupon", entityId: c.id, ip: a.ip, diff: { code: c.code, usedCount: c.usedCount } });
    });
    this.changed(a);
  }
}
