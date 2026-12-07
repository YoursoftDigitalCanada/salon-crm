import { ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type PrismaClient, tenantByIcsToken, type Tx, withTenant } from "@salon/db";
import { buildIcs, type CalendarEvent, googleCalendarUrl } from "@salon/domain";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { randomToken, sha256Hex } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "./appointments.service";

const DAY = 86_400_000;
/** What a feed carries: the last month and the next year. */
const FEED_BACK_DAYS = 30;
const FEED_AHEAD_DAYS = 365;
const FEED_LIMIT = 3000;
/** The token in a feed link: 32 random bytes, base64url. */
export const FEED_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const notFound = (what = "Staff member") =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
const fullName = (c: { firstName: string; lastName: string | null } | null) =>
  c ? [c.firstName, c.lastName].filter(Boolean).join(" ") : null;
const address = (b: { address?: string | null; city?: string | null } | null) =>
  b ? [b.address, b.city].filter(Boolean).join(", ") || null : null;

/**
 * Calendar links (PLAN.md §C): a stylist's ICS feed (a secret link their phone, Google, Apple or Outlook calendar
 * subscribes to, read-only), one appointment as an .ics file, and the "Add to Google Calendar" link for a client.
 */
@Injectable()
export class CalendarFeedService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly appointments: AppointmentsService,
    private readonly audit: AuditService,
  ) {}

  /** Settings managers for anyone; a stylist for their own feed. */
  private allowed(a: TenantAuth, staffId: string) {
    if (a.perms.includes("settings.manage") || a.staffId === staffId) return;
    throw new ForbiddenException({ code: "FORBIDDEN", message: "Only for your own calendar or with settings.manage" });
  }

  private async staff(tx: Tx, a: TenantAuth, id: string) {
    const s = await tx.staff.findFirst({
      where: { tenantId: a.tenantId, id, deletedAt: null },
      select: { id: true, name: true, icsTokenHash: true },
    });
    if (!s) throw notFound();
    return s;
  }

  private url(token: string) {
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/ics/${token}.ics`;
  }

  async status(a: TenantAuth, staffId: string) {
    this.allowed(a, staffId);
    return withTenant(this.prisma, a.tenantId, async (tx) => ({ enabled: Boolean((await this.staff(tx, a, staffId)).icsTokenHash) }), {
      userId: a.userId,
    });
  }

  /** Make the feed link (or a new one: the old link stops working). The link is shown only now. */
  async create(a: TenantAuth, staffId: string) {
    this.allowed(a, staffId);
    const token = randomToken();
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const s = await this.staff(tx, a, staffId);
        await tx.staff.update({ where: { id: s.id }, data: { icsTokenHash: sha256Hex(token) } });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: s.icsTokenHash ? "staff.ics_feed.rotate" : "staff.ics_feed.create",
          entity: "staff",
          entityId: s.id,
          ip: a.ip,
          diff: {},
        });
      },
      { userId: a.userId },
    );
    return { enabled: true, url: this.url(token) };
  }

  /** Turn the feed off: subscribed calendars stop getting updates. */
  async remove(a: TenantAuth, staffId: string) {
    this.allowed(a, staffId);
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const s = await this.staff(tx, a, staffId);
        if (!s.icsTokenHash) return;
        await tx.staff.update({ where: { id: s.id }, data: { icsTokenHash: null } });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "staff.ics_feed.delete",
          entity: "staff",
          entityId: s.id,
          ip: a.ip,
          diff: {},
        });
      },
      { userId: a.userId },
    );
  }

  /**
   * GET /ics/:token.ics (no sign-in: calendars can't send one). The stylist's appointments and classes from a month
   * back to a year ahead; cancelled and no-show ones stay in as cancelled so subscribed calendars drop them. Clients
   * appear by name only (no phone or email); internal notes never leave.
   */
  async feed(token: string): Promise<string | null> {
    if (!FEED_TOKEN.test(token)) return null;
    const hash = sha256Hex(token);
    const tenantId = await tenantByIcsToken(this.prisma, hash);
    if (!tenantId) return null;
    return withTenant(this.prisma, tenantId, async (tx) => {
      const s = await tx.staff.findFirst({
        where: { tenantId, icsTokenHash: hash, deletedAt: null, isActive: true },
        select: { id: true, name: true },
      });
      if (!s) return null;
      const salon = (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } })).name;
      const now = Date.now();
      const from = new Date(now - FEED_BACK_DAYS * DAY);
      const to = new Date(now + FEED_AHEAD_DAYS * DAY);
      const items = await tx.appointmentItem.findMany({
        where: { tenantId, staffId: s.id, deletedAt: null, startsAt: { lt: to }, endsAt: { gt: from }, appointment: { deletedAt: null } },
        orderBy: { startsAt: "asc" },
        take: FEED_LIMIT,
        include: {
          service: { select: { name: true } },
          appointment: {
            select: {
              refCode: true,
              notes: true,
              status: true,
              updatedAt: true,
              client: { select: { firstName: true, lastName: true } },
              branch: { select: { address: true, city: true } },
              classAttendees: { select: { sessionId: true }, take: 1 },
            },
          },
        },
      });
      const classes = await tx.classSession.findMany({
        where: { tenantId, staffId: s.id, deletedAt: null, startsAt: { lt: to }, endsAt: { gt: from } },
        include: {
          service: { select: { name: true } },
          classAttendees: { where: { deletedAt: null, status: { notIn: ["cancelled", "no_show"] } }, select: { id: true } },
        },
      });
      const events: CalendarEvent[] = [
        // A class's clients show as the class itself, once.
        ...items
          .filter((i) => !i.appointment.classAttendees.length)
          .map((i) => ({
            uid: `${i.id}@salon-crm`,
            startsAt: i.startsAt.getTime(),
            endsAt: i.endsAt.getTime(),
            title: [i.service.name, fullName(i.appointment.client)].filter(Boolean).join(" · "),
            description: [`Booking ${i.appointment.refCode}`, i.appointment.notes].filter(Boolean).join("\n"),
            location: address(i.appointment.branch),
            cancelled: i.status === "cancelled" || i.status === "no_show",
            updatedAt: Math.max(i.updatedAt.getTime(), i.appointment.updatedAt.getTime()),
          })),
        ...classes.map((c) => ({
          uid: `${c.id}@salon-crm`,
          startsAt: c.startsAt.getTime(),
          endsAt: c.endsAt.getTime(),
          title: `${c.service.name} (class, ${c.classAttendees.length}/${c.capacity})`,
          updatedAt: c.updatedAt.getTime(),
        })),
      ];
      return buildIcs({ name: `${s.name} · ${salon}`, events, refreshMin: 15 });
    });
  }

  /** One appointment as an .ics file, and the "Add to Google Calendar" link for it (for the client). */
  async forAppointment(a: TenantAuth, id: string) {
    const appt = await this.appointments.get(a, id);
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const r = await tx.appointment.findFirstOrThrow({
          where: { tenantId: a.tenantId, id },
          select: { updatedAt: true, branchId: true },
        });
        const branch = await tx.branch.findUniqueOrThrow({
          where: { id: r.branchId },
          select: { timezone: true, address: true, city: true },
        });
        const salon = (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true } })).name;
        const services = appt.items.map((i) => i.serviceName).join(" + ");
        const staff = [...new Set(appt.items.map((i) => i.staffName))].join(", ");
        const start = Date.parse(appt.startsAt);
        const end = Date.parse(appt.endsAt);
        const where = address(branch);
        const ics = buildIcs({
          name: salon,
          events: [
            {
              uid: `${appt.id}@salon-crm`,
              startsAt: start,
              endsAt: end,
              title: `${services} at ${salon}`,
              description: [`With ${staff}`, `Booking ${appt.refCode}`].join("\n"),
              location: where,
              cancelled: appt.status === "cancelled" || appt.status === "no_show",
              updatedAt: r.updatedAt.getTime(),
            },
          ],
        });
        const google = googleCalendarUrl({
          businessName: salon,
          serviceName: services,
          staffName: staff,
          startsAt: start,
          endsAt: end,
          timezone: branch.timezone,
          address: where,
          reference: appt.refCode,
        });
        return { ics, google, refCode: appt.refCode };
      },
      a.userId ? { userId: a.userId } : {},
    );
  }
}
