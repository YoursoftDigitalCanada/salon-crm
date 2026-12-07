// Memberships (PLAN.md §2G "memberships", §5.7 membership_plans / client_memberships, Phase 8). Owners and managers set
// up plans ("Gold, 49 a month: 10 % off services, 5 % off products"). The till sells one period of a plan like anything
// else; once the sale is paid the client is a member from then (or, when they already hold that plan, from the end of
// what they have) for a month or a year. While a period runs, the till takes the plan's percent off the client's
// services and products, unless a line has a discount of its own. Refunding or voiding the membership line ends that
// period. Renewing is selling the plan again: nothing is charged by itself (decision in PLAN.md's review log #31).
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { MembershipInterval, MembershipPlanCreate, MembershipPlanListQuery, MembershipPlanUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

type Reason = "sale" | "refund" | "void";
const notFound = (what = "Membership plan", field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
export const invalidMembership = (message: string, field: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });
const money = (d: Prisma.Decimal | string) => new Prisma.Decimal(d).toFixed(2);

export interface Benefits {
  servicesPct: number;
  productsPct: number;
}
export const benefitsOf = (j: Prisma.JsonValue): Benefits => {
  const o = j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  return { servicesPct: Number(o.servicesPct ?? 0) || 0, productsPct: Number(o.productsPct ?? 0) || 0 };
};

/** One period after `from`: the same day and time next month (or year); the 31st falls back to the month's last day. */
export function periodEnd(from: Date, interval: MembershipInterval | string): Date {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  if (interval === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * What the client gets off right now as a member: the best percent off services and off products among the periods
 * running now (two plans don't add up), and the plans they come from.
 */
export async function memberBenefits(tx: Tx, tenantId: string, clientId: string | null, at = new Date()) {
  if (!clientId) return null;
  const live = await tx.clientMembership.findMany({
    where: { tenantId, clientId, deletedAt: null, status: "active", currentPeriodEnd: { gt: at } },
    include: { plan: { select: { id: true, name: true, benefits: true } } },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
  });
  const rows = live.filter((r) => r.startsAt && r.startsAt <= at);
  if (!rows.length) return null;
  let best: Benefits = { servicesPct: 0, productsPct: 0 };
  for (const r of rows) {
    const b = benefitsOf(r.plan.benefits);
    best = { servicesPct: Math.max(best.servicesPct, b.servicesPct), productsPct: Math.max(best.productsPct, b.productsPct) };
  }
  const plans = [...new Map(rows.map((r) => [r.plan.id, r.plan.name])).values()];
  // Member until: the end of the running periods and of any bought to follow straight on from them.
  let until = rows.reduce((x, r) => (r.currentPeriodEnd! > x ? r.currentPeriodEnd! : x), rows[0]!.currentPeriodEnd!);
  for (const r of live) if (r.startsAt && r.startsAt <= until && r.currentPeriodEnd! > until) until = r.currentPeriodEnd!;
  return { ...best, plans, until };
}

/**
 * Bring a sale's memberships in line with the sale, inside the transaction that changed it: once it's paid (`sale`)
 * each membership line makes the client a member for one period; a refund of the line, or a void, ends that period.
 * Safe to call again.
 */
export async function settleMemberships(tx: Tx, tenantId: string, saleId: string, reason: Reason): Promise<void> {
  const sale = await tx.sale.findFirst({
    where: { tenantId, id: saleId },
    include: {
      saleItems: { where: { deletedAt: null, itemType: "membership" }, select: { id: true, refId: true } },
      payments: { include: { refunds: { where: { deletedAt: null }, select: { saleItemId: true, qty: true } } } },
    },
  });
  if (!sale || !sale.saleItems.length || !sale.clientId) return;
  for (const line of sale.saleItems) {
    const have = await tx.clientMembership.findFirst({ where: { tenantId, saleItemId: line.id } });
    if (reason === "sale") {
      if (sale.status !== "paid" || have) continue;
      const plan = await tx.membershipPlan.findFirst({ where: { tenantId, id: line.refId! } });
      if (!plan) continue;
      // Already a member of this plan: the new period follows on from the last one still to come.
      const now = new Date();
      const last = await tx.clientMembership.findFirst({
        where: { tenantId, clientId: sale.clientId, planId: plan.id, deletedAt: null, status: "active", currentPeriodEnd: { gt: now } },
        orderBy: { currentPeriodEnd: "desc" },
      });
      const startsAt = last?.currentPeriodEnd ?? now;
      await tx.clientMembership.create({
        data: { tenantId, clientId: sale.clientId, planId: plan.id, saleId: sale.id, saleItemId: line.id, startsAt, currentPeriodEnd: periodEnd(startsAt, plan.interval) },
      });
      continue;
    }
    const refunded = sale.status === "void" || sale.payments.flatMap((p) => p.refunds).some((r) => r.saleItemId === line.id && r.qty > 0);
    if (refunded && have && !have.deletedAt) await tx.clientMembership.update({ where: { id: have.id }, data: { deletedAt: new Date() } });
  }
}

function present(p: Prisma.MembershipPlanGetPayload<object>, members: number) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    price: money(p.price),
    interval: p.interval as MembershipInterval,
    benefits: benefitsOf(p.benefits),
    isActive: p.isActive,
    /** Clients with a period of this plan running now. */
    members,
    createdAt: p.createdAt.toISOString(),
  };
}

@Injectable()
export class MembershipsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private changed(a: TenantAuth) {
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "memberships" });
  }

  private async view(tx: Tx, tenantId: string, rows: Prisma.MembershipPlanGetPayload<object>[]) {
    const now = new Date();
    const running = await tx.clientMembership.findMany({
      where: { tenantId, planId: { in: rows.map((p) => p.id) }, deletedAt: null, status: "active", startsAt: { lte: now }, currentPeriodEnd: { gt: now } },
      select: { planId: true, clientId: true },
      distinct: ["planId", "clientId"],
    });
    return rows.map((p) => present(p, running.filter((r) => r.planId === p.id).length));
  }

  /** GET /membership-plans: on sale first, then by name; by name or note, or on / off sale. */
  list(a: TenantAuth, f: MembershipPlanListQuery) {
    return this.tx(a, async (tx) => {
      const q = f.q?.trim();
      const rows = await tx.membershipPlan.findMany({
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
      const p = await tx.membershipPlan.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!p) throw notFound();
      return (await this.view(tx, a.tenantId, [p]))[0]!;
    });
  }

  async create(a: TenantAuth, d: MembershipPlanCreate) {
    const out = await this.tx(a, async (tx) => {
      const p = await tx.membershipPlan.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          description: d.description ?? null,
          price: new Prisma.Decimal(d.price),
          interval: d.interval,
          benefits: d.benefits as unknown as Prisma.InputJsonValue,
          isActive: d.isActive,
        },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "membership_plan.create", entity: "membership_plan", entityId: p.id, ip: a.ip, diff: d as unknown as Prisma.InputJsonValue });
      return (await this.view(tx, a.tenantId, [p]))[0]!;
    });
    this.changed(a);
    return out;
  }

  /** PATCH /membership-plans/:id: periods already sold keep their dates; new benefits count from now for every member. */
  async update(a: TenantAuth, id: string, d: MembershipPlanUpdate) {
    const out = await this.tx(a, async (tx) => {
      const p = await tx.membershipPlan.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!p) throw notFound();
      const next = await tx.membershipPlan.update({
        where: { id: p.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.price !== undefined ? { price: new Prisma.Decimal(d.price) } : {}),
          ...(d.interval !== undefined ? { interval: d.interval } : {}),
          ...(d.benefits !== undefined ? { benefits: d.benefits as unknown as Prisma.InputJsonValue } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        },
      });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "membership_plan.update", entity: "membership_plan", entityId: p.id, ip: a.ip, diff: d as unknown as Prisma.InputJsonValue });
      return (await this.view(tx, a.tenantId, [next]))[0]!;
    });
    this.changed(a);
    return out;
  }

  /** DELETE /membership-plans/:id: no longer sold; periods already bought run to their end. */
  async remove(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const p = await tx.membershipPlan.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!p) throw notFound();
      await tx.membershipPlan.update({ where: { id: p.id }, data: { deletedAt: new Date(), isActive: false } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId || null, action: "membership_plan.delete", entity: "membership_plan", entityId: p.id, ip: a.ip, diff: { name: p.name } });
    });
    this.changed(a);
  }

  /**
   * GET /clients/:id/memberships: every period the client bought, newest first: the plan, from and until, the invoice,
   * and whether it is running (`active`), still to come (`upcoming`), over (`ended`) or refunded; with what they get
   * off right now.
   */
  clientMemberships(a: TenantAuth, clientId: string) {
    return this.tx(a, async (tx) => {
      const c = await tx.client.findFirst({ where: { tenantId: a.tenantId, id: clientId, deletedAt: null }, select: { id: true } });
      if (!c) throw notFound("Client");
      const rows = await tx.clientMembership.findMany({
        where: { tenantId: a.tenantId, clientId },
        orderBy: [{ startsAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        take: 200,
        include: { plan: { select: { name: true, benefits: true, interval: true } }, sale: { select: { invoiceNo: true } } },
      });
      const now = new Date();
      const current = await memberBenefits(tx, a.tenantId, clientId, now);
      return {
        current: current ? { servicesPct: current.servicesPct, productsPct: current.productsPct, plans: current.plans, until: current.until.toISOString() } : null,
        data: rows.map((r) => ({
          id: r.id,
          planId: r.planId,
          name: r.plan.name,
          interval: r.plan.interval as MembershipInterval,
          benefits: benefitsOf(r.plan.benefits),
          startsAt: r.startsAt?.toISOString() ?? null,
          endsAt: r.currentPeriodEnd?.toISOString() ?? null,
          saleId: r.saleId,
          invoiceNo: r.sale?.invoiceNo ?? null,
          status:
            r.deletedAt || r.status === "cancelled"
              ? ("refunded" as const)
              : r.startsAt && r.startsAt > now
                ? ("upcoming" as const)
                : r.currentPeriodEnd && r.currentPeriodEnd <= now
                  ? ("ended" as const)
                  : ("active" as const),
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }
}
