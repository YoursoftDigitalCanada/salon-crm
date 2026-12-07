import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { localDate, localToInstant } from "@salon/domain";
import type { WalkInCreate, WalkInQuery, WalkInServe, WalkInUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "./appointments.service";
import { AvailabilityService } from "./availability.service";

const nextDay = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const notFound = (what = "Walk-in") =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });

/** The queue is the front desk's: it needs every diary. */
function manager(a: TenantAuth) {
  if (!a.perms.includes("appointments.all"))
    throw new ForbiddenException({
      code: "FORBIDDEN",
      message: "Missing permission: appointments.all",
    });
}

const include = {
  client: { select: { firstName: true, lastName: true, phoneE164: true } },
  service: { select: { name: true, durationMin: true } },
  staff: { select: { name: true } },
  appointment: {
    select: {
      refCode: true,
      status: true,
      startsAt: true,
      endsAt: true,
      appointmentItems: { select: { staff: { select: { id: true, name: true } } }, take: 1 },
    },
  },
};
type Row = Prisma.WalkInGetPayload<{ include: typeof include }>;

function present(w: Row, place: number | null) {
  const by = w.appointment?.appointmentItems[0]?.staff;
  return {
    id: w.id,
    branchId: w.branchId,
    place,
    name: w.name,
    clientId: w.clientId,
    phone: w.phone ?? w.client?.phoneE164 ?? null,
    serviceId: w.serviceId,
    serviceName: w.service?.name ?? null,
    durationMin: w.service?.durationMin ?? null,
    staffId: by?.id ?? w.staffId,
    staffName: by?.name ?? w.staff?.name ?? null,
    status: w.status,
    notes: w.notes,
    joinedAt: w.joinedAt.toISOString(),
    servedAt: w.servedAt?.toISOString() ?? null,
    finishedAt: w.finishedAt?.toISOString() ?? null,
    appointment: w.appointmentId
      ? {
          id: w.appointmentId,
          refCode: w.appointment?.refCode ?? null,
          status: w.appointment?.status ?? null,
          endsAt: w.appointment?.endsAt.toISOString() ?? null,
        }
      : null,
  };
}

/**
 * The walk-in queue (PLAN.md §C, §7 CRUD /walk-ins). People who come in without a booking join today's line at a
 * branch and get the next place. Serving someone starts a real appointment from this minute (source walk-in, already in
 * progress), so the stylist's time is taken on the calendar and the visit lands in the client's history; "done"
 * completes it. Someone who gives up is marked as left. The line is per branch and per day in the branch's time zone.
 */
@Injectable()
export class WalkInsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly availability: AvailabilityService,
    private readonly appointments: AppointmentsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Today at the branch: [start, end) as instants. */
  private today(timezone: string) {
    const date = localDate(Date.now(), timezone);
    const from = localToInstant(date, 0, timezone) ?? Date.parse(`${date}T00:00:00Z`);
    const to = localToInstant(nextDay(date), 0, timezone) ?? from + 86_400_000;
    return { from: new Date(from), to: new Date(to) };
  }

  /** Today's line at a branch, in order: waiting first (by place), then being served, then done or gone. */
  private async line(
    tx: Tx,
    tenantId: string,
    branch: { id: string; timezone: string },
    all: boolean,
  ) {
    const { from, to } = this.today(branch.timezone);
    const rows = await tx.walkIn.findMany({
      where: {
        tenantId,
        branchId: branch.id,
        deletedAt: null,
        joinedAt: { gte: from, lt: to },
        ...(all ? {} : { status: { in: ["waiting", "serving"] } }),
      },
      orderBy: [{ position: "asc" }, { joinedAt: "asc" }],
      include,
    });
    const rank = { waiting: 0, serving: 1, done: 2, left: 2 } as const;
    let place = 0;
    return rows
      .sort((x, y) => rank[x.status] - rank[y.status])
      .map((w) => present(w, w.status === "waiting" ? ++place : null));
  }

  async list(a: TenantAuth, q: WalkInQuery) {
    manager(a);
    return this.tx(a, async (tx) => {
      const branch = await this.availability.branchFor(tx, a.tenantId, q.branchId);
      return this.line(tx, a.tenantId, branch, q.all ?? false);
    });
  }

  async get(a: TenantAuth, id: string) {
    manager(a);
    return this.tx(a, async (tx) => this.shown(tx, a, await this.row(tx, a, id)));
  }

  async create(a: TenantAuth, d: WalkInCreate) {
    manager(a);
    const out = await this.tx(a, async (tx) => {
      const branch = await this.availability.branchFor(tx, a.tenantId, d.branchId);
      let name = d.name ?? "";
      if (d.clientId) {
        const c = await tx.client.findFirst({
          where: { tenantId: a.tenantId, id: d.clientId, deletedAt: null },
          select: { firstName: true, lastName: true },
        });
        if (!c) throw notFound("Client");
        name = name || [c.firstName, c.lastName].filter(Boolean).join(" ");
      }
      if (d.serviceId) await this.service(tx, a, d.serviceId);
      if (d.staffId) await this.stylist(tx, a, d.staffId, d.serviceId ?? null);
      await this.lockLine(tx, a.tenantId, branch.id);
      const { from, to } = this.today(branch.timezone);
      const last = await tx.walkIn.aggregate({
        where: { tenantId: a.tenantId, branchId: branch.id, joinedAt: { gte: from, lt: to } },
        _max: { position: true },
      });
      const w = await tx.walkIn.create({
        data: {
          tenantId: a.tenantId,
          branchId: branch.id,
          clientId: d.clientId ?? null,
          name,
          phone: d.phone ?? null,
          serviceId: d.serviceId ?? null,
          staffId: d.staffId ?? null,
          notes: d.notes ?? null,
          position: (last._max.position ?? 0) + 1,
          joinedAt: new Date(),
        },
        include,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "walk_in.create",
        entity: "walk_in",
        entityId: w.id,
        ip: a.ip,
        diff: {
          name,
          clientId: w.clientId,
          serviceId: w.serviceId,
          staffId: w.staffId,
          branchId: branch.id,
        },
      });
      return this.shown(tx, a, w);
    });
    this.announce(a.tenantId, out.branchId);
    return out;
  }

  /** Change the details of someone still waiting, or move them in the line. */
  async update(a: TenantAuth, id: string, d: WalkInUpdate) {
    manager(a);
    const out = await this.tx(a, async (tx) => {
      const w0 = await this.row(tx, a, id);
      await this.lockLine(tx, a.tenantId, w0.branchId);
      const w = await this.row(tx, a, id);
      this.waiting(w);
      const serviceId = d.serviceId === undefined ? w.serviceId : d.serviceId;
      const staffId = d.staffId === undefined ? w.staffId : d.staffId;
      if (d.serviceId) await this.service(tx, a, d.serviceId);
      if (staffId && (d.staffId !== undefined || d.serviceId !== undefined))
        await this.stylist(tx, a, staffId, serviceId);
      await tx.walkIn.update({
        where: { id: w.id },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.phone !== undefined ? { phone: d.phone } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
          serviceId,
          staffId,
        },
      });
      if (d.position !== undefined) await this.reorder(tx, a.tenantId, w, d.position);
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "walk_in.update",
        entity: "walk_in",
        entityId: w.id,
        ip: a.ip,
        diff: {
          ...(d.name !== undefined ? { name: { from: w.name, to: d.name } } : {}),
          ...(serviceId !== w.serviceId ? { serviceId: { from: w.serviceId, to: serviceId } } : {}),
          ...(staffId !== w.staffId ? { staffId: { from: w.staffId, to: staffId } } : {}),
          ...(d.position !== undefined ? { position: d.position } : {}),
        } as Prisma.InputJsonValue,
      });
      return this.shown(tx, a, await this.row(tx, a, id));
    });
    this.announce(a.tenantId, out.branchId);
    return out;
  }

  /**
   * Start serving the person: an in-progress appointment from now with the stylist asked for (or whoever does the
   * service and is free). The place is claimed first, so two clicks start one appointment.
   */
  async serve(a: TenantAuth, id: string, d: WalkInServe) {
    manager(a);
    const w = await this.tx(a, async (tx) => {
      const row = await this.row(tx, a, id, true);
      this.waiting(row);
      const serviceId = d.serviceId ?? row.serviceId;
      if (!serviceId)
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: "Pick a service first",
          fields: { serviceId: ["Pick a service"] },
        });
      await tx.walkIn.update({ where: { id: row.id }, data: { status: "serving" } });
      return { ...row, serviceId, staffId: d.staffId ?? row.staffId };
    });

    let appt: Awaited<ReturnType<AppointmentsService["startNow"]>>;
    try {
      appt = await this.appointments.startNow(a, {
        branchId: w.branchId,
        clientId: w.clientId,
        serviceId: w.serviceId,
        staffId: w.staffId,
        walkInId: w.id,
      });
    } catch (err) {
      await this.tx(a, (tx) =>
        tx.walkIn.update({ where: { id: w.id }, data: { status: "waiting" } }),
      );
      throw err;
    }

    const out = await this.tx(a, async (tx) => {
      const item = appt.items[0];
      await tx.walkIn.update({
        where: { id: w.id },
        data: {
          appointmentId: appt.id,
          servedAt: new Date(appt.startsAt),
          serviceId: w.serviceId,
          staffId: item?.staffId ?? w.staffId,
        },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "walk_in.serve",
        entity: "walk_in",
        entityId: w.id,
        ip: a.ip,
        diff: { appointmentId: appt.id, staffId: item?.staffId ?? null, serviceId: w.serviceId },
      });
      return this.shown(tx, a, await this.row(tx, a, id));
    });
    this.announce(a.tenantId, out.branchId);
    return { walkIn: out, appointment: appt };
  }

  /** Finished: the walk-in leaves the line and their appointment is completed. */
  async done(a: TenantAuth, id: string) {
    manager(a);
    const w = await this.tx(a, async (tx) => {
      const row = await this.row(tx, a, id, true);
      if (row.status === "done") return row;
      if (row.status !== "serving")
        throw new ConflictException({
          code: "INVALID_STATUS",
          message:
            row.status === "waiting"
              ? "Start serving them first"
              : `This walk-in has ${row.status}`,
          details: { status: row.status },
        });
      await tx.walkIn.update({
        where: { id: row.id },
        data: { status: "done", finishedAt: new Date() },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "walk_in.done",
        entity: "walk_in",
        entityId: row.id,
        ip: a.ip,
        diff: { appointmentId: row.appointmentId },
      });
      return row;
    });
    if (w.appointmentId && w.status === "serving") {
      try {
        await this.appointments.setStatus(a, w.appointmentId, "complete", { scope: "one" });
      } catch (err) {
        // Cancelled from the calendar meanwhile: the walk-in is still finished; nothing to complete.
        if (!(err instanceof HttpException && err.getStatus() === 409)) throw err;
      }
    }
    const out = await this.tx(a, async (tx) => this.shown(tx, a, await this.row(tx, a, id)));
    this.announce(a.tenantId, out.branchId);
    return out;
  }

  /** They gave up waiting. */
  async leave(a: TenantAuth, id: string) {
    manager(a);
    const out = await this.tx(a, async (tx) => {
      const w = await this.row(tx, a, id, true);
      if (w.status !== "left") {
        this.waiting(w);
        await tx.walkIn.update({
          where: { id: w.id },
          data: { status: "left", finishedAt: new Date() },
        });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "walk_in.left",
          entity: "walk_in",
          entityId: w.id,
          ip: a.ip,
          diff: { waitedMin: Math.round((Date.now() - w.joinedAt.getTime()) / 60_000) },
        });
      }
      return this.shown(tx, a, await this.row(tx, a, id));
    });
    this.announce(a.tenantId, out.branchId);
    return out;
  }

  /** Added by mistake: removed from the line (kept, hidden). Someone being served is finished instead. */
  async remove(a: TenantAuth, id: string) {
    manager(a);
    const branchId = await this.tx(a, async (tx) => {
      const w = await this.row(tx, a, id, true);
      if (w.status === "serving")
        throw new ConflictException({
          code: "INVALID_STATUS",
          message: "They're being served: mark them done instead",
          details: { status: w.status },
        });
      await tx.walkIn.update({ where: { id: w.id }, data: { deletedAt: new Date() } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "walk_in.delete",
        entity: "walk_in",
        entityId: w.id,
        ip: a.ip,
        diff: { name: w.name, status: w.status },
      });
      return w.branchId;
    });
    this.announce(a.tenantId, branchId);
  }

  // ---------------------------------------------------------------------------------------------------------------

  private async row(tx: Tx, a: TenantAuth, id: string, lock = false): Promise<Row> {
    if (lock)
      await tx.$queryRaw`SELECT id FROM walk_in_queue WHERE tenant_id = ${a.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const w = await tx.walkIn.findFirst({
      where: { tenantId: a.tenantId, id, deletedAt: null },
      include,
    });
    if (!w) throw notFound();
    return w;
  }

  /** One walk-in with their place in today's line. */
  private async shown(tx: Tx, a: TenantAuth, w: Row) {
    if (w.status !== "waiting") return present(w, null);
    const ahead = await tx.walkIn.count({
      where: {
        tenantId: a.tenantId,
        branchId: w.branchId,
        deletedAt: null,
        status: "waiting",
        joinedAt: { gte: this.today((await this.branchOf(tx, a, w.branchId)).timezone).from },
        OR: [
          { position: { lt: w.position } },
          { position: w.position, joinedAt: { lt: w.joinedAt } },
        ],
      },
    });
    return present(w, ahead + 1);
  }

  private async branchOf(tx: Tx, a: TenantAuth, id: string) {
    return this.availability.branchFor(tx, a.tenantId, id);
  }

  /** Put a waiting walk-in at `place` (1 = next) and number the waiting line 1, 2, 3… again. */
  private async reorder(tx: Tx, tenantId: string, w: Row, place: number) {
    const branch = await this.availability.branchFor(tx, tenantId, w.branchId);
    const { from, to } = this.today(branch.timezone);
    const line = await tx.walkIn.findMany({
      where: {
        tenantId,
        branchId: w.branchId,
        deletedAt: null,
        status: "waiting",
        joinedAt: { gte: from, lt: to },
      },
      orderBy: [{ position: "asc" }, { joinedAt: "asc" }],
      select: { id: true, position: true },
    });
    const others = line.filter((x) => x.id !== w.id);
    const at = Math.min(Math.max(place, 1), others.length + 1) - 1;
    const order = [
      ...others.slice(0, at).map((x) => x.id),
      w.id,
      ...others.slice(at).map((x) => x.id),
    ];
    // Waiting places come after everyone already served today, so the numbers never collide with theirs.
    const base =
      (
        await tx.walkIn.aggregate({
          where: {
            tenantId,
            branchId: w.branchId,
            joinedAt: { gte: from, lt: to },
            status: { not: "waiting" },
          },
          _max: { position: true },
        })
      )._max.position ?? 0;
    for (let i = 0; i < order.length; i++)
      await tx.walkIn.update({ where: { id: order[i]! }, data: { position: base + i + 1 } });
  }

  private waiting(w: Row) {
    if (w.status !== "waiting")
      throw new ConflictException({
        code: "INVALID_STATUS",
        message:
          w.status === "serving"
            ? "They're already being served"
            : `This walk-in has ${w.status === "left" ? "left" : "been served"}`,
        details: { status: w.status },
      });
  }

  private async service(tx: Tx, a: TenantAuth, id: string) {
    const s = await tx.service.findFirst({
      where: { tenantId: a.tenantId, id, deletedAt: null, isActive: true },
      select: { id: true },
    });
    if (!s) throw notFound("Service");
  }

  private async stylist(tx: Tx, a: TenantAuth, staffId: string, serviceId: string | null) {
    const st = await tx.staff.findFirst({
      where: { tenantId: a.tenantId, id: staffId, deletedAt: null },
      select: { name: true, isActive: true },
    });
    if (!st) throw notFound("Staff member");
    const does = serviceId
      ? await tx.staffService.findFirst({
          where: { tenantId: a.tenantId, staffId, serviceId },
          select: { staffId: true },
        })
      : true;
    if (!does || !st.isActive)
      throw new ConflictException({
        code: "STAFF_CANNOT_DO",
        message: `${st.name} doesn't do this service`,
        details: { staffId },
      });
  }

  /** One writer at a time per branch line, so two arrivals never get the same place. */
  private async lockLine(tx: Tx, tenantId: string, branchId: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text || ${branchId}::text || 'walk-in', 0))`;
  }

  private announce(tenantId: string, branchId: string) {
    this.realtime.toTenant(tenantId, "walk_ins.changed", { branchId });
  }
}
