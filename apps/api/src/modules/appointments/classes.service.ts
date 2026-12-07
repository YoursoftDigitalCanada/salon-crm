import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PG, pgErrorCode, type PrismaClient, TenantDb, type Tx, withTenant } from "@salon/db";
import { localDate, workProblem } from "@salon/domain";
import type { ClassCreate, ClassQuery, ClassUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { slotTaken } from "./errors";
import { AvailabilityService } from "./availability.service";
import { GcalSyncService } from "./gcal-sync.service";
import { WaitlistOffersService } from "./waitlist-offers.service";

const MIN = 60_000;
const ACTIVE = ["pending", "confirmed", "checked_in", "in_progress", "completed"];
const OPEN = ["pending", "confirmed", "checked_in"];

const notFound = (what = "Class") =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });

/** Running classes is for people who see every diary; a stylist who sees only their own may look at their classes. */
function manager(a: TenantAuth) {
  if (!a.perms.includes("appointments.all"))
    throw new ForbiddenException({
      code: "FORBIDDEN",
      message: "Missing permission: appointments.all",
    });
}
function viewer(a: TenantAuth): string | null {
  if (a.perms.includes("appointments.all")) return null;
  if (a.perms.includes("appointments.own") && a.staffId) return a.staffId;
  throw new ForbiddenException({
    code: "FORBIDDEN",
    message: "Missing permission: appointments.all",
  });
}

const include = {
  service: { select: { name: true, color: true, bufferBeforeMin: true, bufferAfterMin: true } },
  staff: { select: { name: true, color: true, branchId: true } },
  classAttendees: {
    where: { deletedAt: null },
    orderBy: { createdAt: "asc" as const },
    include: { client: { select: { firstName: true, lastName: true, phoneE164: true } } },
  },
};
type Session = NonNullable<Awaited<ReturnType<Tx["classSession"]["findFirst"]>>> & {
  service: { name: string; color: string | null; bufferBeforeMin: number; bufferAfterMin: number };
  staff: { name: string; color: string | null; branchId: string | null };
  classAttendees: {
    id: string;
    clientId: string;
    appointmentId: string | null;
    status: string;
    client: { firstName: string; lastName: string | null; phoneE164: string | null };
  }[];
};

export function presentClass(c: Session, withPeople = true) {
  const taken = c.classAttendees.filter((x) => ACTIVE.includes(x.status));
  return {
    id: c.id,
    serviceId: c.serviceId,
    serviceName: c.service.name,
    color: c.service.color,
    staffId: c.staffId,
    staffName: c.staff.name,
    staffColor: c.staff.color,
    startsAt: c.startsAt.toISOString(),
    endsAt: c.endsAt.toISOString(),
    capacity: c.capacity,
    booked: taken.length,
    spotsLeft: Math.max(0, c.capacity - taken.length),
    ...(withPeople
      ? {
          attendees: c.classAttendees.map((x) => ({
            id: x.id,
            clientId: x.clientId,
            name: [x.client.firstName, x.client.lastName].filter(Boolean).join(" "),
            phone: x.client.phoneE164,
            appointmentId: x.appointmentId,
            status: x.status,
          })),
        }
      : {}),
  };
}

/**
 * Group classes (PLAN.md §5 class_sessions / class_attendees, §7 CRUD /classes). A class takes its stylist's time like
 * an appointment does: it can't overlap their bookings or another class, and the slot engine counts it as busy. Each
 * client who joins gets an appointment of their own (so it shows in their history and goes through the status flow);
 * places are counted against the class's capacity under a lock on the class row.
 */
@Injectable()
export class ClassesService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly availability: AvailabilityService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly waitlist: WaitlistOffersService,
    private readonly gcal: GcalSyncService,
  ) {}

  async list(a: TenantAuth, q: ClassQuery) {
    const own = viewer(a);
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const branch = await this.availability.branchFor(tx, a.tenantId, q.branchId);
        return this.inRange(tx, a.tenantId, branch.id, new Date(q.from), new Date(q.to), own);
      },
      { userId: a.userId },
    );
  }

  /** The classes the calendar draws: those of stylists working at the branch (or at every branch). */
  async inRange(
    tx: Tx,
    tenantId: string,
    branchId: string,
    from: Date,
    to: Date,
    own: string | null,
  ) {
    const rows = (await tx.classSession.findMany({
      where: {
        tenantId,
        deletedAt: null,
        startsAt: { lt: to },
        endsAt: { gt: from },
        staff: { OR: [{ branchId: null }, { branchId }] },
        ...(own ? { staffId: own } : {}),
      },
      orderBy: { startsAt: "asc" },
      include,
    })) as Session[];
    return rows.map((c) => presentClass(c, false));
  }

  async get(a: TenantAuth, id: string) {
    const own = viewer(a);
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const c = await this.find(tx, a.tenantId, id);
        if (own && c.staffId !== own) throw notFound();
        return presentClass(c);
      },
      { userId: a.userId },
    );
  }

  async create(a: TenantAuth, d: ClassCreate) {
    manager(a);
    let after: (() => Promise<string[]>) | null = null;
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const service = await tx.service.findFirst({
          where: { tenantId: a.tenantId, id: d.serviceId, deletedAt: null },
        });
        if (!service) throw notFound("Service");
        if (service.capacity < 2)
          throw new BadRequestException({
            code: "VALIDATION_ERROR",
            message: `${service.name} is for one client at a time: give it a capacity above 1 to run it as a class`,
            fields: { serviceId: ["Pick a group service"] },
          });
        const capacity = d.capacity ?? service.capacity;
        if (capacity > service.capacity)
          throw new BadRequestException({
            code: "VALIDATION_ERROR",
            message: `At most ${service.capacity} places for ${service.name}`,
            fields: { capacity: [`At most ${service.capacity}`] },
          });
        const staff = await tx.staff.findFirst({
          where: { tenantId: a.tenantId, id: d.staffId, deletedAt: null },
        });
        if (!staff) throw notFound("Staff member");
        const offers = await tx.staffService.findFirst({
          where: { tenantId: a.tenantId, staffId: staff.id, serviceId: service.id },
        });
        if (!offers || !staff.isActive)
          throw new ConflictException({
            code: "STAFF_CANNOT_DO",
            message: `${staff.name} doesn't do ${service.name}`,
            details: { staffId: staff.id, serviceId: service.id },
          });
        const start = Date.parse(d.startsAt);
        const end = start + (offers.durationOverride ?? service.durationMin) * MIN;
        const blocked = {
          start: start - service.bufferBeforeMin * MIN,
          end: end + service.bufferAfterMin * MIN,
        };

        await this.lock(tx, a.tenantId, staff.id);
        const branch = await this.availability.branchFor(
          tx,
          a.tenantId,
          staff.branchId ?? undefined,
        );
        if (!d.force) {
          const l = await this.availability.load(tx, a.tenantId, {
            branchId: branch.id,
            date: localDate(start, branch.timezone),
            serviceIds: [],
            staffId: "any",
            now: Date.now(),
            mode: "staff",
          });
          const problem = workProblem(l.input, staff.id, [blocked]);
          if (problem === "no_staff")
            throw new ConflictException({
              code: "STAFF_CANNOT_DO",
              message: `${staff.name} doesn't take bookings`,
              details: { staffId: staff.id },
            });
          if (problem)
            throw new ConflictException({
              code: "OUTSIDE_HOURS",
              message:
                problem === "closed"
                  ? "The salon is closed then."
                  : `${staff.name} ${problem === "time_off" ? "is off" : "doesn't work"} then.`,
              details: { staffId: staff.id, reason: problem, canForce: true },
            });
        }
        // Not over the stylist's bookings or another class.
        const busy = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM appointment_items
             WHERE tenant_id = ${a.tenantId}::uuid AND staff_id = ${staff.id}::uuid AND deleted_at IS NULL
               AND status NOT IN ('cancelled', 'no_show')
               AND blocked_range && tstzrange(${new Date(blocked.start)}, ${new Date(blocked.end)}, '[)')
             LIMIT 1`;
        if (
          busy.length ||
          (await this.availability.classClash(tx, a.tenantId, staff.id, [blocked]))
        )
          throw slotTaken();

        const c = await tx.classSession.create({
          data: {
            tenantId: a.tenantId,
            serviceId: service.id,
            staffId: staff.id,
            startsAt: new Date(start),
            endsAt: new Date(end),
            capacity,
          },
        });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "class.create",
          entity: "class_session",
          entityId: c.id,
          ip: a.ip,
          diff: {
            serviceId: service.id,
            staffId: staff.id,
            startsAt: c.startsAt.toISOString(),
            capacity,
            ...(d.force ? { forced: true } : {}),
          },
        });
        after = await this.availability.invalidateFor(tx, a.tenantId, staff.branchId, [start]);
        return presentClass(await this.find(tx, a.tenantId, c.id));
      },
      { userId: a.userId },
    );
    await this.announce(a.tenantId, out.id, after);
    return out;
  }

  /** Change the number of places; never below the clients already in it. */
  async update(a: TenantAuth, id: string, d: ClassUpdate) {
    manager(a);
    let after: (() => Promise<string[]>) | null = null;
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.lockRow(tx, a.tenantId, id);
        const c = await this.find(tx, a.tenantId, id);
        const now = presentClass(c);
        const service = await tx.service.findUniqueOrThrow({ where: { id: c.serviceId } });
        if (d.capacity > service.capacity)
          throw new BadRequestException({
            code: "VALIDATION_ERROR",
            message: `At most ${service.capacity} places for ${service.name}`,
            fields: { capacity: [`At most ${service.capacity}`] },
          });
        if (d.capacity < now.booked)
          throw new ConflictException({
            code: "CAPACITY_BELOW_BOOKED",
            message: `${now.booked} clients have already joined: remove some first`,
            details: { booked: now.booked },
          });
        if (d.capacity === c.capacity) return now;
        await tx.classSession.update({ where: { id }, data: { capacity: d.capacity } });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "class.update",
          entity: "class_session",
          entityId: id,
          ip: a.ip,
          diff: { capacity: { from: c.capacity, to: d.capacity } },
        });
        after = await this.availability.invalidateFor(tx, a.tenantId, c.staff.branchId, []);
        return presentClass(await this.find(tx, a.tenantId, id));
      },
      { userId: a.userId },
    );
    await this.announce(a.tenantId, id, after);
    return out;
  }

  /** Cancel the class: the clients' appointments are cancelled with it, and the stylist's time is free again. */
  async remove(a: TenantAuth, id: string) {
    manager(a);
    let after: (() => Promise<string[]>) | null = null;
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.lockRow(tx, a.tenantId, id);
        const c = await this.find(tx, a.tenantId, id);
        const open = c.classAttendees.filter((x) => OPEN.includes(x.status));
        for (const x of open)
          await this.cancelPlace(tx, a, x.id, x.appointmentId, "Class cancelled");
        await tx.classSession.update({ where: { id }, data: { deletedAt: new Date() } });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "class.delete",
          entity: "class_session",
          entityId: id,
          ip: a.ip,
          diff: { cancelledPlaces: open.length },
        });
        after = await this.availability.invalidateFor(tx, a.tenantId, c.staff.branchId, [
          c.startsAt.getTime(),
        ]);
      },
      { userId: a.userId },
    );
    await this.announce(a.tenantId, id, after);
  }

  /** A client joins: their own appointment for the class's time, if a place is left. */
  async join(a: TenantAuth, id: string, clientId: string) {
    manager(a);
    let after: (() => Promise<string[]>) | null = null;
    try {
      const out = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          await this.lockRow(tx, a.tenantId, id);
          const c = await this.find(tx, a.tenantId, id);
          const client = await tx.client.findFirst({
            where: { tenantId: a.tenantId, id: clientId, deletedAt: null },
            select: { id: true },
          });
          if (!client) throw notFound("Client");
          const already = c.classAttendees.find((x) => x.clientId === clientId);
          if (already && ACTIVE.includes(already.status))
            throw new ConflictException({
              code: "ALREADY_IN_CLASS",
              message: "This client is already in the class",
              details: { attendeeId: already.id },
            });
          if (presentClass(c).spotsLeft < 1)
            throw new ConflictException({
              code: "CLASS_FULL",
              message: "The class is full",
              details: { capacity: c.capacity },
            });

          await this.lock(tx, a.tenantId, c.staffId);
          const branch = await this.availability.branchFor(
            tx,
            a.tenantId,
            c.staff.branchId ?? undefined,
          );
          const price = await tx.staffService.findFirst({
            where: { tenantId: a.tenantId, staffId: c.staffId, serviceId: c.serviceId },
          });
          const service = await tx.service.findUniqueOrThrow({ where: { id: c.serviceId } });
          const n = await TenantDb.nextCounter(tx, "appointment_ref");
          const appt = await tx.appointment.create({
            data: {
              tenantId: a.tenantId,
              branchId: branch.id,
              clientId,
              refCode: `A${String(n).padStart(5, "0")}`,
              status: "confirmed",
              source: "staff",
              startsAt: c.startsAt,
              endsAt: c.endsAt,
              createdBy: a.userId,
            },
          });
          await tx.appointmentItem.create({
            data: {
              tenantId: a.tenantId,
              appointmentId: appt.id,
              serviceId: c.serviceId,
              staffId: c.staffId,
              startsAt: c.startsAt,
              endsAt: c.endsAt,
              durationMin: Math.round((c.endsAt.getTime() - c.startsAt.getTime()) / MIN),
              price: (price?.priceOverride ?? service.price).toString(),
              status: "confirmed",
            },
          });
          const place = already
            ? await tx.classAttendee.update({
                where: { id: already.id },
                data: { status: "confirmed", appointmentId: appt.id },
              })
            : await tx.classAttendee.create({
                data: {
                  tenantId: a.tenantId,
                  sessionId: id,
                  clientId,
                  appointmentId: appt.id,
                  status: "confirmed",
                },
              });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "class.join",
            entity: "class_session",
            entityId: id,
            ip: a.ip,
            diff: { clientId, attendeeId: place.id, appointmentId: appt.id },
          });
          after = await this.availability.invalidateFor(tx, a.tenantId, c.staff.branchId, []);
          return presentClass(await this.find(tx, a.tenantId, id));
        },
        { userId: a.userId },
      );
      await this.announce(a.tenantId, id, after);
      return out;
    } catch (err) {
      // The database's own group count (per stylist, at the service's capacity) is the last guard.
      if (pgErrorCode(err) === PG.exclusionViolation)
        throw new ConflictException({ code: "CLASS_FULL", message: "The class is full" });
      throw err;
    }
  }

  /** A client leaves: their place and their appointment are cancelled. */
  async leave(a: TenantAuth, id: string, attendeeId: string) {
    manager(a);
    let after: (() => Promise<string[]>) | null = null;
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.lockRow(tx, a.tenantId, id);
        const c = await this.find(tx, a.tenantId, id);
        const x = c.classAttendees.find((p) => p.id === attendeeId);
        if (!x) throw notFound("Place");
        if (!OPEN.includes(x.status)) {
          if (x.status === "cancelled") return presentClass(c); // already gone
          throw new ConflictException({
            code: "INVALID_STATUS",
            message: `A ${x.status.replace("_", " ")} place can't be cancelled`,
            details: { status: x.status },
          });
        }
        await this.cancelPlace(tx, a, x.id, x.appointmentId, null);
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "class.leave",
          entity: "class_session",
          entityId: id,
          ip: a.ip,
          diff: { clientId: x.clientId, attendeeId: x.id },
        });
        after = await this.availability.invalidateFor(tx, a.tenantId, c.staff.branchId, []);
        return presentClass(await this.find(tx, a.tenantId, id));
      },
      { userId: a.userId },
    );
    await this.announce(a.tenantId, id, after);
    return out;
  }

  private async cancelPlace(
    tx: Tx,
    a: TenantAuth,
    attendeeId: string,
    appointmentId: string | null,
    reason: string | null,
  ) {
    await tx.classAttendee.update({ where: { id: attendeeId }, data: { status: "cancelled" } });
    if (!appointmentId) return;
    await tx.appointment.update({
      where: { id: appointmentId },
      data: { status: "cancelled", cancelReason: reason, cancelledBy: a.userId },
    });
    await tx.appointmentItem.updateMany({
      where: { tenantId: a.tenantId, appointmentId, deletedAt: null },
      data: { status: "cancelled" },
    });
  }

  private async find(tx: Tx, tenantId: string, id: string): Promise<Session> {
    const c = (await tx.classSession.findFirst({
      where: { tenantId, id, deletedAt: null },
      include,
    })) as Session | null;
    if (!c) throw notFound();
    return c;
  }

  /** The class row, so two people taking the last place go one after the other. */
  private async lockRow(tx: Tx, tenantId: string, id: string) {
    await tx.$queryRaw`SELECT id FROM class_sessions WHERE tenant_id = ${tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
  }

  /** The stylist's diary: the same lock bookings and the database's group count take. */
  private async lock(tx: Tx, tenantId: string, staffId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text || ${staffId}::text, 0))`;
  }

  private async announce(tenantId: string, id: string, after: (() => Promise<string[]>) | null) {
    const branches = after ? await after() : [];
    for (const branchId of branches)
      this.realtime.toTenant(tenantId, "appointments.changed", { id, branchId, kind: "class" });
    await this.waitlist.kick(tenantId);
    await this.gcal.classSession(tenantId, id);
  }
}
