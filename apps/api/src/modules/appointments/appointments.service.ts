import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PG, pgErrorCode, type PrismaClient, TenantDb, type Tx, withTenant } from "@salon/db";
import { availableSlots, localDate, pickLeastBusy } from "@salon/domain";
import type { AppointmentCreate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { AvailabilityService, staffScope } from "./availability.service";

export const slotTaken = () =>
  new ConflictException({
    code: "SLOT_TAKEN",
    message: "That time was just taken. Pick another time.",
  });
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
@Injectable()
export class AppointmentsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly availability: AvailabilityService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  async create(a: TenantAuth, d: AppointmentCreate) {
    const staffId = staffScope(a, d.staffId);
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

          // Lock everyone who could take it, in a fixed order (no deadlocks), then read their diaries.
          const candidates =
            staffId === "any"
              ? (
                  await this.availability.load(tx, a.tenantId, {
                    branchId: branch.id,
                    date,
                    serviceIds: d.serviceIds,
                    staffId,
                    now: Date.now(),
                    mode: "staff",
                  })
                ).input.staff.map((s) => s.id)
              : [staffId];
          for (const id of [...candidates].sort())
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${a.tenantId}::text || ${id}::text, 0))`;
          const l = await this.availability.load(tx, a.tenantId, {
            branchId: branch.id,
            date,
            serviceIds: d.serviceIds,
            staffId,
            now: Date.now(),
            mode: "staff",
          });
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

          const n = await TenantDb.nextCounter(tx, "appointment_ref");
          const appt = await tx.appointment.create({
            data: {
              tenantId: a.tenantId,
              branchId: branch.id,
              clientId: d.clientId ?? null,
              refCode: `A${String(n).padStart(5, "0")}`,
              status: "confirmed",
              source: d.source ?? "staff",
              startsAt: new Date(option.items[0]!.startsAt),
              endsAt: new Date(option.items[option.items.length - 1]!.endsAt),
              notes: d.notes ?? null,
              internalNotes: d.internalNotes ?? null,
              createdBy: a.userId,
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
                price: l.prices.get(it.staffId)?.get(it.serviceId) ?? "0",
                status: "confirmed",
              },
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
              staffIds: [...new Set(option.items.map((i) => i.staffId))],
              serviceIds: d.serviceIds,
              clientId: appt.clientId,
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
      if (pgErrorCode(err) === PG.exclusionViolation) throw slotTaken();
      throw err;
    }
  }

  async get(a: TenantAuth, id: string) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const r = (await tx.appointment.findFirst({
          where: { tenantId: a.tenantId, id, deletedAt: null },
          include,
        })) as Row | null;
        if (!r) throw notFound();
        if (!a.perms.includes("appointments.all")) {
          if (!a.perms.includes("appointments.own") || !a.staffId)
            throw new ForbiddenException({
              code: "FORBIDDEN",
              message: "Missing permission: appointments.all",
            });
          if (!r.appointmentItems.some((i) => i.staffId === a.staffId)) throw notFound();
        }
        return presentAppointment(r);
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
  }
}
