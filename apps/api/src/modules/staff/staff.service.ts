import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { StaffCreate, StaffServicesInput, StaffShiftsInput, StaffUpdate, TimeOffCreate, TimeOffUpdate } from "@salon/shared";
import { TIME_OFF_MAX_DAYS } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { MembershipCache } from "../../common/membership-cache";
import { RealtimeService } from "../../common/realtime.service";
import { BillingService } from "../billing/billing.service";
import { assertPlanRoom } from "../billing/limits";
import { PRISMA } from "../../infra/infra.module";

const notFound = (what: string, field?: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found`, ...(field ? { fields: { [field]: [`${what} not found`] } } : {}) });
const toDate = (v: string) => new Date(`${v}T00:00:00Z`);
const fromDate = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

type StaffRow = Prisma.StaffGetPayload<object> & { memberId: string | null };

/** Pay (commission) is only shown to people who manage settings. */
const staffOut = (s: StaffRow, seePay: boolean) => ({
  id: s.id,
  name: s.name,
  title: s.title,
  phone: s.phone,
  email: s.email,
  color: s.color,
  avatarUrl: s.avatarUrl,
  bio: s.bio,
  branchId: s.branchId,
  isBookable: s.isBookable,
  isActive: s.isActive,
  sort: s.sort,
  memberId: s.memberId,
  ...(seePay ? { commissionServicePct: s.commissionServicePct.toString(), commissionProductPct: s.commissionProductPct.toString() } : {}),
});
const shiftOut = (s: Prisma.StaffShiftGetPayload<object>) => ({
  id: s.id,
  weekday: s.weekday,
  startTime: s.startTime,
  endTime: s.endTime,
  breakStart: s.breakStart,
  breakEnd: s.breakEnd,
  validFrom: fromDate(s.validFrom),
  validTo: fromDate(s.validTo),
});
const timeOffOut = (t: Prisma.StaffTimeOffGetPayload<object>) => ({ id: t.id, staffId: t.staffId, startsAt: t.startsAt.toISOString(), endsAt: t.endsAt.toISOString(), reason: t.reason, approvedBy: t.approvedBy });


/**
 * Staff (PLAN.md §6 "Staff"): the people clients book, with their weekly shifts, time off and the services they do.
 * A staff record may be linked to a team member's login; then "my appointments" for that member means this record.
 */
@Injectable()
export class StaffService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly cache: MembershipCache,
    private readonly realtime: RealtimeService,
    private readonly billing: BillingService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  private seePay(a: TenantAuth) {
    return a.perms.includes("settings.manage");
  }

  private async change<T>(a: TenantAuth, action: string, fn: (tx: Tx) => Promise<{ out: T; entityId?: string; diff?: Prisma.InputJsonValue; users?: string[] }>): Promise<T> {
    const users: string[] = [];
    const out = await this.tx(a, async (tx) => {
      const r = await fn(tx);
      users.push(...(r.users ?? []));
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity: "staff", entityId: r.entityId, diff: r.diff, ip: a.ip });
      return r.out;
    });
    // A changed login link changes what that person may see ("own" appointments): drop their cached membership.
    for (const u of new Set(users)) await this.cache.invalidate(a.tenantId, u);
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "staff" });
    return out;
  }

  private async staff(tx: Tx, tenantId: string, id: string) {
    const s = await tx.staff.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!s) throw notFound("Staff member");
    return (await this.withMembers(tx, tenantId, [s]))[0]!;
  }

  /** memberships.staff_id points at the staff record (one login per record): attach that membership's id. */
  private async withMembers(tx: Tx, tenantId: string, rows: Prisma.StaffGetPayload<object>[]): Promise<StaffRow[]> {
    if (!rows.length) return [];
    const links = await tx.membership.findMany({ where: { tenantId, staffId: { in: rows.map((r) => r.id) } }, select: { id: true, staffId: true } });
    const by = new Map(links.map((l) => [l.staffId, l.id]));
    return rows.map((r) => ({ ...r, memberId: by.get(r.id) ?? null }));
  }

  private async checkBranch(tx: Tx, tenantId: string, branchId: string | null | undefined) {
    if (branchId && !(await tx.branch.findFirst({ where: { tenantId, id: branchId, deletedAt: null }, select: { id: true } }))) throw notFound("Branch", "branchId");
  }

  /**
   * Point a staff record at a team member's login (or at none). One login per staff record and one staff record per
   * login, checked under a per-salon lock so two simultaneous links can't both win. Returns the user ids whose access changed.
   */
  private async link(tx: Tx, tenantId: string, staffId: string, memberId: string | null): Promise<string[]> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:staff-links`}, 0))`;
    const touched: string[] = [];
    const current = await tx.membership.findMany({ where: { tenantId, staffId }, select: { id: true, userId: true } });
    if (memberId) {
      const m = await tx.membership.findFirst({ where: { tenantId, id: memberId }, select: { id: true, userId: true, staffId: true } });
      if (!m) throw notFound("Team member", "memberId");
      if (m.staffId && m.staffId !== staffId) {
        const other = await tx.staff.findFirst({ where: { tenantId, id: m.staffId, deletedAt: null }, select: { id: true } });
        if (other) throw new ConflictException({ code: "MEMBER_LINKED", message: "This team member is already linked to another staff profile", fields: { memberId: ["Already linked to another staff profile"] } });
      }
      if (current.some((c) => c.id === m.id)) return [];
      await tx.membership.updateMany({ where: { tenantId, staffId }, data: { staffId: null } });
      await tx.membership.update({ where: { id: m.id }, data: { staffId } });
      await tx.staff.update({ where: { id: staffId }, data: { userId: m.userId } });
      touched.push(m.userId);
    } else {
      await tx.membership.updateMany({ where: { tenantId, staffId }, data: { staffId: null } });
      await tx.staff.update({ where: { id: staffId }, data: { userId: null } });
    }
    return [...touched, ...current.map((c) => c.userId)];
  }

  list(a: TenantAuth, q: { branchId?: string; active?: boolean }) {
    return this.tx(a, async (tx) => ({
      data: (
        await this.withMembers(tx, a.tenantId, await tx.staff.findMany({
          where: {
            tenantId: a.tenantId,
            deletedAt: null,
            // Staff without a branch work at every branch.
            ...(q.branchId ? { OR: [{ branchId: q.branchId }, { branchId: null }] } : {}),
            ...(q.active !== undefined ? { isActive: q.active } : {}),
          },
          orderBy: [{ sort: "asc" }, { createdAt: "asc" }],
        }))
      ).map((s) => staffOut(s, this.seePay(a))),
    }));
  }

  get(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      const [shifts, services] = await Promise.all([
        tx.staffShift.findMany({ where: { tenantId: a.tenantId, staffId: s.id }, orderBy: [{ weekday: "asc" }, { startTime: "asc" }] }),
        tx.staffService.findMany({ where: { tenantId: a.tenantId, staffId: s.id, service: { deletedAt: null } }, orderBy: { createdAt: "asc" } }),
      ]);
      return {
        ...staffOut(s, this.seePay(a)),
        shifts: shifts.map(shiftOut),
        services: services.map((x) => ({ serviceId: x.serviceId, priceOverride: x.priceOverride?.toFixed(2) ?? null, durationOverride: x.durationOverride })),
      };
    });
  }

  async create(a: TenantAuth, d: StaffCreate) {
    const out = await this.change(a, "staff.create", async (tx) => {
      await this.checkBranch(tx, a.tenantId, d.branchId);
      // Phase 16: the plan's staff limit (active staff; Team bills extra staff instead of refusing).
      if (d.isActive ?? true) await assertPlanRoom(tx, a.tenantId, "staff");
      const sort = d.sort ?? (await tx.staff.count({ where: { tenantId: a.tenantId, deletedAt: null } }));
      const s = await tx.staff.create({
        data: {
          tenantId: a.tenantId,
          name: d.name,
          title: d.title ?? null,
          phone: d.phone ?? null,
          email: d.email ?? null,
          color: d.color?.toLowerCase() ?? null,
          bio: d.bio ?? null,
          branchId: d.branchId ?? null,
          commissionServicePct: new Prisma.Decimal(d.commissionServicePct ?? "0"),
          commissionProductPct: new Prisma.Decimal(d.commissionProductPct ?? "0"),
          isBookable: d.isBookable ?? true,
          isActive: d.isActive ?? true,
          sort,
        },
      });
      const users = d.memberId ? await this.link(tx, a.tenantId, s.id, d.memberId) : [];
      return { out: staffOut(await this.staff(tx, a.tenantId, s.id), this.seePay(a)), entityId: s.id, users };
    });
    this.billing.syncItemsLater(a.tenantId);
    return out;
  }

  async update(a: TenantAuth, id: string, d: StaffUpdate) {
    const out = await this.change(a, "staff.update", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      await this.checkBranch(tx, a.tenantId, d.branchId);
      if (d.isActive === true && !s.isActive) await assertPlanRoom(tx, a.tenantId, "staff");
      await tx.staff.update({
        where: { id: s.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.title !== undefined ? { title: d.title } : {}),
          ...(d.phone !== undefined ? { phone: d.phone } : {}),
          ...(d.email !== undefined ? { email: d.email } : {}),
          ...(d.color !== undefined ? { color: d.color?.toLowerCase() ?? null } : {}),
          ...(d.bio !== undefined ? { bio: d.bio } : {}),
          ...(d.branchId !== undefined ? { branchId: d.branchId } : {}),
          ...(d.commissionServicePct !== undefined ? { commissionServicePct: new Prisma.Decimal(d.commissionServicePct) } : {}),
          ...(d.commissionProductPct !== undefined ? { commissionProductPct: new Prisma.Decimal(d.commissionProductPct) } : {}),
          ...(d.isBookable !== undefined ? { isBookable: d.isBookable } : {}),
          ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
          ...(d.sort !== undefined ? { sort: d.sort } : {}),
        },
      });
      const users = d.memberId !== undefined ? await this.link(tx, a.tenantId, s.id, d.memberId) : [];
      return { out: staffOut(await this.staff(tx, a.tenantId, s.id), this.seePay(a)), entityId: s.id, diff: d as Prisma.InputJsonValue, users };
    });
    if (d.isActive !== undefined) this.billing.syncItemsLater(a.tenantId);
    return out;
  }

  /** Leaves the team: no longer bookable, login unlinked; past appointments and sales keep the name. */
  remove(a: TenantAuth, id: string) {
    return this.change(a, "staff.delete", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      const users = await this.link(tx, a.tenantId, s.id, null);
      await tx.staff.update({ where: { id: s.id }, data: { deletedAt: new Date(), isActive: false, isBookable: false } });
      return { out: undefined, entityId: s.id, users };
    });
  }

  setShifts(a: TenantAuth, id: string, d: StaffShiftsInput) {
    return this.change(a, "staff.shifts", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      await tx.staffShift.deleteMany({ where: { tenantId: a.tenantId, staffId: s.id } });
      if (d.shifts.length) {
        await tx.staffShift.createMany({
          data: d.shifts.map((x) => ({
            tenantId: a.tenantId,
            staffId: s.id,
            weekday: x.weekday,
            startTime: x.startTime,
            endTime: x.endTime,
            breakStart: x.breakStart ?? null,
            breakEnd: x.breakEnd ?? null,
            validFrom: x.validFrom ? toDate(x.validFrom) : null,
            validTo: x.validTo ? toDate(x.validTo) : null,
          })),
        });
      }
      const shifts = await tx.staffShift.findMany({ where: { tenantId: a.tenantId, staffId: s.id }, orderBy: [{ weekday: "asc" }, { startTime: "asc" }] });
      return { out: { shifts: shifts.map(shiftOut) }, entityId: s.id };
    });
  }

  setServices(a: TenantAuth, id: string, d: StaffServicesInput) {
    return this.change(a, "staff.services", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      const ids = d.services.map((x) => x.serviceId);
      if (ids.length && (await tx.service.count({ where: { tenantId: a.tenantId, id: { in: ids }, deletedAt: null } })) !== ids.length) throw notFound("Service", "services");
      await tx.staffService.deleteMany({ where: { tenantId: a.tenantId, staffId: s.id, serviceId: { notIn: ids } } });
      for (const x of d.services) {
        const data = { priceOverride: x.priceOverride == null ? null : new Prisma.Decimal(x.priceOverride), durationOverride: x.durationOverride ?? null };
        await tx.staffService.upsert({ where: { staffId_serviceId: { staffId: s.id, serviceId: x.serviceId } }, create: { tenantId: a.tenantId, staffId: s.id, serviceId: x.serviceId, ...data }, update: data });
      }
      const rows = await tx.staffService.findMany({ where: { tenantId: a.tenantId, staffId: s.id }, orderBy: { createdAt: "asc" } });
      return { out: { services: rows.map((x) => ({ serviceId: x.serviceId, priceOverride: x.priceOverride?.toFixed(2) ?? null, durationOverride: x.durationOverride })) }, entityId: s.id };
    });
  }

  listTimeOff(a: TenantAuth, id: string, q: { from?: string }) {
    return this.tx(a, async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      const rows = await tx.staffTimeOff.findMany({
        where: { tenantId: a.tenantId, staffId: s.id, deletedAt: null, ...(q.from ? { endsAt: { gt: new Date(q.from) } } : {}) },
        orderBy: { startsAt: "asc" },
      });
      return { data: rows.map(timeOffOut) };
    });
  }

  addTimeOff(a: TenantAuth, id: string, d: TimeOffCreate) {
    return this.change(a, "staff.time_off.create", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      // Added by a manager, so it is approved by them.
      const t = await tx.staffTimeOff.create({ data: { tenantId: a.tenantId, staffId: s.id, startsAt: new Date(d.startsAt), endsAt: new Date(d.endsAt), reason: d.reason ?? null, approvedBy: a.userId } });
      return { out: timeOffOut(t), entityId: t.id };
    });
  }

  updateTimeOff(a: TenantAuth, id: string, timeOffId: string, d: TimeOffUpdate) {
    return this.change(a, "staff.time_off.update", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      const t = await tx.staffTimeOff.findFirst({ where: { tenantId: a.tenantId, staffId: s.id, id: timeOffId, deletedAt: null } });
      if (!t) throw notFound("Time off");
      const startsAt = d.startsAt ? new Date(d.startsAt) : t.startsAt;
      const endsAt = d.endsAt ? new Date(d.endsAt) : t.endsAt;
      const ms = endsAt.getTime() - startsAt.getTime();
      if (ms <= 0) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Ends before it starts", fields: { endsAt: ["Ends before it starts"] } });
      if (ms > TIME_OFF_MAX_DAYS * 86_400_000) throw new BadRequestException({ code: "VALIDATION_ERROR", message: `At most ${TIME_OFF_MAX_DAYS} days`, fields: { endsAt: [`At most ${TIME_OFF_MAX_DAYS} days`] } });
      const next = await tx.staffTimeOff.update({ where: { id: t.id }, data: { startsAt, endsAt, ...(d.reason !== undefined ? { reason: d.reason } : {}) } });
      return { out: timeOffOut(next), entityId: t.id };
    });
  }

  removeTimeOff(a: TenantAuth, id: string, timeOffId: string) {
    return this.change(a, "staff.time_off.delete", async (tx) => {
      const s = await this.staff(tx, a.tenantId, id);
      const n = await tx.staffTimeOff.updateMany({ where: { tenantId: a.tenantId, staffId: s.id, id: timeOffId, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!n.count) throw notFound("Time off");
      return { out: undefined, entityId: timeOffId };
    });
  }
}
