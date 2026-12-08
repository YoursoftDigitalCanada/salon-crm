import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PG, pgErrorCode, type PrismaClient, TenantDb, type Tx, withTenant } from "@salon/db";
import {
  availableSlots,
  localDate,
  localToInstant,
  pickLeastBusy,
  seriesDates,
  toRRule,
  wallClock,
  workProblem,
} from "@salon/domain";
import {
  type AppointmentCreate,
  type AppointmentMove,
  type CalendarQuery,
  STATUS_ACTIONS,
  type StatusAction,
  type StatusActionBody,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { ReviewsService } from "../reviews/reviews.service";
import { AvailabilityService, type BookingMode, staffScope } from "./availability.service";
import { GcalSyncService } from "./gcal-sync.service";
import { WaitlistOffersService } from "./waitlist-offers.service";
import { ClassesService } from "./classes.service";
import { slotTaken } from "./errors";
import { EventsService } from "../messaging/events.service";
import { WorkflowsService } from "../messaging/workflows.service";

export { slotTaken } from "./errors";
const CALENDAR_LIMIT = 2000;
/** Minutes after local midnight at an instant. */
const minuteOf = (ms: number, tz: string) => {
  const w = wallClock(ms, tz);
  return w.hh * 60 + w.mm;
};
const FINAL = ["completed", "cancelled", "no_show"];
const MIN = 60_000;

const WORK_MESSAGE = {
  closed: "The salon is closed then.",
  time_off: "is off then.",
  hours: "doesn't work then.",
} as const;

/** null for someone who sees every diary, their staff id for someone who sees only their own; 403 otherwise. */
function ownStaff(a: TenantAuth): string | null {
  if (a.perms.includes("appointments.all")) return null;
  if (a.perms.includes("appointments.own") && a.staffId) return a.staffId;
  throw new ForbiddenException({
    code: "FORBIDDEN",
    message: "Missing permission: appointments.all",
  });
}

const notFound = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "Appointment not found" });

const include = {
  appointmentItems: {
    where: { deletedAt: null },
    orderBy: { startsAt: "asc" as const },
    include: {
      service: { select: { name: true, color: true } },
      staff: { select: { name: true, color: true } },
      resource: { select: { name: true } },
    },
  },
  client: { select: { id: true, firstName: true, lastName: true, phoneE164: true } },
  classAttendees: { where: { deletedAt: null }, select: { sessionId: true } },
};

type Row = NonNullable<Awaited<ReturnType<Tx["appointment"]["findFirst"]>>> & {
  appointmentItems: {
    id: string;
    serviceId: string;
    staffId: string;
    resourceId: string | null;
    startsAt: Date;
    endsAt: Date;
    price: { toString(): string };
    durationMin: number;
    status: string;
    service: { name: string; color: string | null };
    staff: { name: string; color: string | null };
    resource: { name: string } | null;
  }[];
  client: {
    id: string;
    firstName: string;
    lastName: string | null;
    phoneE164: string | null;
  } | null;
  classAttendees?: { sessionId: string }[];
};

export function presentAppointment(r: Row) {
  return {
    id: r.id,
    refCode: r.refCode,
    branchId: r.branchId,
    status: r.status,
    source: r.source,
    startsAt: r.startsAt.toISOString(),
    endsAt: r.endsAt.toISOString(),
    notes: r.notes,
    internalNotes: r.internalNotes,
    client: r.client
      ? {
          id: r.client.id,
          name: [r.client.firstName, r.client.lastName].filter(Boolean).join(" "),
          phone: r.client.phoneE164,
        }
      : null,
    recurrenceId: r.recurrenceId,
    /** A place in this class (the calendar draws the class, not each place). */
    classId: r.classAttendees?.[0]?.sessionId ?? null,
    /** A deposit asked for online (PaymentsService), in the salon's currency; null when none was. */
    deposit: r.depositStatus
      ? {
          amount: r.depositAmount.toFixed(2),
          status: r.depositStatus,
          dueAt: r.depositStatus === "pending" ? (r.depositDueAt?.toISOString() ?? null) : null,
          paidAt: r.depositPaidAt?.toISOString() ?? null,
        }
      : null,
    createdAt: r.createdAt.toISOString(),
    items: r.appointmentItems.map((i) => ({
      id: i.id,
      serviceId: i.serviceId,
      serviceName: i.service.name,
      color: i.service.color,
      staffId: i.staffId,
      staffName: i.staff.name,
      staffColor: i.staff.color,
      resourceId: i.resourceId,
      resourceName: i.resource?.name ?? null,
      startsAt: i.startsAt.toISOString(),
      endsAt: i.endsAt.toISOString(),
      durationMin: i.durationMin,
      price: i.price.toString(),
      status: i.status,
    })),
    total: r.appointmentItems.reduce((n, i) => n + Number(i.price.toString()), 0).toFixed(2),
  };
}

/**
 * Booking (PLAN.md §8 step 7). Inside one transaction: lock the candidate staff members (the same per-staff lock the
 * database's group-capacity check takes, so one-to-one and group bookings queue behind each other), re-read their
 * diaries, run the slot engine for the requested start, and write the appointment with one item per service.
 * The exclusion constraints stay the final guarantee: two bookings racing for the same time give one 201 and one
 * 409 SLOT_TAKEN.
 */
export interface CreateOptions {
  mode?: BookingMode;
  status?: "confirmed" | "pending";
  manageTokenHash?: string;
}

@Injectable()
export class AppointmentsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly availability: AvailabilityService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly classes: ClassesService,
    private readonly waitlist: WaitlistOffersService,
    private readonly gcal: GcalSyncService,
    private readonly reviews: ReviewsService,
    private readonly events: EventsService,
    private readonly workflows: WorkflowsService,
  ) {}

  /**
   * Book. `opts` is for the public booking page: the salon's online rules (notice, how far ahead), "pending" when the
   * salon confirms online bookings by hand, and the hash of the client's manage link.
   */
  async create(a: TenantAuth, d: AppointmentCreate, opts: CreateOptions = {}) {
    const staffId = opts.mode === "online" ? (d.staffId ?? "any") : staffScope(a, d.staffId);
    const start = Date.parse(d.startsAt);
    let changed: { branchId: string; timezone: string; instants: number[] } | null = null;
    try {
      const out = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          if (
            d.clientId &&
            !(await tx.client.findFirst({
              where: { tenantId: a.tenantId, id: d.clientId, deletedAt: null },
              select: { id: true },
            }))
          )
            throw new NotFoundException({ code: "NOT_FOUND", message: "Client not found" });
          const branch = await this.availability.branchFor(tx, a.tenantId, d.branchId);
          const date = localDate(start, branch.timezone);
          const query = (day: string, who: string | "any") => ({
            branchId: branch.id,
            date: day,
            serviceIds: d.serviceIds,
            staffId: who,
            now: Date.now(),
            mode: opts.mode ?? ("staff" as const),
          });

          // Lock everyone who could take it, in a fixed order (no deadlocks), then read their diaries.
          const candidates =
            staffId === "any"
              ? (
                  await this.availability.load(tx, a.tenantId, query(date, staffId))
                ).input.staff.map((s) => s.id)
              : [staffId];
          for (const id of [...candidates].sort())
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${a.tenantId}::text || ${id}::text, 0))`;
          const l = await this.availability.load(tx, a.tenantId, query(date, staffId));
          const slot = availableSlots(l.input).slots.find((s) => s.startsAt === start);
          if (!slot) throw slotTaken();
          const option =
            staffId === "any"
              ? pickLeastBusy(slot.options, l.input.staff, {
                  start: start - 12 * 3_600_000,
                  end: start + 12 * 3_600_000,
                })
              : slot.options.find((o) => o.staffId === staffId);
          if (!option) throw slotTaken();

          const recurrence = d.repeat
            ? await tx.recurrence.create({
                data: { tenantId: a.tenantId, rule: toRRule(d.repeat) },
              })
            : null;
          const first = await this.insert(
            tx,
            a,
            d,
            branch.id,
            option,
            l.prices,
            recurrence?.id ?? null,
            opts,
          );
          const instants = [start];

          // The rest of the series: the same stylist at the same wall-clock time, where it's free.
          const series = recurrence
            ? {
                id: recurrence.id,
                booked: [{ id: first.id, startsAt: d.startsAt }],
                skipped: [] as { date: string; reason: string }[],
              }
            : null;
          if (recurrence && d.repeat) {
            const minute = minuteOf(start, branch.timezone);
            const who = option.staffId;
            let last = start;
            for (const o of seriesDates(date, d.repeat).slice(1)) {
              if (!o.date) {
                series!.skipped.push({ date: o.month, reason: "no_such_day" });
                continue;
              }
              const at = localToInstant(o.date, minute, branch.timezone);
              if (at === null) {
                series!.skipped.push({ date: o.date, reason: "no_such_time" });
                continue;
              }
              const next = await this.availability.load(tx, a.tenantId, query(o.date, who));
              const result = availableSlots(next.input);
              const fits = result.slots
                .find((s) => s.startsAt === at)
                ?.options.find((x) => x.staffId === who);
              if (!fits) {
                series!.skipped.push({
                  date: o.date,
                  reason:
                    result.reason === "closed" || result.reason === "too_far"
                      ? result.reason
                      : "unavailable",
                });
                continue;
              }
              const appt = await this.insert(
                tx,
                a,
                { ...d, startsAt: new Date(at).toISOString() },
                branch.id,
                fits,
                next.prices,
                recurrence.id,
              );
              series!.booked.push({ id: appt.id, startsAt: new Date(at).toISOString() });
              instants.push(at);
              last = at;
            }
            await tx.recurrence.update({
              where: { id: recurrence.id },
              data: { until: new Date(last) },
            });
          }

          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId || null,
            action: "appointment.create",
            entity: "appointment",
            entityId: first.id,
            ip: a.ip,
            diff: {
              refCode: first.refCode,
              startsAt: first.startsAt.toISOString(),
              staffIds: [...new Set(option.items.map((i) => i.staffId))],
              serviceIds: d.serviceIds,
              clientId: first.clientId,
              ...(series
                ? {
                    series: {
                      rule: recurrence!.rule,
                      booked: series.booked.map((b) => b.id),
                      skipped: series.skipped,
                    },
                  }
                : {}),
            },
          });
          changed = { branchId: branch.id, timezone: branch.timezone, instants };
          const shown = presentAppointment(
            (await tx.appointment.findFirstOrThrow({ where: { id: first.id }, include })) as Row,
          );
          return series ? { ...shown, series: { ...series, rule: recurrence!.rule } } : shown;
        },
        a.userId ? { userId: a.userId } : {},
      );
      await this.changed(a.tenantId, changed!, out.id);
      // The client hears of it (PLAN.md review log #43); the owners too when it came from the booking page.
      if (out.status === "confirmed") await this.events.booking(a.tenantId, out.id, "booking_confirmed", { online: opts.mode === "online" });
      if (opts.mode === "online") await this.events.newOnlineBooking(a.tenantId, out.id);
      return out;
    } catch (err) {
      if (pgErrorCode(err) === PG.exclusionViolation) throw slotTaken();
      throw err;
    }
  }

  /**
   * A walk-in being served now (POST /walk-ins/:id/serve): an appointment from this minute for one service, already in
   * progress, with the stylist asked for or whoever does the service and is free for its whole length (the least busy
   * that day). It needn't sit on the booking grid or within hours: the client is in the chair. Another booking, a class
   * or a room in use is still in the way: 409 SLOT_TAKEN (the exclusion constraint has the last word).
   */
  async startNow(
    a: TenantAuth,
    d: {
      branchId: string;
      clientId: string | null;
      serviceId: string;
      staffId: string | null;
      walkInId: string;
    },
  ) {
    const start = Math.floor(Date.now() / 60_000) * 60_000;
    let changed: { branchId: string; timezone: string; instants: number[] } | null = null;
    try {
      const out = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          const branch = await this.availability.branchFor(tx, a.tenantId, d.branchId);
          const service = await tx.service.findFirst({
            where: { tenantId: a.tenantId, id: d.serviceId, deletedAt: null, isActive: true },
            include: { serviceResources: { select: { resourceId: true } } },
          });
          if (!service)
            throw new NotFoundException({ code: "NOT_FOUND", message: "Service not found" });
          const query = (who: string | "any") => ({
            branchId: branch.id,
            date: localDate(start, branch.timezone),
            serviceIds: [service.id],
            staffId: who,
            now: start,
            mode: "staff" as const,
          });
          const candidates = (
            await this.availability.load(tx, a.tenantId, query(d.staffId ?? "any"))
          ).input.staff
            .filter((s) => s.services[service.id])
            .map((s) => s.id);
          if (d.staffId && !candidates.includes(d.staffId)) {
            const who = await tx.staff.findFirst({
              where: { tenantId: a.tenantId, id: d.staffId },
              select: { name: true },
            });
            throw new ConflictException({
              code: "STAFF_CANNOT_DO",
              message: `${who?.name ?? "This stylist"} doesn't do ${service.name}`,
              details: { staffId: d.staffId },
            });
          }
          if (!candidates.length)
            throw new ConflictException({
              code: "STAFF_CANNOT_DO",
              message: `Nobody here does ${service.name}`,
            });
          for (const id of [...candidates].sort())
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${a.tenantId}::text || ${id}::text, 0))`;
          const l = await this.availability.load(tx, a.tenantId, query(d.staffId ?? "any"));

          const overlaps = (x: { start: number; end: number }, lo: number, hi: number) =>
            x.start < hi && x.end > lo;
          const options: {
            staffId: string;
            items: {
              serviceId: string;
              staffId: string;
              resourceId: string | null;
              startsAt: number;
              endsAt: number;
            }[];
          }[] = [];
          for (const st of l.input.staff) {
            if (!st.services[service.id]) continue;
            const len = (st.services[service.id]!.durationMin ?? service.durationMin) * 60_000;
            const lo = start - service.bufferBeforeMin * 60_000;
            const hi = start + len + service.bufferAfterMin * 60_000;
            if (
              st.busy.some((b) => overlaps(b, lo, hi)) ||
              st.timeOff.some((t) => overlaps(t, lo, hi))
            )
              continue;
            if (await this.availability.classClash(tx, a.tenantId, st.id, [{ start: lo, end: hi }]))
              continue;
            const rooms = service.serviceResources.map((r) => r.resourceId);
            const room = rooms.length
              ? (l.input.resources.find(
                  (r) => rooms.includes(r.id) && !r.busy.some((b) => overlaps(b, lo, hi)),
                )?.id ?? null)
              : null;
            if (rooms.length && !room) continue;
            options.push({
              staffId: st.id,
              items: [
                {
                  serviceId: service.id,
                  staffId: st.id,
                  resourceId: room,
                  startsAt: start,
                  endsAt: start + len,
                },
              ],
            });
          }
          const option = d.staffId
            ? options.find((o) => o.staffId === d.staffId)
            : pickLeastBusy(options, l.input.staff, {
                start: start - 12 * 3_600_000,
                end: start + 12 * 3_600_000,
              });
          if (!option)
            throw new ConflictException({
              code: "SLOT_TAKEN",
              message: d.staffId
                ? "That stylist isn't free now"
                : "Nobody who does this service is free now",
            });

          const appt = await this.insert(
            tx,
            a,
            {
              clientId: d.clientId,
              serviceIds: [service.id],
              startsAt: new Date(start).toISOString(),
              source: "walk_in",
            },
            branch.id,
            option,
            l.prices,
            null,
          );
          await tx.appointment.update({ where: { id: appt.id }, data: { status: "in_progress" } });
          await tx.appointmentItem.updateMany({
            where: { tenantId: a.tenantId, appointmentId: appt.id },
            data: { status: "in_progress" },
          });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "appointment.create",
            entity: "appointment",
            entityId: appt.id,
            ip: a.ip,
            diff: {
              refCode: appt.refCode,
              startsAt: appt.startsAt.toISOString(),
              staffIds: [option.staffId],
              serviceIds: [service.id],
              clientId: appt.clientId,
              walkInId: d.walkInId,
              status: "in_progress",
            },
          });
          changed = { branchId: branch.id, timezone: branch.timezone, instants: [start] };
          return presentAppointment(
            (await tx.appointment.findFirstOrThrow({ where: { id: appt.id }, include })) as Row,
          );
        },
        { userId: a.userId },
      );
      await this.changed(a.tenantId, changed!, out.id);
      return out;
    } catch (err) {
      if (pgErrorCode(err) === PG.exclusionViolation)
        throw new ConflictException({ code: "SLOT_TAKEN", message: "That stylist isn't free now" });
      throw err;
    }
  }

  /** One appointment and its items, as the engine planned them. */
  private async insert(
    tx: Tx,
    a: TenantAuth,
    d: AppointmentCreate,
    branchId: string,
    option: {
      staffId: string;
      items: {
        serviceId: string;
        staffId: string;
        resourceId: string | null;
        startsAt: number;
        endsAt: number;
      }[];
    },
    prices: Map<string, Map<string, { toString(): string }>>,
    recurrenceId: string | null,
    opts: CreateOptions = {},
  ) {
    const n = await TenantDb.nextCounter(tx, "appointment_ref");
    const appt = await tx.appointment.create({
      data: {
        tenantId: a.tenantId,
        branchId,
        clientId: d.clientId ?? null,
        refCode: `A${String(n).padStart(5, "0")}`,
        status: opts.status ?? "confirmed",
        manageTokenHash: opts.manageTokenHash ?? null,
        source: d.source ?? "staff",
        startsAt: new Date(option.items[0]!.startsAt),
        endsAt: new Date(option.items[option.items.length - 1]!.endsAt),
        notes: d.notes ?? null,
        internalNotes: d.internalNotes ?? null,
        createdBy: a.userId || null,
        recurrenceId,
      },
    });
    for (const it of option.items)
      await tx.appointmentItem.create({
        data: {
          tenantId: a.tenantId,
          appointmentId: appt.id,
          serviceId: it.serviceId,
          staffId: it.staffId,
          resourceId: it.resourceId,
          startsAt: new Date(it.startsAt),
          endsAt: new Date(it.endsAt),
          durationMin: Math.round((it.endsAt - it.startsAt) / 60_000),
          price: prices.get(it.staffId)?.get(it.serviceId)?.toString() ?? "0",
          status: opts.status ?? "confirmed",
        },
      });
    return appt;
  }

  async get(a: TenantAuth, id: string) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => presentAppointment(await this.visible(tx, a, id)),
      a.userId ? { userId: a.userId } : {},
    );
  }

  /** The appointment if this caller may see it: everyone with `appointments.all`, otherwise only their own. */
  private async visible(tx: Tx, a: TenantAuth, id: string): Promise<Row> {
    const own = ownStaff(a);
    const r = (await tx.appointment.findFirst({
      where: { tenantId: a.tenantId, id, deletedAt: null },
      include,
    })) as Row | null;
    if (!r || (own && !r.appointmentItems.some((i) => i.staffId === own))) throw notFound();
    return r;
  }

  /**
   * POST /appointments/:id/{confirm,check-in,start,complete,cancel,no-show}. The row is locked first, so two people
   * pressing different buttons at once apply one after the other and the second sees the first's result.
   * Cancelling or a no-show frees the time: the overlap constraints ignore those statuses.
   */
  async setStatus(a: TenantAuth, id: string, action: StatusAction, body: StatusActionBody) {
    const rule = STATUS_ACTIONS[action];
    let changed: { branchId: string; timezone: string; instants: number[] } | null = null;
    let prior: string | null = null;
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${a.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
        const r = await this.visible(tx, a, id);
        prior = r.status;
        const following = body.scope === "following";
        if (following && action !== "cancel")
          throw new BadRequestException({
            code: "VALIDATION_ERROR",
            message: "Only cancelling can take the later appointments of a series too",
            fields: { scope: ["Only with cancel"] },
          });
        const targets: Row[] = [];
        if (r.status !== rule.to) {
          if (!(rule.from as readonly string[]).includes(r.status))
            throw new ConflictException({
              code: "INVALID_STATUS",
              message: `A ${r.status.replace("_", " ")} appointment can't be marked ${rule.to.replace("_", " ")}`,
              details: { status: r.status, allowed: rule.from },
            });
          if (action === "no-show" && r.startsAt.getTime() > Date.now())
            throw new ConflictException({
              code: "INVALID_STATUS",
              message: "A no-show can only be recorded once the appointment has started",
            });
          targets.push(r);
        } else if (!following) return presentAppointment(r); // pressed twice: already done

        // "This and the following": the later ones of the series that can still be cancelled (and, for a stylist
        // who sees only their own diary, only their own).
        if (following && r.recurrenceId) {
          await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${a.tenantId}::uuid AND recurrence_id = ${r.recurrenceId}::uuid AND deleted_at IS NULL AND starts_at > ${r.startsAt} ORDER BY starts_at FOR UPDATE`;
          const own = ownStaff(a);
          const later = (await tx.appointment.findMany({
            where: {
              tenantId: a.tenantId,
              recurrenceId: r.recurrenceId,
              deletedAt: null,
              startsAt: { gt: r.startsAt },
              status: { in: [...rule.from] },
            },
            orderBy: { startsAt: "asc" },
            include,
          })) as Row[];
          targets.push(
            ...later.filter((x) => !own || x.appointmentItems.some((i) => i.staffId === own)),
          );
        }

        const cancel = action === "cancel";
        for (const t of targets) {
          await tx.appointment.update({
            where: { id: t.id },
            data: {
              status: rule.to,
              ...(cancel
                ? { cancelReason: body.reason ?? null, cancelledBy: a.userId || null }
                : {}),
            },
          });
          await tx.appointmentItem.updateMany({
            where: { tenantId: a.tenantId, appointmentId: t.id, deletedAt: null },
            data: { status: rule.to },
          });
          // A place in a class follows its appointment (a cancelled one frees the place).
          await tx.classAttendee.updateMany({
            where: { tenantId: a.tenantId, appointmentId: t.id, deletedAt: null },
            data: { status: rule.to },
          });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId || null,
            action: `appointment.${action}`,
            entity: "appointment",
            entityId: t.id,
            ip: a.ip,
            diff: {
              status: { from: t.status, to: rule.to },
              ...(cancel && body.reason ? { reason: body.reason } : {}),
              ...(t.id !== id ? { withSeriesFrom: id } : {}),
            },
          });
        }
        const branch = await tx.branch.findUniqueOrThrow({
          where: { id: r.branchId },
          select: { timezone: true },
        });
        changed = {
          branchId: r.branchId,
          timezone: branch.timezone,
          instants: targets.flatMap((t) => t.appointmentItems.map((i) => i.startsAt.getTime())),
        };
        const shown = presentAppointment(
          (await tx.appointment.findFirstOrThrow({ where: { id }, include })) as Row,
        );
        return following
          ? { ...shown, alsoCancelled: targets.filter((t) => t.id !== id).map((t) => t.id) }
          : shown;
      },
      a.userId ? { userId: a.userId } : {},
    );
    if (changed) await this.changed(a.tenantId, changed, id);
    // A finished visit: ask the client for a review later (PLAN.md §11 "completed + 2h").
    if (changed && action === "complete") await this.reviews.visitCompleted(a.tenantId, id);
    // …and start the salon's workflows for a finished visit (review log #45).
    if (changed && action === "complete") await this.workflows.visitCompleted(a.tenantId, id);
    // …and the salon's workflows for a no-show (Phase 13, `appointment.no_show`), once per booking.
    if (changed && action === "no-show") await this.workflows.noShow(a.tenantId, id);
    // The client hears of a confirmation or a cancellation (PLAN.md review log #43). Nobody signed in means the
    // booking page's own flow (a paid deposit, or a hold run out): its confirmation already went by email, and a booking
    // that was only ever pending isn't cancelled to the client.
    const system = a.userId === "";
    if (changed && action === "confirm") await this.events.booking(a.tenantId, id, "booking_confirmed", { online: system });
    if (changed && action === "cancel" && (!system || prior !== "pending")) await this.events.booking(a.tenantId, id, "booking_cancelled");
    return out;
  }

  /**
   * PATCH /appointments/:id/move: the calendar's drag and drop. Every service shifts by the same amount, so their
   * order and gaps stay; `staffId` hands `fromStaffId`'s services (or all of them, when one stylist does the lot) to
   * someone else; `endsAt` stretches or shortens the last service. Prices stay as booked: the client was quoted them.
   * The new stylist must offer the service. Outside their hours, on their time off or on a closed day the move is
   * refused unless `force` is set (the receptionist confirmed); another booking in the way is always refused.
   */
  async move(a: TenantAuth, id: string, d: AppointmentMove, opts: { mode?: BookingMode } = {}) {
    const online = opts.mode === "online";
    const own = ownStaff(a);
    if (own && d.staffId && d.staffId !== own)
      throw new ForbiddenException({
        code: "FORBIDDEN",
        message: "Only someone who sees every diary can give an appointment to another stylist",
      });
    let changed: { branchId: string; timezone: string; instants: number[] } | null = null;
    let retimed = false;
    try {
      const out = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM appointments WHERE tenant_id = ${a.tenantId}::uuid AND id = ${id}::uuid FOR UPDATE`;
          const r = await this.visible(tx, a, id);
          if (FINAL.includes(r.status))
            throw new ConflictException({
              code: "INVALID_STATUS",
              message: `A ${r.status.replace("_", " ")} appointment can't be moved`,
              details: { status: r.status },
            });
          if (
            await tx.classAttendee.findFirst({
              where: { tenantId: a.tenantId, appointmentId: id, deletedAt: null },
              select: { id: true },
            })
          )
            throw new ConflictException({
              code: "IN_CLASS",
              message: "This is a place in a class: move or change the class instead",
            });
          const items = r.appointmentItems;
          const delta = Date.parse(d.startsAt) - r.startsAt.getTime();
          if (r.status === "in_progress" && delta !== 0)
            throw new ConflictException({
              code: "INVALID_STATUS",
              message: "An appointment in progress can only be made longer or shorter",
              details: { status: r.status },
            });

          // Who does what after the move.
          const stylists = [...new Set(items.map((i) => i.staffId))];
          const from = d.fromStaffId ?? (stylists.length === 1 ? stylists[0] : undefined);
          if (d.staffId && !from)
            throw new BadRequestException({
              code: "VALIDATION_ERROR",
              message: "Say whose services move: more than one stylist shares this appointment",
              fields: { fromStaffId: ["Pick the stylist whose services move"] },
            });
          if (d.staffId && !stylists.includes(from!))
            throw new BadRequestException({
              code: "VALIDATION_ERROR",
              message: "That stylist has no services in this appointment",
              fields: { fromStaffId: ["Not in this appointment"] },
            });
          if (own && items.some((i) => i.staffId !== own))
            throw new ForbiddenException({
              code: "FORBIDDEN",
              message: "Someone else's services are in this appointment: ask a manager to move it",
            });
          const last = items.length - 1;
          const plan = items.map((i, k) => {
            const startsAt = i.startsAt.getTime() + delta;
            const endsAt =
              k === last && d.endsAt ? Date.parse(d.endsAt) : i.endsAt.getTime() + delta;
            return {
              id: i.id,
              serviceId: i.serviceId,
              staffId: d.staffId && i.staffId === from ? d.staffId : i.staffId,
              startsAt,
              endsAt,
            };
          });
          const end = plan[last]!;
          if (end.endsAt - end.startsAt < 5 * MIN)
            throw new BadRequestException({
              code: "VALIDATION_ERROR",
              message: "The last service must last at least 5 minutes",
              fields: { endsAt: ["At least 5 minutes after the last service starts"] },
            });
          const unchanged = plan.every(
            (p, k) =>
              p.startsAt === items[k]!.startsAt.getTime() &&
              p.endsAt === items[k]!.endsAt.getTime() &&
              p.staffId === items[k]!.staffId,
          );
          if (unchanged) return presentAppointment(r); // dropped where it was

          // Lock everyone involved, old and new, in a fixed order: the booking path takes the same locks.
          const involved = [...new Set([...stylists, ...plan.map((p) => p.staffId)])].sort();
          for (const sid of involved)
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${a.tenantId}::text || ${sid}::text, 0))`;

          // A new stylist must offer the service.
          for (const p of plan.filter((p, k) => p.staffId !== items[k]!.staffId)) {
            const offers = await tx.staffService.findFirst({
              where: { tenantId: a.tenantId, staffId: p.staffId, serviceId: p.serviceId },
              select: { staffId: true },
            });
            const who = await tx.staff.findFirst({
              where: { tenantId: a.tenantId, id: p.staffId, deletedAt: null },
              select: { name: true, isActive: true },
            });
            if (!who)
              throw new NotFoundException({ code: "NOT_FOUND", message: "Staff member not found" });
            if (!offers || !who.isActive)
              throw new ConflictException({
                code: "STAFF_CANNOT_DO",
                message: `${who.name} doesn't do ${items.find((i) => i.id === p.id)!.service.name}`,
                details: { staffId: p.staffId, serviceId: p.serviceId },
              });
          }

          // Their hours, time off and closures, on the day it now starts (buffers included, as when booking).
          const branch = await tx.branch.findUniqueOrThrow({
            where: { id: r.branchId },
            select: { timezone: true },
          });
          // (A client moving their own booking gets the booking page's check below instead.)
          if (!d.force && !online) {
            const date = localDate(plan[0]!.startsAt, branch.timezone);
            const l = await this.availability.load(tx, a.tenantId, {
              branchId: r.branchId,
              date,
              serviceIds: [],
              staffId: "any",
              now: Date.now(),
              mode: "staff",
            });
            const buffers = new Map(
              (
                await tx.service.findMany({
                  where: { tenantId: a.tenantId, id: { in: plan.map((p) => p.serviceId) } },
                  select: { id: true, bufferBeforeMin: true, bufferAfterMin: true },
                })
              ).map((s) => [s.id, s]),
            );
            for (const sid of [...new Set(plan.map((p) => p.staffId))]) {
              const ranges = plan
                .filter((p) => p.staffId === sid)
                .map((p) => ({
                  start: p.startsAt - (buffers.get(p.serviceId)?.bufferBeforeMin ?? 0) * MIN,
                  end: p.endsAt + (buffers.get(p.serviceId)?.bufferAfterMin ?? 0) * MIN,
                }));
              const problem = workProblem(l.input, sid, ranges);
              if (!problem) continue;
              const name =
                (await tx.staff.findFirst({ where: { id: sid }, select: { name: true } }))?.name ??
                "";
              if (problem === "no_staff")
                throw new ConflictException({
                  code: "STAFF_CANNOT_DO",
                  message: `${name} doesn't take bookings at this branch`,
                  details: { staffId: sid },
                });
              throw new ConflictException({
                code: "OUTSIDE_HOURS",
                message:
                  problem === "closed" ? WORK_MESSAGE.closed : `${name} ${WORK_MESSAGE[problem]}`,
                details: { staffId: sid, reason: problem, canForce: true },
              });
            }
          }

          // A class takes its stylist's time: never drop onto one, even when forced.
          for (const sid of [...new Set(plan.map((p) => p.staffId))])
            if (
              await this.availability.classClash(
                tx,
                a.tenantId,
                sid,
                plan
                  .filter((p) => p.staffId === sid)
                  .map((p) => ({ start: p.startsAt, end: p.endsAt })),
              )
            )
              throw slotTaken();

          // Take the items out of the overlap checks, then put them back at their new times: moving one at a time
          // would let an item collide with its own neighbour's old time.
          await tx.appointmentItem.updateMany({
            where: { tenantId: a.tenantId, appointmentId: id, deletedAt: null },
            data: { deletedAt: new Date() },
          });
          // A client moving their own booking (the manage link) may only pick a time the booking page would offer
          // them: on the grid, with notice, not too far ahead, the stylist free (their old time no longer counts).
          if (online) {
            const l = await this.availability.load(tx, a.tenantId, {
              branchId: r.branchId,
              date: localDate(plan[0]!.startsAt, branch.timezone),
              serviceIds: plan.map((p) => p.serviceId),
              staffId: plan[0]!.staffId,
              now: Date.now(),
              mode: "online",
            });
            if (!availableSlots(l.input).slots.some((x) => x.startsAt === plan[0]!.startsAt))
              throw slotTaken();
          }
          for (const p of plan)
            await tx.appointmentItem.update({
              where: { id: p.id },
              data: {
                staffId: p.staffId,
                startsAt: new Date(p.startsAt),
                endsAt: new Date(p.endsAt),
                durationMin: Math.round((p.endsAt - p.startsAt) / MIN),
                deletedAt: null,
              },
            });
          await tx.appointment.update({
            where: { id },
            data: { startsAt: new Date(plan[0]!.startsAt), endsAt: new Date(end.endsAt) },
          });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId || null,
            action: "appointment.move",
            entity: "appointment",
            entityId: id,
            ip: a.ip,
            diff: {
              startsAt: {
                from: r.startsAt.toISOString(),
                to: new Date(plan[0]!.startsAt).toISOString(),
              },
              endsAt: { from: r.endsAt.toISOString(), to: new Date(end.endsAt).toISOString() },
              ...(d.staffId ? { staffId: { from, to: d.staffId } } : {}),
              ...(d.force ? { forced: true } : {}),
            },
          });
          changed = {
            branchId: r.branchId,
            timezone: branch.timezone,
            instants: [r.startsAt.getTime(), plan[0]!.startsAt],
          };
          retimed = r.startsAt.getTime() !== plan[0]!.startsAt;
          return presentAppointment(
            (await tx.appointment.findFirstOrThrow({ where: { id }, include })) as Row,
          );
        },
        a.userId ? { userId: a.userId } : {},
      );
      if (changed) await this.changed(a.tenantId, changed, id);
      // A new time: the client hears of it (another stylist at the same time isn't news to them).
      if (changed && retimed) await this.events.booking(a.tenantId, id, "booking_rescheduled");
      return out;
    } catch (err) {
      if (pgErrorCode(err) === PG.exclusionViolation) throw slotTaken();
      throw err;
    }
  }

  /** GET /calendar: what the day / week / month views draw, plus the stylists' time off. */
  async calendar(a: TenantAuth, q: CalendarQuery) {
    const own = ownStaff(a);
    const from = new Date(q.from);
    const to = new Date(q.to);
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const branch = await this.availability.branchFor(tx, a.tenantId, q.branchId);
        const staffFilter = own ? [own] : q.staffIds;
        const rows = (await tx.appointment.findMany({
          where: {
            tenantId: a.tenantId,
            branchId: branch.id,
            deletedAt: null,
            startsAt: { lt: to },
            endsAt: { gt: from },
            ...(q.includeCancelled ? {} : { status: { notIn: ["cancelled", "no_show"] } }),
            ...(staffFilter
              ? { appointmentItems: { some: { staffId: { in: staffFilter }, deletedAt: null } } }
              : {}),
          },
          orderBy: [{ startsAt: "asc" }, { refCode: "asc" }],
          take: CALENDAR_LIMIT,
          include,
        })) as Row[];
        const timeOff = await tx.staffTimeOff.findMany({
          where: {
            tenantId: a.tenantId,
            deletedAt: null,
            startsAt: { lt: to },
            endsAt: { gt: from },
            staff: { deletedAt: null, OR: [{ branchId: null }, { branchId: branch.id }] },
            ...(staffFilter ? { staffId: { in: staffFilter } } : {}),
          },
          orderBy: { startsAt: "asc" },
        });
        return {
          branchId: branch.id,
          timezone: branch.timezone,
          from: from.toISOString(),
          to: to.toISOString(),
          truncated: rows.length === CALENDAR_LIMIT,
          appointments: rows.map(presentAppointment),
          classes: await this.classes.inRange(tx, a.tenantId, branch.id, from, to, own),
          timeOff: timeOff.map((t) => ({
            id: t.id,
            staffId: t.staffId,
            startsAt: t.startsAt.toISOString(),
            endsAt: t.endsAt.toISOString(),
            // why someone is off is for managers; colleagues just see the block
            reason: own ? null : t.reason,
          })),
        };
      },
      { userId: a.userId },
    );
  }

  private async changed(
    tenantId: string,
    c: { branchId: string; timezone: string; instants: number[] },
    id: string,
  ) {
    await this.availability.invalidate(tenantId, c.branchId, c.timezone, c.instants);
    this.realtime.toTenant(tenantId, "appointments.changed", { id, branchId: c.branchId });
    // Time may have come free (a cancellation, a no-show, a move): the waitlist gets a look.
    await this.waitlist.kick(tenantId);
    // The stylists' Google Calendars follow (PLAN.md §9 gcal.sync).
    await this.gcal.appointment(tenantId, id);
  }
}
