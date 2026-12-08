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
import { localDate } from "@salon/domain";
import type { WaitlistCreate, WaitlistQuery, WaitlistUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "./appointments.service";
import { AvailabilityService } from "./availability.service";
import { WaitlistOffersService, withPassed } from "./waitlist-offers.service";
import { numberOf } from "../messaging/reach";

const notFound = (what = "Waitlist entry") =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
const day = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);

/** An answer for one offered time (`startsAt`, ms), and where it came from (the audit log's `via`). */
type Answer = { startsAt?: number; via?: string };
/** What a WhatsApp tap on an offer came to. */
export type WaitlistTap =
  | { kind: "not_theirs" }
  | { kind: "booked" | "already" | "declined" | "gone" | "taken"; client: { id: string; firstName: string; phoneE164: string; locale: string | null }; startsAt: Date; staff: string };

/** The waitlist is the front desk's: it needs every diary. */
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
  offerStaff: { select: { name: true } },
  appointment: { select: { refCode: true, startsAt: true, status: true } },
};
type Row = Prisma.WaitlistGetPayload<{ include: typeof include }>;

export function presentWaitlist(w: Row) {
  const offered = w.status === "offered" && w.offerStartsAt;
  return {
    id: w.id,
    clientId: w.clientId,
    clientName: [w.client.firstName, w.client.lastName].filter(Boolean).join(" "),
    clientPhone: w.client.phoneE164,
    serviceId: w.serviceId,
    serviceName: w.service.name,
    durationMin: w.service.durationMin,
    staffId: w.staffId,
    staffName: w.staff?.name ?? null,
    branchId: w.branchId,
    dateFrom: day(w.dateFrom),
    dateTo: day(w.dateTo),
    timePref: w.timePref ?? "any",
    status: w.status,
    notes: w.notes,
    offer: offered
      ? {
          startsAt: w.offerStartsAt!.toISOString(),
          endsAt: new Date(
            w.offerStartsAt!.getTime() + w.service.durationMin * 60_000,
          ).toISOString(),
          staffId: w.offerStaffId,
          staffName: w.offerStaff?.name ?? null,
          expiresAt: w.offerExpiresAt!.toISOString(),
          offeredAt: w.offeredAt?.toISOString() ?? null,
        }
      : null,
    appointment: w.appointmentId
      ? {
          id: w.appointmentId,
          refCode: w.appointment?.refCode ?? null,
          startsAt: w.appointment?.startsAt.toISOString() ?? null,
          status: w.appointment?.status ?? null,
        }
      : null,
    createdAt: w.createdAt.toISOString(),
  };
}

/**
 * CRUD /waitlist (PLAN.md §7) and taking up an offer. Offers themselves are made by WaitlistOffersService (the
 * `waitlist.offer` job); this side records who is waiting, books an offer when the client says yes, and passes it on
 * when they say no.
 */
@Injectable()
export class WaitlistService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly availability: AvailabilityService,
    private readonly appointments: AppointmentsService,
    private readonly offers: WaitlistOffersService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, a.userId ? { userId: a.userId } : {});
  }

  async list(a: TenantAuth, q: WaitlistQuery) {
    manager(a);
    return this.tx(a, async (tx) => {
      const rows = await tx.waitlist.findMany({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          status: { in: q.status ?? ["waiting", "offered"] },
          ...(q.clientId ? { clientId: q.clientId } : {}),
          ...(q.branchId ? { OR: [{ branchId: q.branchId }, { branchId: null }] } : {}),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include,
        take: 500,
      });
      return rows.map(presentWaitlist);
    });
  }

  async get(a: TenantAuth, id: string) {
    manager(a);
    return this.tx(a, async (tx) => presentWaitlist(await this.row(tx, a, id)));
  }

  async create(a: TenantAuth, d: WaitlistCreate) {
    manager(a);
    const out = await this.tx(a, async (tx) => {
      const client = await tx.client.findFirst({
        where: { tenantId: a.tenantId, id: d.clientId, deletedAt: null },
        select: { id: true },
      });
      if (!client) throw notFound("Client");
      const service = await tx.service.findFirst({
        where: { tenantId: a.tenantId, id: d.serviceId, deletedAt: null, isActive: true },
      });
      if (!service) throw notFound("Service");
      const staffId = d.staffId && d.staffId !== "any" ? d.staffId : null;
      if (staffId) await this.canDo(tx, a, staffId, service.id);
      const branch = await this.availability.branchFor(tx, a.tenantId, d.branchId);
      this.notPast(d.dateTo, localDate(Date.now(), branch.timezone));
      const twice = await tx.waitlist.findFirst({
        where: {
          tenantId: a.tenantId,
          deletedAt: null,
          clientId: d.clientId,
          serviceId: d.serviceId,
          status: { in: ["waiting", "offered"] },
        },
        select: { id: true },
      });
      if (twice)
        throw new ConflictException({
          code: "ALREADY_WAITING",
          message: "This client is already on the waitlist for this service",
          details: { id: twice.id },
        });
      const w = await tx.waitlist.create({
        data: {
          tenantId: a.tenantId,
          clientId: d.clientId,
          serviceId: d.serviceId,
          staffId,
          branchId: d.branchId ? branch.id : null,
          dateFrom: asDate(d.dateFrom),
          dateTo: asDate(d.dateTo),
          timePref: d.timePref,
          notes: d.notes ?? null,
        },
        include,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "waitlist.create",
        entity: "waitlist",
        entityId: w.id,
        ip: a.ip,
        diff: {
          clientId: d.clientId,
          serviceId: d.serviceId,
          staffId,
          dateFrom: d.dateFrom,
          dateTo: d.dateTo,
          timePref: d.timePref,
        },
      });
      return presentWaitlist(w);
    });
    this.announce(a.tenantId, out.id);
    await this.offers.kick(a.tenantId);
    return out;
  }

  /** Change the days, time of day or stylist. An open offer is withdrawn: the new wishes are looked at afresh. */
  async update(a: TenantAuth, id: string, d: WaitlistUpdate) {
    manager(a);
    const out = await this.tx(a, async (tx) => {
      const w = await this.row(tx, a, id, true);
      this.open(w);
      const dateFrom = d.dateFrom ?? day(w.dateFrom);
      const dateTo = d.dateTo ?? day(w.dateTo);
      if ((Date.parse(dateTo) - Date.parse(dateFrom)) / 86_400_000 < 0)
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: "Must be on or after the first day",
          fields: { dateTo: ["Must be on or after the first day"] },
        });
      if ((Date.parse(dateTo) - Date.parse(dateFrom)) / 86_400_000 >= 31)
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: "At most 31 days",
          fields: { dateTo: ["At most 31 days"] },
        });
      const staffId =
        d.staffId === undefined ? w.staffId : d.staffId && d.staffId !== "any" ? d.staffId : null;
      if (staffId && staffId !== w.staffId) await this.canDo(tx, a, staffId, w.serviceId);
      if (d.dateTo) {
        const branch = await this.availability.branchFor(tx, a.tenantId, w.branchId ?? undefined);
        this.notPast(d.dateTo, localDate(Date.now(), branch.timezone));
      }
      const next = await tx.waitlist.update({
        where: { id: w.id },
        data: {
          staffId,
          dateFrom: asDate(dateFrom),
          dateTo: asDate(dateTo),
          ...(d.timePref ? { timePref: d.timePref } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
          status: "waiting",
          offerStartsAt: null,
          offerStaffId: null,
          offerExpiresAt: null,
        },
        include,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "waitlist.update",
        entity: "waitlist",
        entityId: w.id,
        ip: a.ip,
        diff: {
          staffId: { from: w.staffId, to: staffId },
          dateFrom: { from: day(w.dateFrom), to: dateFrom },
          dateTo: { from: day(w.dateTo), to: dateTo },
          timePref: { from: w.timePref, to: next.timePref },
          ...(w.status === "offered"
            ? { offerWithdrawn: w.offerStartsAt?.toISOString() ?? null }
            : {}),
        },
      });
      return presentWaitlist(next);
    });
    this.announce(a.tenantId, id);
    await this.offers.kick(a.tenantId);
    return out;
  }

  /** Take someone off the waitlist (they found another time, or changed their mind). Kept, marked cancelled. */
  async remove(a: TenantAuth, id: string) {
    manager(a);
    const wasOffered = await this.tx(a, async (tx) => {
      const w = await this.row(tx, a, id, true);
      if (w.status === "cancelled") return false;
      this.open(w);
      await tx.waitlist.update({
        where: { id: w.id },
        data: {
          status: "cancelled",
          offerStartsAt: null,
          offerStaffId: null,
          offerExpiresAt: null,
        },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "waitlist.cancel",
        entity: "waitlist",
        entityId: w.id,
        ip: a.ip,
        diff: { status: { from: w.status, to: "cancelled" } },
      });
      return w.status === "offered";
    });
    this.announce(a.tenantId, id);
    if (wasOffered) await this.offers.kick(a.tenantId);
  }

  /** The client said no to the time offered: they keep waiting, and that time goes to the next client. */
  async decline(a: TenantAuth, id: string, opts: Answer = {}) {
    manager(a);
    const out = await this.tx(a, async (tx) => {
      const w = await this.row(tx, a, id, true);
      this.sameOffer(w, opts);
      this.offered(w);
      const next = await tx.waitlist.update({
        where: { id: w.id },
        data: {
          status: "waiting",
          offerStartsAt: null,
          offerStaffId: null,
          offerExpiresAt: null,
          passed: withPassed(w.passed, w.offerStaffId, w.offerStartsAt) as Prisma.InputJsonValue,
        },
        include,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "waitlist.decline",
        entity: "waitlist",
        entityId: w.id,
        ip: a.ip,
        diff: { startsAt: w.offerStartsAt!.toISOString(), staffId: w.offerStaffId, ...(opts.via ? { via: opts.via } : {}) },
      });
      return presentWaitlist(next);
    });
    this.announce(a.tenantId, id);
    await this.offers.kick(a.tenantId);
    return out;
  }

  /**
   * The client said yes: book the time offered. The entry is claimed first (only one "yes" can win); if the time has
   * been booked by someone else meanwhile, the client goes back to waiting and is offered the next free time.
   */
  async book(a: TenantAuth, id: string, opts: Answer = {}) {
    manager(a);
    const claimed = await this.tx(a, async (tx) => {
      const w = await this.row(tx, a, id, true);
      this.sameOffer(w, opts);
      if (w.status === "booked" && w.appointmentId) return { done: presentWaitlist(w) };
      this.offered(w);
      if (w.offerExpiresAt!.getTime() <= Date.now())
        throw new ConflictException({
          code: "OFFER_EXPIRED",
          message: "This offer has run out; the time has gone to the next client",
        });
      await tx.waitlist.update({ where: { id: w.id }, data: { status: "booked" } });
      return { w };
    });
    if ("done" in claimed) return { entry: claimed.done, appointment: null };
    const w = claimed.w;

    let appointment: Awaited<ReturnType<AppointmentsService["create"]>>;
    try {
      appointment = await this.appointments.create(a, {
        clientId: w.clientId,
        serviceIds: [w.serviceId],
        staffId: w.offerStaffId,
        startsAt: w.offerStartsAt!.toISOString(),
        ...(w.branchId ? { branchId: w.branchId } : {}),
        notes: w.notes ?? undefined,
      });
    } catch (err) {
      const taken =
        err instanceof HttpException &&
        (err.getResponse() as { code?: string }).code === "SLOT_TAKEN";
      await this.tx(a, (tx) =>
        tx.waitlist.update({
          where: { id: w.id },
          data: taken
            ? {
                status: "waiting",
                offerStartsAt: null,
                offerStaffId: null,
                offerExpiresAt: null,
                passed: withPassed(
                  w.passed,
                  w.offerStaffId,
                  w.offerStartsAt,
                ) as Prisma.InputJsonValue,
              }
            : { status: "offered" },
        }),
      );
      if (taken) {
        this.announce(a.tenantId, id);
        await this.offers.kick(a.tenantId);
        throw new ConflictException({
          code: "SLOT_TAKEN",
          message:
            "That time has just been booked by someone else. The client is back on the waitlist.",
        });
      }
      throw err;
    }

    const entry = await this.tx(a, async (tx) => {
      const next = await tx.waitlist.update({
        where: { id: w.id },
        data: { appointmentId: appointment.id },
        include,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId || null,
        action: "waitlist.book",
        entity: "waitlist",
        entityId: w.id,
        ip: a.ip,
        diff: {
          appointmentId: appointment.id,
          startsAt: w.offerStartsAt!.toISOString(),
          staffId: w.offerStaffId,
          ...(opts.via ? { via: opts.via } : {}),
        },
      });
      return presentWaitlist(next);
    });
    this.announce(a.tenantId, id);
    return { entry, appointment };
  }

  private async row(tx: Tx, a: TenantAuth, id: string, lock = false): Promise<Row> {
    if (lock)
      await tx.$queryRaw`SELECT id FROM waitlist WHERE tenant_id = ${a.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    const w = await tx.waitlist.findFirst({
      where: { tenantId: a.tenantId, id, deletedAt: null },
      include,
    });
    if (!w) throw notFound();
    return w;
  }

  private open(w: Row) {
    if (w.status !== "waiting" && w.status !== "offered")
      throw new ConflictException({
        code: "INVALID_STATUS",
        message: `This entry is ${w.status} and can't be changed`,
        details: { status: w.status },
      });
  }

  /** An answer to one offered time (a WhatsApp tap) is for that time only, not a later offer to the same entry. */
  private sameOffer(w: Row, opts: Answer) {
    if (opts.startsAt !== undefined && w.offerStartsAt?.getTime() !== opts.startsAt)
      throw new ConflictException({ code: "OFFER_GONE", message: "This offer is no longer open" });
  }

  /**
   * "Book it" / "No thanks" on the offer's WhatsApp message (review log #68): only from the entry's own client (the
   * number it went to), for the time that message offered. Books or passes it on as the desk would, and says what
   * happened so the client can be told.
   */
  async fromWhatsApp(tenantId: string, t: { waitlistId: string; startsAt: number; yes: boolean; from: string }): Promise<WaitlistTap> {
    const caller = { userId: "", sessionId: "", tenantId, membershipId: "", role: "staff", perms: ["appointments.all"], staffId: null, modules: [], ip: "" } as unknown as TenantAuth;
    const w = await withTenant(this.prisma, tenantId, (tx) =>
      tx.waitlist.findFirst({
        where: { tenantId, id: t.waitlistId },
        select: {
          id: true,
          offerStaff: { select: { name: true } },
          client: { select: { id: true, firstName: true, phoneE164: true, householdId: true, locale: true } },
        },
      }),
    );
    // The client's own number, or (a household member without one) the holder's, where the offer went (reach.ts).
    const number = w?.client ? await withTenant(this.prisma, tenantId, (tx) => numberOf(tx, tenantId, w.client!)) : null;
    if (!w?.client || !number || number !== t.from) return { kind: "not_theirs" };
    const base = { client: { id: w.client.id, firstName: w.client.firstName, locale: w.client.locale, phoneE164: number }, startsAt: new Date(t.startsAt), staff: w.offerStaff?.name ?? "" };
    try {
      if (!t.yes) {
        await this.decline(caller, w.id, { startsAt: t.startsAt, via: "whatsapp" });
        return { kind: "declined", ...base };
      }
      const r = await this.book(caller, w.id, { startsAt: t.startsAt, via: "whatsapp" });
      return { kind: r.appointment ? "booked" : "already", ...base };
    } catch (err) {
      const code = err instanceof HttpException ? (err.getResponse() as { code?: string }).code : undefined;
      if (code === "SLOT_TAKEN") return { kind: "taken", ...base };
      if (code === "OFFER_GONE" || code === "OFFER_EXPIRED" || code === "INVALID_STATUS" || code === "NOT_FOUND") return { kind: "gone", ...base };
      throw err;
    }
  }

  private offered(w: Row) {
    if (w.status !== "offered" || !w.offerStartsAt || !w.offerExpiresAt)
      throw new ConflictException({
        code: "INVALID_STATUS",
        message: "There is no open offer to answer",
        details: { status: w.status },
      });
  }

  private notPast(dateTo: string, today: string) {
    if (dateTo < today)
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "The last day has already gone by",
        fields: { dateTo: ["Already gone by"] },
      });
  }

  private async canDo(tx: Tx, a: TenantAuth, staffId: string, serviceId: string) {
    const staff = await tx.staff.findFirst({
      where: { tenantId: a.tenantId, id: staffId, deletedAt: null },
      select: { id: true, name: true, isActive: true },
    });
    if (!staff) throw notFound("Staff member");
    const does = await tx.staffService.findFirst({
      where: { tenantId: a.tenantId, staffId, serviceId },
      select: { staffId: true },
    });
    if (!does || !staff.isActive)
      throw new ConflictException({
        code: "STAFF_CANNOT_DO",
        message: `${staff.name} doesn't do this service`,
        details: { staffId },
      });
  }

  private announce(tenantId: string, id: string) {
    this.realtime.toTenant(tenantId, "waitlist.changed", { ids: [id] });
  }
}
