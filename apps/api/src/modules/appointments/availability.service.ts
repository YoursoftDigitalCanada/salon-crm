import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  type AvailabilityInput,
  availableSlots,
  type Busy,
  type ClosedReason,
  type Interval,
  localDate,
  type Slot,
  weekdayOf,
} from "@salon/domain";
import type { AvailabilityQuery } from "@salon/shared";
import type { Redis } from "ioredis";
import type { TenantAuth } from "../../common/auth-context";
import { PRISMA, REDIS } from "../../infra/infra.module";

/**
 * Staff booking from the dashboard: any free time from now on, as far ahead as the calendar goes. The salon's
 * minimum notice and advance limit are rules for clients booking online (Settings → Booking policy says so).
 */
export type BookingMode = "staff" | "online";
const STAFF_LIMITS = { minNoticeMin: 0, maxAdvanceDays: 730 };
const CACHE_SECONDS = 30;
const DAY = 86_400_000;

export interface Loaded {
  input: AvailabilityInput;
  branchId: string;
  timezone: string;
  /** Per staff member, per service: the price they charge. */
  prices: Map<string, Map<string, Prisma.Decimal>>;
  services: Map<string, { durationMin: number; name: string }>;
}

export interface AvailabilityResult {
  date: string;
  timezone: string;
  branchId: string;
  reason: ClosedReason;
  slots: { time: string; startsAt: string; endsAt: string; staffIds: string[] }[];
}

const notFound = (what: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** Who a caller may book for: everyone with `appointments.all`, only themself with `appointments.own`. */
export function staffScope(a: TenantAuth, staffId: string | null | undefined): string | "any" {
  const wanted = !staffId || staffId === "any" ? "any" : staffId;
  if (a.perms.includes("appointments.all")) return wanted;
  if (a.perms.includes("appointments.own") && a.staffId) {
    if (wanted === "any" || wanted === a.staffId) return a.staffId;
    throw new ForbiddenException({
      code: "FORBIDDEN",
      message: "You can only book your own appointments",
    });
  }
  throw new ForbiddenException({
    code: "FORBIDDEN",
    message: "Missing permission: appointments.all",
  });
}

/**
 * PLAN.md §8: loads what the slot engine needs from the database (hours, closures, policy, staff, shifts, time off,
 * existing bookings with their buffers, rooms) and runs it. Results are cached for 30 s per salon, branch and date,
 * and the cache is cleared whenever a booking on that date changes.
 */
@Injectable()
export class AvailabilityService {
  private readonly log = new Logger(AvailabilityService.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async branchFor(tx: Tx, tenantId: string, branchId?: string) {
    const b = branchId
      ? await tx.branch.findFirst({ where: { tenantId, id: branchId, deletedAt: null } })
      : ((await tx.branch.findFirst({ where: { tenantId, isDefault: true, deletedAt: null } })) ??
        (await tx.branch.findFirst({
          where: { tenantId, deletedAt: null },
          orderBy: { createdAt: "asc" },
        })));
    if (!b) throw notFound("Branch");
    return b;
  }

  /** Everything the engine needs for one branch, date and chain of services, read inside `tx`. */
  async load(
    tx: Tx,
    tenantId: string,
    q: {
      branchId?: string;
      date: string;
      serviceIds: string[];
      staffId: string | "any";
      now: number;
      mode: BookingMode;
    },
  ): Promise<Loaded> {
    const branch = await this.branchFor(tx, tenantId, q.branchId);
    const tz = branch.timezone;

    const rows = await tx.service.findMany({
      where: { tenantId, id: { in: q.serviceIds }, deletedAt: null, isActive: true },
      include: { serviceResources: { select: { resourceId: true } } },
    });
    const byId = new Map(rows.map((s) => [s.id, s]));
    for (const id of q.serviceIds) if (!byId.has(id)) throw notFound("Service");
    if (
      q.staffId !== "any" &&
      !(await tx.staff.findFirst({
        where: { tenantId, id: q.staffId, deletedAt: null },
        select: { id: true },
      }))
    )
      throw notFound("Staff member");

    const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });
    const day = new Date(`${q.date}T00:00:00Z`);
    // One transaction is one connection: its queries run one after another (pg refuses overlapping ones).
    const hours = await tx.businessHour.findFirst({
      where: { tenantId, branchId: branch.id, weekday: weekdayOf(q.date) },
    });
    const closure = await tx.closure.findFirst({
      where: {
        tenantId,
        deletedAt: null,
        OR: [{ branchId: null }, { branchId: branch.id }],
        startsOn: { lte: day },
        endsOn: { gte: day },
      },
      select: { id: true },
    });

    const staff = await tx.staff.findMany({
      where: {
        tenantId,
        deletedAt: null,
        isActive: true,
        isBookable: true,
        OR: [{ branchId: null }, { branchId: branch.id }],
        ...(q.staffId !== "any" ? { id: q.staffId } : {}),
      },
      orderBy: [{ sort: "asc" }, { name: "asc" }],
      select: { id: true },
    });
    const staffIds = staff.map((s) => s.id);
    // Wide enough for any zone (−12 h … +14 h) plus the longest buffers.
    const from = new Date(day.getTime() - 1.5 * DAY);
    const to = new Date(day.getTime() + 2.5 * DAY);
    const offered = await tx.staffService.findMany({
      where: { tenantId, staffId: { in: staffIds }, serviceId: { in: q.serviceIds } },
    });
    const shifts = await tx.staffShift.findMany({ where: { tenantId, staffId: { in: staffIds } } });
    const timeOff = await tx.staffTimeOff.findMany({
      where: {
        tenantId,
        staffId: { in: staffIds },
        deletedAt: null,
        startsAt: { lt: to },
        endsAt: { gt: from },
      },
    });
    const busy = await tx.$queryRaw<
      {
        staff_id: string;
        resource_id: string | null;
        lo: Date;
        hi: Date;
        blocks_staff: boolean;
      }[]
    >`
        SELECT staff_id, resource_id, lower(blocked_range) AS lo, upper(blocked_range) AS hi, blocks_staff
          FROM appointment_items
         WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL AND status NOT IN ('cancelled', 'no_show')
           AND blocked_range && tstzrange(${from}, ${to}, '[)')
           AND (staff_id = ANY(${staffIds}::uuid[]) OR resource_id IS NOT NULL)`;
    // A class takes its stylist's whole time (with the service's buffers), however many have joined.
    const classes = await tx.$queryRaw<{ staff_id: string; lo: Date; hi: Date }[]>`
        SELECT c.staff_id, c.starts_at - make_interval(mins => s.buffer_before_min) AS lo,
               c.ends_at + make_interval(mins => s.buffer_after_min) AS hi
          FROM class_sessions c JOIN services s ON s.id = c.service_id
         WHERE c.tenant_id = ${tenantId}::uuid AND c.deleted_at IS NULL
           AND c.staff_id = ANY(${staffIds}::uuid[]) AND c.starts_at < ${to} AND c.ends_at > ${from}`;
    // The stylists' own Google Calendar events (PLAN.md §8 step 3 "Google Calendar busy blocks (cached)").
    const external = await tx.staffBusyBlock.findMany({
      where: { tenantId, staffId: { in: staffIds }, startsAt: { lt: to }, endsAt: { gt: from } },
      select: { staffId: true, startsAt: true, endsAt: true },
    });
    const resources = await tx.resource.findMany({
      where: { tenantId, deletedAt: null, OR: [{ branchId: null }, { branchId: branch.id }] },
      select: { id: true },
    });

    const prices = new Map<string, Map<string, Prisma.Decimal>>();
    const services: AvailabilityInput["staff"][number]["services"][] = staffIds.map(() => ({}));
    staffIds.forEach((id, i) => {
      const mine = offered.filter((o) => o.staffId === id);
      prices.set(
        id,
        new Map(mine.map((o) => [o.serviceId, o.priceOverride ?? byId.get(o.serviceId)!.price])),
      );
      services[i] = Object.fromEntries(
        mine.map((o) => [o.serviceId, { durationMin: o.durationOverride }]),
      );
    });

    const interval = (r: { lo: Date; hi: Date }): Interval => ({
      start: r.lo.getTime(),
      end: r.hi.getTime(),
    });
    const input: AvailabilityInput = {
      date: q.date,
      timezone: tz,
      now: q.now,
      settings: {
        slotIntervalMin: settings?.slotIntervalMin ?? 15,
        ...(q.mode === "online"
          ? {
              minNoticeMin: settings?.minNoticeMin ?? 60,
              maxAdvanceDays: settings?.maxAdvanceDays ?? 60,
            }
          : STAFF_LIMITS),
      },
      hours: hours
        ? {
            isClosed: hours.isClosed,
            openTime: hours.openTime,
            closeTime: hours.closeTime,
            breakStart: hours.breakStart,
            breakEnd: hours.breakEnd,
          }
        : null,
      closed: Boolean(closure),
      services: q.serviceIds.map((id) => {
        const s = byId.get(id)!;
        return {
          id,
          durationMin: s.durationMin,
          bufferBeforeMin: s.bufferBeforeMin,
          bufferAfterMin: s.bufferAfterMin,
          capacity: s.capacity,
          resourceIds: s.serviceResources.map((r) => r.resourceId),
        };
      }),
      staff: staffIds.map((id, i) => ({
        id,
        shifts: shifts
          .filter((s) => s.staffId === id)
          .map((s) => ({
            weekday: s.weekday,
            startTime: s.startTime,
            endTime: s.endTime,
            breakStart: s.breakStart,
            breakEnd: s.breakEnd,
            validFrom: iso(s.validFrom),
            validTo: iso(s.validTo),
          })),
        timeOff: timeOff
          .filter((t) => t.staffId === id)
          .map((t) => ({ start: t.startsAt.getTime(), end: t.endsAt.getTime() })),
        busy: [
          ...busy
            .filter((b) => b.staff_id === id)
            .map((b): Busy => ({ ...interval(b), group: !b.blocks_staff })),
          ...classes.filter((c) => c.staff_id === id).map((c): Busy => interval(c)),
          ...external
            .filter((b) => b.staffId === id)
            .map((b): Busy => ({ start: b.startsAt.getTime(), end: b.endsAt.getTime() })),
        ],
        services: services[i]!,
      })),
      resources: resources.map((r) => ({
        id: r.id,
        busy: busy.filter((b) => b.resource_id === r.id).map(interval),
      })),
    };
    return {
      input,
      branchId: branch.id,
      timezone: tz,
      prices,
      services: new Map(rows.map((s) => [s.id, { durationMin: s.durationMin, name: s.name }])),
    };
  }

  /** GET /availability. */
  async find(
    a: TenantAuth,
    q: AvailabilityQuery,
    mode: BookingMode = "staff",
  ): Promise<AvailabilityResult> {
    return this.findFor(a.tenantId, q, staffScope(a, q.staffId), mode, a.userId);
  }

  /** Free times for a salon (cached 30 s). Signed-in callers pass their user id; the public booking page doesn't. */
  async findFor(
    tenantId: string,
    q: AvailabilityQuery,
    staffId: string | "any",
    mode: BookingMode,
    userId?: string,
  ): Promise<AvailabilityResult> {
    const a = { tenantId };
    const key = this.cacheKey(a.tenantId, q.branchId ?? "main", q.date);
    const field = `${mode}|${q.serviceIds.join(",")}|${staffId}`;
    const hit = await this.redis.hget(key, field).catch(() => null);
    if (hit) return JSON.parse(hit) as AvailabilityResult;

    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const l = await this.load(tx, a.tenantId, {
          branchId: q.branchId,
          date: q.date,
          serviceIds: q.serviceIds,
          staffId,
          now: Date.now(),
          mode,
        });
        const r = availableSlots(l.input);
        return {
          date: q.date,
          timezone: l.timezone,
          branchId: l.branchId,
          reason: r.reason,
          slots: r.slots.map(present),
        };
      },
      userId ? { userId } : {},
    );
    try {
      await this.redis
        .multi()
        .hset(key, field, JSON.stringify(out))
        .expire(key, CACHE_SECONDS)
        .exec();
      if (!q.branchId)
        await this.redis
          .sadd(this.aliasKey(a.tenantId, out.branchId), key)
          .then(() => this.redis.expire(this.aliasKey(a.tenantId, out.branchId), CACHE_SECONDS));
    } catch (err) {
      this.log.warn(`availability cache write failed: ${String(err)}`);
    }
    return out;
  }

  /** A booking changed on these instants at this branch: forget the cached slots for their local dates. */
  async invalidate(
    tenantId: string,
    branchId: string,
    timezone: string,
    instants: number[],
  ): Promise<void> {
    const dates = [...new Set(instants.map((t) => localDate(t, timezone)))];
    try {
      const keys = dates.map((d) => this.cacheKey(tenantId, branchId, d));
      const aliased = await this.redis.smembers(this.aliasKey(tenantId, branchId));
      const main = dates
        .map((d) => this.cacheKey(tenantId, "main", d))
        .filter((k) => aliased.includes(k));
      if (keys.length + main.length) await this.redis.del(...keys, ...main);
    } catch (err) {
      this.log.warn(`availability cache clear failed: ${String(err)}`);
    }
  }

  /** Does a class (buffers included) overlap any of these times of this stylist's? */
  async classClash(tx: Tx, tenantId: string, staffId: string, ranges: Interval[], except?: string) {
    for (const r of ranges) {
      const hit = await tx.$queryRaw<{ id: string }[]>`
          SELECT c.id FROM class_sessions c JOIN services s ON s.id = c.service_id
           WHERE c.tenant_id = ${tenantId}::uuid AND c.staff_id = ${staffId}::uuid AND c.deleted_at IS NULL
             AND (${except ?? null}::uuid IS NULL OR c.id <> ${except ?? null}::uuid)
             AND c.starts_at - make_interval(mins => s.buffer_before_min) < ${new Date(r.end)}
             AND c.ends_at + make_interval(mins => s.buffer_after_min) > ${new Date(r.start)}
           LIMIT 1`;
      if (hit.length) return true;
    }
    return false;
  }

  /** Clear cached free times on these dates for every branch a stylist works at (all of them when unassigned). */
  async invalidateFor(tx: Tx, tenantId: string, staffBranchId: string | null, instants: number[]) {
    const branches = await tx.branch.findMany({
      where: { tenantId, deletedAt: null, ...(staffBranchId ? { id: staffBranchId } : {}) },
      select: { id: true, timezone: true },
    });
    return async () => {
      for (const b of branches) await this.invalidate(tenantId, b.id, b.timezone, instants);
      return branches.map((b) => b.id);
    };
  }

  private cacheKey(tenantId: string, branch: string, date: string) {
    return `avail:${tenantId}:${branch}:${date}`;
  }
  /** Cached answers asked without a branch (the main branch) are listed under the branch they were for. */
  private aliasKey(tenantId: string, branchId: string) {
    return `avail-main:${tenantId}:${branchId}`;
  }
}

export function present(s: Slot) {
  return {
    time: s.time,
    startsAt: new Date(s.startsAt).toISOString(),
    endsAt: new Date(s.endsAt).toISOString(),
    staffIds: s.options.map((o) => o.staffId),
  };
}
