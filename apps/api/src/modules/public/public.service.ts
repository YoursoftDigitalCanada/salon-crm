// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// The public booking page's data (PLAN.md §D, §7 "Public"): Pronto's `app/book/[slug]/page.tsx` loads the salon, its active
// services, its staff and its hours by slug for the booking form; this is the same, through the tenant lookups (§4).
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  PG,
  pgErrorCode,
  type PrismaClient,
  type Tx,
  tenantByHost,
  tenantBySlug,
  withTenant,
} from "@salon/db";
import type { AvailabilityQuery, PublicBooking, PublicOtp } from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { AuditService } from "../../common/audit.service";
import { BruteForceService } from "../../common/brute-force.service";
import { randomToken, sha256Hex } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "../appointments/appointments.service";
import { AvailabilityService } from "../appointments/availability.service";
import { normalisePhone } from "../clients/import-format";
import { VerificationService } from "./verification.service";

const gone = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "This booking page doesn't exist" });
const notFound = (what: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
/** Salons that may take bookings online: not suspended or cancelled, with the bookings module on. */
const OPEN = ["trial", "active", "past_due", "read_only"];

/**
 * What anyone may see of a salon: no staff phone numbers or emails, no commission, no internal settings. Read-only salons
 * (an unpaid bill) still show their page; booking checks that separately.
 */
@Injectable()
export class PublicService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly slots: AvailabilityService,
    private readonly appointments: AppointmentsService,
    private readonly verification: VerificationService,
    private readonly bf: BruteForceService,
    private readonly audit: AuditService,
  ) {}

  /** The salon behind a slug ("glow-studio") or a verified custom domain, if it takes bookings online. */
  async tenantOf(slugOrHost: string): Promise<{ id: string; status: string }> {
    const id = slugOrHost.includes(".")
      ? await tenantByHost(this.prisma, slugOrHost)
      : await tenantBySlug(this.prisma, slugOrHost);
    if (!id) throw gone();
    const t = await withTenant(this.prisma, id, (tx) =>
      tx.tenant.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, status: true, enabledModules: true },
      }),
    );
    if (!t || !OPEN.includes(t.status) || !t.enabledModules.includes("bookings")) throw gone();
    return { id: t.id, status: t.status };
  }

  /** GET /public/:slug: the salon page and everything the booking form needs. */
  async page(slug: string) {
    const { id: tenantId, status } = await this.tenantOf(slug);
    return withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: {
          name: true,
          slug: true,
          businessType: true,
          logoUrl: true,
          brandColor: true,
          currency: true,
          timezone: true,
          locale: true,
          country: true,
        },
      });
      const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });
      const branches = await tx.branch.findMany({
        where: { tenantId, deletedAt: null, isActive: true },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: {
          id: true,
          name: true,
          address: true,
          city: true,
          lat: true,
          lng: true,
          phone: true,
          timezone: true,
          isDefault: true,
        },
      });
      const hours = await tx.businessHour.findMany({
        where: { tenantId, branchId: { in: branches.map((b) => b.id) } },
        orderBy: { weekday: "asc" },
      });
      const services = await tx.service.findMany({
        where: { tenantId, deletedAt: null, isActive: true, onlineBookable: true },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          description: true,
          durationMin: true,
          price: true,
          priceType: true,
          capacity: true,
          imageUrl: true,
          categoryId: true,
          depositOverride: true,
        },
      });
      const offered = await tx.staffService.findMany({
        where: {
          tenantId,
          serviceId: { in: services.map((s) => s.id) },
          staff: { deletedAt: null, isActive: true, isBookable: true },
        },
        select: { staffId: true, serviceId: true, priceOverride: true, durationOverride: true },
      });
      const staff = await tx.staff.findMany({
        where: {
          tenantId,
          deletedAt: null,
          isActive: true,
          isBookable: true,
          id: { in: [...new Set(offered.map((o) => o.staffId))] },
        },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          title: true,
          bio: true,
          avatarUrl: true,
          color: true,
          branchId: true,
        },
      });
      const categories = await tx.serviceCategory.findMany({
        where: {
          tenantId,
          deletedAt: null,
          id: { in: services.flatMap((s) => (s.categoryId ? [s.categoryId] : [])) },
        },
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: { id: true, name: true },
      });
      const shown = new Set(staff.map((s) => s.id));
      return {
        salon: { ...t, takesBookings: status !== "read_only" },
        branches: branches.map((b) => ({
          ...b,
          hours: hours
            .filter((h) => h.branchId === b.id)
            .map((h) => ({
              weekday: h.weekday,
              isClosed: h.isClosed,
              openTime: h.openTime,
              closeTime: h.closeTime,
              breakStart: h.breakStart,
              breakEnd: h.breakEnd,
            })),
        })),
        categories,
        services: services
          // A service nobody bookable does can't be booked online: leave it off.
          .filter((s) => offered.some((o) => o.serviceId === s.id && shown.has(o.staffId)))
          .map(({ depositOverride, ...s }) => ({
            ...s,
            price: s.price.toString(),
            hasDepositOverride: depositOverride != null,
            staff: offered
              .filter((o) => o.serviceId === s.id && shown.has(o.staffId))
              .map((o) => ({
                id: o.staffId,
                price: (o.priceOverride ?? s.price).toString(),
                durationMin: o.durationOverride ?? s.durationMin,
              })),
          })),
        staff,
        booking: {
          allowAnyStaff: settings?.allowAnyStaff ?? true,
          requireOtp: settings?.requireOtp ?? false,
          minNoticeMin: settings?.minNoticeMin ?? 60,
          maxAdvanceDays: settings?.maxAdvanceDays ?? 60,
          slotIntervalMin: settings?.slotIntervalMin ?? 15,
          cancelWindowH: settings?.cancelWindowH ?? 4,
          rescheduleWindowH: settings?.rescheduleWindowH ?? 4,
          depositMode: settings?.depositMode ?? "none",
          depositValue: (settings?.depositValue ?? 0).toString(),
          waitlistEnabled: settings?.waitlistEnabled ?? true,
          termsText: settings?.termsText ?? null,
          /** For the Turnstile widget; null when the check is off. */
          turnstileSiteKey: this.env.TURNSTILE_SECRET
            ? (this.env.TURNSTILE_SITE_KEY ?? null)
            : null,
        },
      };
    });
  }

  /** GET /public/:slug/availability: free times for online booking (the salon's notice and how-far-ahead rules apply). */
  async availability(slug: string, q: AvailabilityQuery) {
    const { id: tenantId } = await this.tenantOf(slug);
    await withTenant(this.prisma, tenantId, (tx) => this.checkChoice(tx, tenantId, q));
    return this.slots.findFor(tenantId, q, q.staffId, "online");
  }

  /** What the public may ask for: services bookable online, a bookable stylist (or "any", if allowed), an open branch. */
  private async checkChoice(
    tx: Tx,
    tenantId: string,
    q: { serviceIds: string[]; staffId: string; branchId?: string },
  ) {
    const services = await tx.service.count({
      where: {
        tenantId,
        id: { in: q.serviceIds },
        deletedAt: null,
        isActive: true,
        onlineBookable: true,
      },
    });
    if (services !== new Set(q.serviceIds).size) throw notFound("Service");
    if (q.staffId !== "any") {
      const s = await tx.staff.count({
        where: { tenantId, id: q.staffId, deletedAt: null, isActive: true, isBookable: true },
      });
      if (!s) throw notFound("Staff member");
    } else {
      const settings = await tx.bookingSettings.findFirst({
        where: { tenantId },
        select: { allowAnyStaff: true },
      });
      if (settings && !settings.allowAnyStaff) throw notFound("Staff member");
    }
    if (q.branchId) {
      const b = await tx.branch.count({
        where: { tenantId, id: q.branchId, deletedAt: null, isActive: true },
      });
      if (!b) throw notFound("Branch");
    }
  }

  /** The salon's name and country (phones are read the way that country writes them), and its booking rules. */
  private async salon(tenantId: string) {
    return withTenant(this.prisma, tenantId, async (tx) => ({
      t: await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { name: true, country: true, currency: true },
      }),
      settings: await tx.bookingSettings.findFirst({ where: { tenantId } }),
    }));
  }

  private phoneOf(raw: string, country: string): string {
    const phone = normalisePhone(raw, country);
    if (!phone)
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "That doesn't look like a phone number",
        fields: { phone: ["That doesn't look like a phone number"] },
      });
    return phone;
  }

  /** POST /public/:slug/otp: text a code to the phone (Turnstile first; capped per phone, address and salon). */
  async otp(slug: string, body: PublicOtp, ip: string) {
    const { id: tenantId } = await this.tenantOf(slug);
    await this.verification.human(body.turnstileToken, ip);
    const { t } = await this.salon(tenantId);
    return this.verification.send(tenantId, t.name, this.phoneOf(body.phone, t.country), ip);
  }

  /**
   * POST /public/:slug/bookings (Pronto's `app/api/book/route.ts`): a name and a phone, no account. The client is found
   * by phone (or added). Unlike Pronto, an existing client's name is never changed from the public page (anyone can type
   * a phone number): only a missing email is filled in, and marketing consent can be given here but not taken away.
   * The slot is checked and booked by the same code as the calendar, under the salon's online rules. Answers with the
   * manage link, shown only now.
   */
  async book(slug: string, body: PublicBooking, ip: string) {
    const { id: tenantId, status } = await this.tenantOf(slug);
    if (status === "read_only")
      throw new ForbiddenException({
        code: "BOOKINGS_CLOSED",
        message: "This salon isn't taking online bookings right now",
      });
    // Pronto's limit: 20 booking attempts per address in 10 minutes.
    await this.bf.consume("public-book", ip, { max: 20, windowS: 600 });
    await this.verification.human(body.turnstileToken, ip);
    const { t, settings } = await this.salon(tenantId);
    const phone = this.phoneOf(body.phone, t.country);
    await withTenant(this.prisma, tenantId, (tx) => this.checkChoice(tx, tenantId, body));
    if (settings?.requireOtp) await this.verification.check(tenantId, phone, body.otpCode);

    const clientId = await this.clientFor(tenantId, phone, body, ip);
    const token = randomToken(32);
    // Nobody is signed in: the audit row has no user, and `ip` says where it came from.
    const who = {
      userId: "",
      sessionId: "",
      tenantId,
      membershipId: "",
      role: "staff",
      perms: [],
      staffId: null,
      modules: [],
      ip,
    } as unknown as TenantAuth;
    const appt = await this.appointments.create(
      who,
      {
        branchId: body.branchId,
        clientId,
        serviceIds: body.serviceIds,
        staffId: body.staffId,
        startsAt: body.startsAt,
        notes: body.notes ?? undefined,
        source: "online",
      },
      {
        mode: "online",
        status: settings && !settings.autoConfirm ? "pending" : "confirmed",
        manageTokenHash: sha256Hex(token),
      },
    );
    return {
      ref: appt.refCode,
      status: appt.status,
      startsAt: appt.startsAt,
      endsAt: appt.endsAt,
      items: appt.items.map((i) => ({
        serviceName: i.serviceName,
        staffName: i.staffName,
        startsAt: i.startsAt,
        endsAt: i.endsAt,
        price: i.price,
      })),
      total: appt.total,
      currency: t.currency,
      manageUrl: `${this.env.BOOKING_URL.replace(/\/$/, "")}/manage/${appt.refCode}?token=${token}`,
    };
  }

  /** The client with this phone, or a new one. Two first-time bookings at once from one phone make one client. */
  private async clientFor(
    tenantId: string,
    phone: string,
    b: PublicBooking,
    ip: string,
  ): Promise<string> {
    const find = () =>
      withTenant(this.prisma, tenantId, (tx) =>
        tx.client.findFirst({
          where: { tenantId, phoneE164: phone, deletedAt: null },
          select: { id: true, email: true, optInMarketing: true },
        }),
      );
    let c = await find();
    if (!c) {
      try {
        const made = await withTenant(this.prisma, tenantId, async (tx) => {
          const row = await tx.client.create({
            data: {
              tenantId,
              firstName: b.firstName,
              lastName: b.lastName || null,
              phoneE164: phone,
              email: b.email ?? null,
              source: "online booking",
              optInMarketing: b.optInMarketing,
            },
            select: { id: true },
          });
          await this.audit.write(tx, {
            tenantId,
            userId: null,
            action: "client.create",
            entity: "client",
            entityId: row.id,
            ip,
            diff: { source: "online booking" },
          });
          return row;
        });
        return made.id;
      } catch (err) {
        if (pgErrorCode(err) !== PG.uniqueViolation) throw err;
        c = await find();
        if (!c) throw err;
      }
    }
    const id = c.id;
    const known = c;
    await withTenant(this.prisma, tenantId, async (tx) => {
      // An email another client already uses isn't copied over: the phone typed here may not be the caller's own.
      const emailFree =
        !known.email &&
        b.email &&
        !(await tx.client.count({
          where: { tenantId, email: b.email, deletedAt: null, id: { not: id } },
        }));
      const fill = {
        ...(emailFree ? { email: b.email } : {}),
        ...(b.optInMarketing && !known.optInMarketing ? { optInMarketing: true } : {}),
      };
      if (Object.keys(fill).length) await tx.client.update({ where: { id }, data: fill });
    });
    return c.id;
  }
}
