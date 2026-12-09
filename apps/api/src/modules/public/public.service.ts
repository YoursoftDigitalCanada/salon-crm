// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// The public booking page's data (PLAN.md §D, §7 "Public"): Pronto's `app/book/[slug]/page.tsx` loads the salon, its active
// services, its staff and its hours by slug for the booking form; this is the same, through the tenant lookups (§4).
import { createHmac } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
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
  tenantByManageToken,
  tenantBySlug,
  withTenant,
} from "@salon/db";
import type {
  AvailabilityQuery,
  PublicBooking,
  PublicManage,
  PublicOtp,
  PublicWaitlist,
  WaitlistCreate,
} from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { AuditService } from "../../common/audit.service";
import { BruteForceService } from "../../common/brute-force.service";
import { randomToken, safeEqual, sha256Hex } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { AppointmentsService } from "../appointments/appointments.service";
import { AvailabilityService } from "../appointments/availability.service";
import { CalendarFeedService } from "../appointments/calendar-feed.service";
import { WaitlistService } from "../appointments/waitlist.service";
import { googleCalendarUrl } from "@salon/domain";
import { MailService } from "../mail/mail.service";
import { messagingRules, MessagingRulesService } from "../messaging/rules.service";
import { emailDate, emailMoney, emailTime, mails } from "../mail/templates";
import { type DepositView, depositView, PaymentsService } from "../payments/payments.service";
import { normalisePhone } from "../clients/import-format";
import { VerificationService } from "./verification.service";

const gone = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "This booking page doesn't exist" });
const notFound = (what: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });
const noBooking = () =>
  new NotFoundException({ code: "NOT_FOUND", message: "We couldn't find that booking" });
const HOUR = 3_600_000;

/** A signed manage key from a message: `wa_<salon id, no dashes>_<expiry, base 36>_<HMAC>` (review log #56). */
const MANAGE_KEY = /^wa_([0-9a-f]{32})_([0-9a-z]{7})_([A-Za-z0-9_-]{43})$/;
function parseManageKey(token: string): { tenantId: string; exp: number; sig: string } | null {
  const m = MANAGE_KEY.exec(token);
  if (!m) return null;
  const h = m[1]!;
  return { tenantId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`, exp: parseInt(m[2]!, 36), sig: m[3]! };
}
/** What a client may still change themselves. */
const CHANGEABLE = ["pending", "confirmed"];
/** Nobody is signed in on the public pages: the audit row has no user, and `ip` says where it came from. */
const publicCaller = (tenantId: string, ip: string) =>
  ({
    userId: "",
    sessionId: "",
    tenantId,
    membershipId: "",
    role: "staff",
    perms: ["appointments.all"],
    staffId: null,
    modules: [],
    ip,
  }) as unknown as TenantAuth;
/** Salons that may take bookings online: not suspended or cancelled, with the bookings module on. */
const OPEN = ["trial", "active", "past_due", "read_only"];

/**
 * What anyone may see of a salon: no staff phone numbers or emails, no commission, no internal settings. Read-only salons
 * (an unpaid bill) still show their page; booking checks that separately.
 */
/** The booking page's marketing tick box (apps/booking i18n `optIn`, shown in the client's language; English here). */
const BOOKING_PAGE_OPT_IN = 'Booking page tick box: "Send me offers and news"';
/** The booking page's WhatsApp tick box (apps/booking i18n `optInWhatsapp`, in the client's language; English here). */
export const bookingPageWhatsAppWording = (salon: string) => `Booking page tick box: "Send me booking messages from ${salon} on WhatsApp"`;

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
    private readonly mail: MailService,
    private readonly feeds: CalendarFeedService,
    private readonly waitlist: WaitlistService,
    private readonly payments: PaymentsService,
    private readonly messaging: MessagingRulesService,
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
      const payments = await this.payments.active(tx, tenantId);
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
            /** The service's own deposit rule ({ mode, value }), or null to follow the salon's policy. */
            deposit: depositOverride ?? null,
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
          /** Deposits are taken only once the salon has connected Stripe or Razorpay. */
          deposits: payments != null,
          waitlistEnabled: settings?.waitlistEnabled ?? true,
          termsText: settings?.termsText ?? null,
          /** The bot-check widget to draw (Turnstile or hCaptcha); null when the check is off. */
          captcha: this.verification.captchaConfig(),
          /** Older field, kept for booking pages built before CAPTCHA_PROVIDER: the Turnstile site key, else null. */
          turnstileSiteKey: this.verification.captchaConfig()?.provider === "turnstile" ? (this.verification.captchaConfig()?.siteKey ?? null) : null,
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

  /**
   * The bot check for a booking or a waitlist entry (review finding 2). A salon that asks for a texted code had the
   * client solve the bot check to get that code (otp above), and the widget's token is spent by then: a request that
   * carries a code is checked by the code instead (right, or 400 with nothing done), never by a second token. Without a
   * code, the bot check as usual (and a salon asking for codes still refuses the booking below, OTP_REQUIRED, unless
   * this phone showed a code a moment ago).
   */
  private async humanOrCode(requireOtp: boolean, tenantId: string, phone: string, body: { otpCode?: string; captchaToken?: string; turnstileToken?: string }, ip: string): Promise<void> {
    if (requireOtp && body.otpCode) return this.verification.check(tenantId, phone, body.otpCode);
    await this.verification.human(body.captchaToken ?? body.turnstileToken, ip, "booking");
  }

  /** POST /public/:slug/otp: text a code to the phone (address cap, then the bot check; then capped per phone and salon). */
  async otp(slug: string, body: PublicOtp, ip: string) {
    const { id: tenantId } = await this.tenantOf(slug);
    await this.verification.countCodeRequest(ip);
    await this.verification.human(body.captchaToken ?? body.turnstileToken, ip, "otp");
    const { t } = await this.salon(tenantId);
    return this.verification.send(tenantId, t.name, this.phoneOf(body.phone, t.country));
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
    const { t, settings } = await this.salon(tenantId);
    const phone = this.phoneOf(body.phone, t.country);
    await this.humanOrCode(Boolean(settings?.requireOtp), tenantId, phone, body, ip);
    await withTenant(this.prisma, tenantId, (tx) => this.checkChoice(tx, tenantId, body));
    if (settings?.requireOtp) await this.verification.check(tenantId, phone, body.otpCode);

    const clientId = await this.clientFor(tenantId, phone, body, ip);
    if (body.optInWhatsapp) await this.whatsappFromBookingPage(tenantId, clientId, t.name);
    // A deposit to pay: the booking is held as pending until it's paid (PaymentsService).
    const needsDeposit = await this.payments.wouldNeedDeposit(tenantId, body.serviceIds);
    const token = randomToken(32);
    const appt = await this.appointments.create(
      { ...publicCaller(tenantId, ip), perms: [] } as TenantAuth,
      {
        branchId: body.branchId,
        clientId,
        serviceIds: body.serviceIds,
        staffId: body.staffId,
        startsAt: body.startsAt,
        notes: body.notes ?? undefined,
        source: body.via === "widget" ? "widget" : "online",
      },
      {
        mode: "online",
        status: needsDeposit || (settings && !settings.autoConfirm) ? "pending" : "confirmed",
        manageTokenHash: sha256Hex(token),
      },
    );
    const manageBase = this.env.BOOKING_URL.replace(/\/$/, "");
    const manageUrl = `${manageBase}/manage/${appt.refCode}?token=${token}`;
    const deposit = needsDeposit
      ? await this.payments.startDeposit(tenantId, appt.id, {
          reference: appt.refCode,
          salonName: t.name,
          currency: t.currency,
          services: appt.items.map((i) => i.serviceName).join(", "),
          customer: {
            name: [body.firstName, body.lastName].filter(Boolean).join(" "),
            email: body.email || null,
            phone,
          },
          manageBase,
        })
      : null;
    // Nothing to pay after all (a free service): confirmed now, unless the salon accepts bookings by hand.
    const nowStatus =
      needsDeposit && !deposit
        ? settings && !settings.autoConfirm
          ? "pending"
          : "confirmed"
        : appt.status;
    await this.confirmByEmail(
      tenantId,
      t.name,
      { ...appt, status: nowStatus },
      clientId,
      body,
      manageUrl,
      deposit,
      t.currency,
    );
    return {
      ref: appt.refCode,
      status: nowStatus,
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
      manageUrl,
      /** Due now at `payUrl` (the provider's checkout), or the booking is released at `dueAt`. */
      deposit,
    };
  }

  /**
   * The booking Flow on WhatsApp (PLAN.md review log #60). The number is the client's own WhatsApp number (Meta says
   * who wrote), so there is no Turnstile or text-message code. As on the booking page, an existing client's name is
   * never changed; a new client is added under the name typed in the Flow (or their WhatsApp name). Ticking the Flow's
   * opt-in turns on WhatsApp updates, recorded as `whatsapp_flow` with the words shown. The same online rules and
   * deposit as the booking page; a deposit's checkout link comes back for the answer message.
   * The phone receptionist books the same way (`source: "voice"`, the caller's number from caller ID; review log #75).
   */
  async bookFromWhatsApp(
    tenantId: string,
    d: {
      phone: string;
      name: string;
      serviceIds: string[];
      staffId: string;
      startsAt: string;
      optInWhatsapp: boolean;
      optInWording: string;
      source?: "whatsapp" | "voice";
      /** A family member on this number the client chose (acceptance #24; the caller found them by the number). */
      clientId?: string;
    },
  ) {
    const t0 = await withTenant(this.prisma, tenantId, (tx) =>
      tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true, enabledModules: true, slug: true } }),
    );
    if (!t0 || !OPEN.includes(t0.status) || t0.status === "read_only" || !t0.enabledModules.includes("bookings"))
      throw new ForbiddenException({ code: "BOOKINGS_CLOSED", message: "This salon isn't taking online bookings right now" });
    await this.bf.consume(d.source === "voice" ? "voice-book" : "wa-book", d.phone, { max: 20, windowS: 600 });
    const { t, settings } = await this.salon(tenantId);
    await withTenant(this.prisma, tenantId, (tx) => this.checkChoice(tx, tenantId, d));
    const [firstName, ...rest] = d.name.trim().split(/\s+/);
    const member = d.clientId ? await withTenant(this.prisma, tenantId, (tx) => tx.client.findFirst({ where: { tenantId, id: d.clientId, deletedAt: null }, select: { id: true } })) : null;
    const clientId = member?.id ?? (await this.clientFor(tenantId, d.phone, { firstName: firstName || "WhatsApp", lastName: rest.join(" ") || undefined, email: undefined, optInMarketing: false }, ""));
    if (d.optInWhatsapp)
      await withTenant(this.prisma, tenantId, async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.consent_source', 'whatsapp_flow', true), set_config('app.consent_wording', ${d.optInWording.slice(0, 200)}, true)`;
        await tx.client.updateMany({ where: { tenantId, id: clientId, optInWhatsapp: false }, data: { optInWhatsapp: true } });
      });
    const needsDeposit = await this.payments.wouldNeedDeposit(tenantId, d.serviceIds);
    const token = randomToken(32);
    const appt = await this.appointments.create(
      { ...publicCaller(tenantId, ""), perms: [] } as TenantAuth,
      { clientId, serviceIds: d.serviceIds, staffId: d.staffId, startsAt: d.startsAt, source: d.source ?? "whatsapp" },
      { mode: "online", status: needsDeposit || (settings && !settings.autoConfirm) ? "pending" : "confirmed", manageTokenHash: sha256Hex(token) },
    );
    const manageBase = this.env.BOOKING_URL.replace(/\/$/, "");
    const deposit = needsDeposit
      ? await this.payments.startDeposit(tenantId, appt.id, {
          reference: appt.refCode,
          salonName: t.name,
          currency: t.currency,
          services: appt.items.map((i) => i.serviceName).join(", "),
          customer: { name: d.name, email: null, phone: d.phone },
          manageBase,
        })
      : null;
    return { ref: appt.refCode, startsAt: appt.startsAt, manageUrl: `${manageBase}/manage/${appt.refCode}?token=${token}`, deposit };
  }

  /**
   * The booking behind a manage link: the token's hash finds the salon (a SECURITY DEFINER lookup, §4), then the
   * appointment, and the ref in the link must match it. Anything wrong is the same 404. Capped per address, so links
   * can't be guessed in bulk.
   */
  private async manageTarget(ref: string, token: string, ip: string) {
    await this.bf.consume("public-manage", ip, { max: 60, windowS: 600 });
    const hash = sha256Hex(token);
    // A link sent in a message (review log #56) names its salon and is signed; the rest are the booking page's tokens.
    const keyed = parseManageKey(token);
    const tenantId = keyed ? (keyed.exp * 1000 > Date.now() ? keyed.tenantId : null) : await tenantByManageToken(this.prisma, hash);
    if (!tenantId) throw noBooking();
    const found = await withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findFirst({
        where: { id: tenantId, deletedAt: null },
        select: { name: true, slug: true, currency: true, status: true },
      });
      const a = await tx.appointment.findFirst({
        where: keyed ? { tenantId, refCode: { equals: ref, mode: "insensitive" }, deletedAt: null } : { tenantId, manageTokenHash: hash, deletedAt: null },
        select: {
          id: true,
          refCode: true,
          branchId: true,
          status: true,
          startsAt: true,
          depositStatus: true,
          appointmentItems: {
            where: { deletedAt: null },
            select: { staffId: true, serviceId: true },
          },
          classAttendees: { where: { deletedAt: null }, select: { id: true } },
        },
      });
      const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });
      return { t, a, settings };
    });
    const { t, a, settings } = found;
    if (!t || !OPEN.includes(t.status) || !a || a.refCode.toUpperCase() !== ref.toUpperCase())
      throw noBooking();
    if (keyed && !safeEqual(keyed.sig, this.manageSig(tenantId, a.id, keyed.exp))) throw noBooking();
    return { tenantId, t, a, settings };
  }

  /**
   * What the client may still do: before the salon's windows, only a pending or confirmed booking. A place in a class or
   * a booking several stylists share is changed by the salon, not online.
   */
  private rules(
    a: {
      status: string;
      startsAt: Date;
      depositStatus: string | null;
      classAttendees: unknown[];
      appointmentItems: { staffId: string }[];
    },
    settings: { cancelWindowH: number; rescheduleWindowH: number } | null,
    tStatus: string,
  ) {
    const start = a.startsAt.getTime();
    const cancelBefore = start - (settings?.cancelWindowH ?? 4) * HOUR;
    const rescheduleBefore = start - (settings?.rescheduleWindowH ?? 4) * HOUR;
    const open = CHANGEABLE.includes(a.status);
    const now = Date.now();
    return {
      canCancel: open && now <= cancelBefore,
      // A booking still waiting for its deposit is paid (or released) first.
      canReschedule:
        open &&
        a.depositStatus !== "pending" &&
        now <= rescheduleBefore &&
        a.classAttendees.length === 0 &&
        new Set(a.appointmentItems.map((i) => i.staffId)).size === 1 &&
        tStatus !== "read_only",
      cancelBefore: new Date(cancelBefore).toISOString(),
      rescheduleBefore: new Date(rescheduleBefore).toISOString(),
    };
  }

  /** GET /public/bookings/:ref?token=: the booking, as its client sees it, and what they may still change. */
  async manageView(ref: string, token: string, ip: string) {
    const { tenantId, t, a, settings } = await this.manageTarget(ref, token, ip);
    return this.present(tenantId, a.id, t, settings);
  }

  private async present(
    tenantId: string,
    id: string,
    t: { name: string; slug: string; currency: string; status: string },
    settings: { cancelWindowH: number; rescheduleWindowH: number } | null,
  ) {
    const r = await withTenant(this.prisma, tenantId, (tx) =>
      tx.appointment.findFirstOrThrow({
        where: { tenantId, id },
        include: {
          branch: {
            select: { name: true, address: true, city: true, phone: true, timezone: true },
          },
          client: { select: { firstName: true } },
          classAttendees: { where: { deletedAt: null }, select: { id: true } },
          appointmentItems: {
            where: { deletedAt: null },
            orderBy: { startsAt: "asc" },
            include: {
              service: { select: { name: true } },
              staff: { select: { name: true } },
            },
          },
        },
      }),
    );
    const stylists = [...new Set(r.appointmentItems.map((i) => i.staffId))];
    return {
      ref: r.refCode,
      status: r.status,
      startsAt: r.startsAt.toISOString(),
      endsAt: r.endsAt.toISOString(),
      firstName: r.client?.firstName ?? null,
      salon: { name: t.name, slug: t.slug, currency: t.currency },
      branch: {
        id: r.branchId,
        name: r.branch.name,
        address: [r.branch.address, r.branch.city].filter(Boolean).join(", ") || null,
        phone: r.branch.phone,
        timezone: r.branch.timezone,
      },
      items: r.appointmentItems.map((i) => ({
        serviceId: i.serviceId,
        serviceName: i.service.name,
        staffName: i.staff.name,
        startsAt: i.startsAt.toISOString(),
        endsAt: i.endsAt.toISOString(),
        price: i.price.toString(),
      })),
      total: r.appointmentItems.reduce((n, i) => n + Number(i.price.toString()), 0).toFixed(2),
      /** The one stylist doing everything, for picking a new time with them; null when several share it. */
      staffId: stylists.length === 1 ? stylists[0]! : null,
      deposit: depositView(r, t.currency),
      ...this.rules(r, settings, t.status),
    };
  }

  /**
   * PATCH /public/bookings/:ref?token=: cancel, or move to another time (and stylist), with the calendar's own code.
   * Outside the salon's windows it's 409 TOO_LATE ("call the salon"); a new time must be one the booking page offers
   * (else 409 SLOT_TAKEN, as when booking), with a stylist who takes online bookings.
   */
  async manage(ref: string, token: string, body: PublicManage, ip: string) {
    const { tenantId, t, a, settings } = await this.manageTarget(ref, token, ip);
    const who = publicCaller(tenantId, ip);
    const allowed = this.rules(a, settings, t.status);
    const tooLate = (what: string) =>
      new ConflictException({
        code: "TOO_LATE",
        message: `It's too late to ${what} online: please call the salon`,
      });
    if (body.action === "cancel") {
      if (a.status === "cancelled") return this.present(tenantId, a.id, t, settings); // pressed twice
      if (!allowed.canCancel) throw tooLate("cancel");
      await this.cancelAsClient(who, a, body.reason ?? null, "cancelled online within the salon's window");
      return this.present(tenantId, a.id, t, settings);
    }
    if (!allowed.canReschedule) throw tooLate("change this booking");
    // One stylist does it all (canReschedule says so): a new one must take online bookings and offer the services
    // (move checks that); the time must be one the booking page offers (move's online check).
    const current = a.appointmentItems[0]!.staffId;
    const staffId = body.staffId && body.staffId !== current ? body.staffId : undefined;
    if (staffId)
      await withTenant(this.prisma, tenantId, (tx) =>
        this.checkChoice(tx, tenantId, { serviceIds: [], staffId }),
      );
    await this.appointments.move(
      who,
      a.id,
      { startsAt: body.startsAt, staffId, force: false },
      { mode: "online" },
    );
    return this.present(tenantId, a.id, t, settings);
  }

  /** The client cancels in time: the same steps whether on the booking page or by a WhatsApp button. */
  private async cancelAsClient(who: TenantAuth, a: { id: string; depositStatus: string | null }, reason: string | null, why: string) {
    // Unpaid: close the checkout first, so a payment can't land on a cancelled booking (one that does is refunded).
    if (a.depositStatus === "pending") await this.payments.release(who.tenantId, a.id, "cancelled");
    await this.appointments.setStatus(who, a.id, "cancel", { reason, scope: "one" });
    // Cancelled in time: the deposit goes back (a late cancellation or a no-show keeps it; the salon decides).
    if (a.depositStatus === "paid") await this.payments.refundDeposit(who.tenantId, a.id, why);
  }

  /* ---------------- by message: a reminder's WhatsApp buttons (review log #56) ---------------- */

  private manageSig(tenantId: string, appointmentId: string, exp: number) {
    return createHmac("sha256", this.env.REFRESH_TOKEN_PEPPER).update(`manage:${tenantId}:${appointmentId}:${exp}`).digest("base64url");
  }

  /**
   * A manage link for a message: signed for this salon and booking, good until the visit starts. The booking page's own
   * token is kept only as a hash, so it can't be sent again; a new one would stop the client's emailed link working.
   */
  manageLinkFor(tenantId: string, a: { id: string; refCode: string; startsAt: Date }) {
    const exp = Math.floor(a.startsAt.getTime() / 1000);
    const token = `wa_${tenantId.replace(/-/g, "")}_${exp.toString(36).padStart(7, "0")}_${this.manageSig(tenantId, a.id, exp)}`;
    return `${this.env.BOOKING_URL.replace(/\/$/, "")}/manage/${a.refCode}?token=${token}`;
  }

  /**
   * A reminder's Cancel or Reschedule button: the booking page's rules (the salon's windows, a booking still pending
   * or confirmed). Cancel cancels; Reschedule answers with a manage link to pick the new time.
   */
  async byMessage(tenantId: string, appointmentId: string, action: "cancel" | "reschedule") {
    const r = await withTenant(this.prisma, tenantId, async (tx) => ({
      t: await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true } }),
      a: await tx.appointment.findFirst({
        where: { tenantId, id: appointmentId, deletedAt: null },
        select: {
          id: true,
          refCode: true,
          status: true,
          startsAt: true,
          depositStatus: true,
          appointmentItems: { where: { deletedAt: null }, select: { staffId: true } },
          classAttendees: { where: { deletedAt: null }, select: { id: true } },
        },
      }),
      settings: await tx.bookingSettings.findFirst({ where: { tenantId } }),
    }));
    if (!r.t || !OPEN.includes(r.t.status) || !r.a) return { kind: "gone" as const };
    const a = r.a;
    if (a.status === "cancelled") return { kind: "alreadyCancelled" as const };
    const allowed = this.rules(a, r.settings, r.t.status);
    if (action === "cancel") {
      if (!allowed.canCancel) return { kind: CHANGEABLE.includes(a.status) ? ("tooLateCancel" as const) : ("gone" as const) };
      await this.cancelAsClient(publicCaller(tenantId, ""), a, "Cancelled by the client on WhatsApp", "cancelled on WhatsApp within the salon's window");
      return { kind: "cancelled" as const };
    }
    if (!allowed.canReschedule) return { kind: CHANGEABLE.includes(a.status) && a.startsAt.getTime() > Date.now() ? ("tooLateReschedule" as const) : ("gone" as const) };
    return { kind: "reschedule" as const, link: this.manageLinkFor(tenantId, a) };
  }

  /**
   * The phone receptionist moves one of the caller's own bookings (review log #75): the same rules as the booking page
   * (the salon's change window, one stylist, no deposit waiting, a time the booking page offers), as the client.
   */
  async rescheduleByPhone(tenantId: string, appointmentId: string, startsAt: string): Promise<{ kind: "moved" | "taken" | "tooLate" | "gone" }> {
    const r = await withTenant(this.prisma, tenantId, async (tx) => ({
      t: await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true } }),
      a: await tx.appointment.findFirst({
        where: { tenantId, id: appointmentId, deletedAt: null },
        select: { id: true, status: true, startsAt: true, depositStatus: true, appointmentItems: { where: { deletedAt: null }, select: { staffId: true } }, classAttendees: { where: { deletedAt: null }, select: { id: true } } },
      }),
      settings: await tx.bookingSettings.findFirst({ where: { tenantId } }),
    }));
    if (!r.t || !OPEN.includes(r.t.status) || !r.a || !CHANGEABLE.includes(r.a.status)) return { kind: "gone" };
    if (!this.rules(r.a, r.settings, r.t.status).canReschedule) return { kind: "tooLate" };
    try {
      await this.appointments.move(publicCaller(tenantId, ""), r.a.id, { startsAt, staffId: undefined, force: false }, { mode: "online" });
    } catch (err) {
      if (err instanceof ConflictException && (err.getResponse() as { code?: string }).code === "SLOT_TAKEN") return { kind: "taken" };
      throw err;
    }
    return { kind: "moved" };
  }

  /**
   * The phone receptionist puts the caller on the waitlist (review log #75): as the booking page's waitlist, for the
   * caller's own number (caller ID), one day, the services' first as the one to offer (any others in the notes).
   */
  async waitlistByPhone(
    tenantId: string,
    phone: string,
    name: string | null,
    d: { serviceIds: string[]; staffId: string; date: string; timePref: WaitlistCreate["timePref"]; notes: string | null },
  ) {
    const t0 = await withTenant(this.prisma, tenantId, (tx) => tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { status: true } }));
    if (!t0 || !OPEN.includes(t0.status) || t0.status === "read_only") throw new ForbiddenException({ code: "BOOKINGS_CLOSED", message: "This salon isn't taking bookings right now" });
    const { settings } = await this.salon(tenantId);
    if (settings && !settings.waitlistEnabled) throw new NotFoundException({ code: "NOT_FOUND", message: "This salon doesn't keep a waitlist" });
    await this.bf.consume("voice-waitlist", phone, { max: 10, windowS: 600 });
    await withTenant(this.prisma, tenantId, (tx) => this.checkChoice(tx, tenantId, { serviceIds: d.serviceIds, staffId: d.staffId }));
    const known = await withTenant(this.prisma, tenantId, (tx) => tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select: { id: true } }));
    if (!known && !name) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Ask the caller's name first" });
    const [firstName, ...rest] = (name ?? "").trim().split(/\s+/);
    const clientId = known?.id ?? (await this.clientFor(tenantId, phone, { firstName: firstName || "Caller", lastName: rest.join(" ") || undefined, email: undefined, optInMarketing: false }, ""));
    return this.waitlist.create(publicCaller(tenantId, ""), {
      clientId,
      serviceId: d.serviceIds[0]!,
      staffId: d.staffId,
      dateFrom: d.date,
      dateTo: d.date,
      timePref: d.timePref,
      notes: d.notes,
    });
  }

  /**
   * GET /public/:slug/ics/:ref?token=: the booking as an .ics file for the client's own calendar (Apple, Outlook).
   * The manage link's token is the key; the slug must be the booking's salon. Cancelled bookings come marked cancelled,
   * so a calendar that imported the first copy drops it.
   */
  async ics(slug: string, ref: string, token: string, ip: string) {
    const { id } = await this.tenantOf(slug).catch(() => {
      throw noBooking();
    });
    const { tenantId, a } = await this.manageTarget(ref, token, ip);
    if (tenantId !== id) throw noBooking();
    return this.feeds.forAppointment(publicCaller(tenantId, ip), a.id);
  }

  /**
   * POST /public/:slug/waitlist: no time suits, so the client asks to hear when one frees up. The same checks as
   * booking (Turnstile, the code when the salon asks for it, a service and stylist the public may choose, found or added
   * by phone); then the calendar's own waitlist entry, which the offer job (PLAN.md §9 `waitlist.offer`) works through.
   */
  async joinWaitlist(slug: string, body: PublicWaitlist, ip: string) {
    const { id: tenantId, status } = await this.tenantOf(slug);
    if (status === "read_only")
      throw new ForbiddenException({
        code: "BOOKINGS_CLOSED",
        message: "This salon isn't taking online bookings right now",
      });
    await this.bf.consume("public-waitlist", ip, { max: 10, windowS: 600 });
    const { t, settings } = await this.salon(tenantId);
    if (settings && !settings.waitlistEnabled)
      throw new NotFoundException({
        code: "NOT_FOUND",
        message: "This salon doesn't keep a waitlist",
      });
    const phone = this.phoneOf(body.phone, t.country);
    await this.humanOrCode(Boolean(settings?.requireOtp), tenantId, phone, body, ip);
    await withTenant(this.prisma, tenantId, (tx) =>
      this.checkChoice(tx, tenantId, {
        serviceIds: [body.serviceId],
        staffId: body.staffId,
        branchId: body.branchId,
      }),
    );
    if (settings?.requireOtp) await this.verification.check(tenantId, phone, body.otpCode);
    const clientId = await this.clientFor(tenantId, phone, body, ip);
    const w = await this.waitlist.create(publicCaller(tenantId, ip), {
      clientId,
      serviceId: body.serviceId,
      staffId: body.staffId,
      branchId: body.branchId,
      dateFrom: body.dateFrom,
      dateTo: body.dateTo,
      timePref: body.timePref,
      notes: body.notes ?? null,
    });
    return {
      status: w.status,
      serviceName: w.serviceName,
      dateFrom: w.dateFrom,
      dateTo: w.dateTo,
      timePref: w.timePref,
    };
  }

  /**
   * The confirmation email (Pronto's `app/api/email/confirm` → `sendBookingConfirmation`): to the email typed in the
   * form, else the client's own. It never holds up or fails the booking. The SMS/WhatsApp copy comes with messaging.
   */
  private async confirmByEmail(
    tenantId: string,
    salonName: string,
    appt: {
      refCode: string;
      status: string;
      branchId: string;
      startsAt: string;
      endsAt: string;
      items: { serviceName: string; staffName: string }[];
    },
    clientId: string,
    body: PublicBooking,
    manageUrl: string,
    deposit: DepositView | null,
    currency: string,
  ) {
    const found = await withTenant(this.prisma, tenantId, async (tx) => {
      const branch = await tx.branch.findUniqueOrThrow({
        where: { id: appt.branchId },
        select: { timezone: true, address: true, city: true },
      });
      const client = await tx.client.findFirst({
        where: { tenantId, id: clientId },
        select: { email: true },
      });
      const to = body.email || client?.email;
      if (!to) return null;
      // Phase 18F: this email goes outside the message log, so the owner's rules are asked here (as the review
      // request's, reviews.service.ts): not with automated messages turned off, nor on a day whose channels have no
      // email (the visit's branch's day).
      const rules = await messagingRules(tx, tenantId);
      const emailOk =
        rules.automatedOn &&
        (await this.messaging.byDay(tx, tenantId, [{ channel: "email", recipient: to }], { phone: null, whatsapp: false, tz: branch.timezone })).length > 0;
      return emailOk ? { branch, to } : null;
    });
    if (!found) return;
    const { branch, to } = found;
    const tz = branch.timezone;
    const address = [branch.address, branch.city].filter(Boolean).join(", ") || null;
    const serviceName = appt.items.map((i) => i.serviceName).join(", ");
    const staff = [...new Set(appt.items.map((i) => i.staffName))].join(", ");
    this.mail.sendAsSalonInBackground(
      tenantId,
      mails.bookingConfirmation(salonName, to, {
        firstName: body.firstName,
        serviceName,
        date: emailDate(appt.startsAt, tz),
        time: emailTime(appt.startsAt, tz),
        staffName: staff || null,
        address,
        ref: appt.refCode,
        pending: appt.status === "pending",
        manageUrl,
        deposit: deposit?.dueAt
          ? { amount: emailMoney(deposit.amount, currency), by: emailTime(deposit.dueAt, tz) }
          : null,
        calendarUrl: googleCalendarUrl({
          businessName: salonName,
          serviceName,
          staffName: staff || null,
          startsAt: Date.parse(appt.startsAt),
          endsAt: Date.parse(appt.endsAt),
          timezone: tz,
          address,
          reference: appt.refCode,
        }),
      }),
    );
  }

  /** The client with this phone, or a new one. Two first-time bookings at once from one phone make one client. */
  /** The booking page's tick box, as the client saw it (CASL record, PLAN.md review log #44). */
  private async consentFromBookingPage(tx: Tx) {
    await tx.$queryRaw`SELECT set_config('app.consent_source', 'booking_page', true), set_config('app.consent_wording', ${BOOKING_PAGE_OPT_IN}, true)`;
  }

  /**
   * The booking page's WhatsApp tick box (Phase 17, review of acceptance #3): Meta's opt-in, which names the salon, so
   * booking messages may go by WhatsApp (opt_in_whatsapp, recorded with these words). It is about booking messages only:
   * it never clears a STOP's marketing_unsubscribed_at, so it doesn't bring marketing back (CASL; QA rule B).
   */
  private async whatsappFromBookingPage(tenantId: string, clientId: string, salon: string) {
    await withTenant(this.prisma, tenantId, async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.consent_source', 'booking_page', true), set_config('app.consent_wording', ${bookingPageWhatsAppWording(salon).slice(0, 200)}, true)`;
      await tx.client.updateMany({ where: { tenantId, id: clientId, optInWhatsapp: false }, data: { optInWhatsapp: true } });
    });
  }

  private async clientFor(
    tenantId: string,
    phone: string,
    b: Pick<PublicBooking, "firstName" | "lastName" | "email" | "optInMarketing">,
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
          await this.consentFromBookingPage(tx);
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
      await this.consentFromBookingPage(tx);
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
