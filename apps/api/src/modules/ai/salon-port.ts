// The salon side of the AI's booking tools (packages/ai-tools salonTools), shared by the WhatsApp bot (wa-ai.service.ts)
// and the phone receptionist (voice-tools.service.ts), so both answer prices and free times and book, list and cancel
// the same way (PLAN.md review log #62, #75). Moved here from wa-ai.service.ts unchanged, except that the booking's
// source (WhatsApp or phone) and the name a new client gets without one are now the channel's. salon_info's answer is
// built in one place (infoOf) from the booking page, or from the salon's rows when it has none (infoFor, for calls).
import { Inject, Injectable } from "@nestjs/common";
import type { PortBooking, SalonPort } from "@salon/ai-tools";
import { type PrismaClient, withTenant } from "@salon/db";
import type { MessageLocale } from "@salon/domain";
import { PAYMENT_PROVIDERS } from "@salon/shared";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { AvailabilityService } from "../appointments/availability.service";
import { emailMoney } from "../mail/templates";
import { visitWhen } from "../messaging/events.service";
import { PublicService } from "../public/public.service";

// The salon statuses whose booking page is open (public.service.ts OPEN).
const OPEN = ["trial", "active", "past_due", "read_only"];
const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export type Page = Awaited<ReturnType<PublicService["page"]>>;

export interface ClientChannel {
  source: "whatsapp" | "voice";
  /** The client's own number (E.164), or null when the channel has none. */
  phone: string | null;
  /** The client's name, if known; a new client without one is added under `fallbackName`. */
  name: string | null;
  fallbackName: string;
  locale: MessageLocale;
}

@Injectable()
export class SalonPorts {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly pub: PublicService,
    private readonly slots: AvailabilityService,
  ) {}

  /** The booking tools' view of the salon: this salon, this client's number, nothing else. */
  forClient(tenantId: string, page: Page, ch: ClientChannel) {
    const tz = page.branches[0]?.timezone ?? page.salon.timezone;
    const staffName = (id: string) => page.staff.find((s) => s.id === id)?.name ?? null;
    const when = (at: Date, zone = tz) => {
      const w = visitWhen(at, zone, ch.locale, page.salon.country);
      return `${w.date}, ${w.time}`;
    };
    const phone = ch.phone?.startsWith("+") ? ch.phone : null;
    const mine = (refCode?: string) =>
      withTenant(this.prisma, tenantId, async (tx) => {
        const c = phone ? await tx.client.findFirst({ where: { tenantId, phoneE164: phone, deletedAt: null }, select: { id: true } }) : null;
        if (!c) return [];
        return tx.appointment.findMany({
          where: { tenantId, clientId: c.id, deletedAt: null, status: { in: ["pending", "confirmed"] }, startsAt: { gt: new Date() }, ...(refCode ? { refCode } : {}) },
          orderBy: { startsAt: "asc" },
          take: 5,
          select: { id: true, refCode: true, startsAt: true, status: true, branch: { select: { timezone: true } }, appointmentItems: { where: { deletedAt: null }, select: { staffId: true, service: { select: { name: true } } } } },
        });
      });
    const view = (a: Awaited<ReturnType<typeof mine>>[number]): PortBooking => ({
      ref: a.refCode,
      when: when(a.startsAt, a.branch.timezone),
      services: a.appointmentItems.map((i) => i.service.name).join(", "),
      staff: [...new Set(a.appointmentItems.map((i) => (i.staffId ? staffName(i.staffId) : null)).filter(Boolean))].join(", ") || null,
      manageUrl: this.pub.manageLinkFor(tenantId, a),
    });
    const known = (ids: string[]) => {
      const bad = ids.filter((id) => !page.services.some((s) => s.id === id));
      if (bad.length) throw new Error("Unknown service: use the ids from list_services");
    };
    const port: Omit<SalonPort, "handoff"> = {
      services: async () => ({
        currency: page.salon.currency,
        allowAnyStaff: page.booking.allowAnyStaff,
        services: page.services.map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, price: emailMoney(s.price, page.salon.currency), staff: s.staff.map((o) => ({ id: o.id, name: staffName(o.id) ?? "" })) })),
      }),
      times: async (d) => {
        known(d.serviceIds);
        if (d.staffId === "any" && !page.booking.allowAnyStaff) throw new Error("This salon asks clients to pick a person");
        const r = await this.slots.findFor(tenantId, { serviceIds: d.serviceIds, staffId: d.staffId, date: d.date } as never, d.staffId, "online");
        return { date: d.date, times: r.slots.map((s) => ({ startsAt: s.startsAt, time: s.time })) };
      },
      book: async (d) => {
        known(d.serviceIds);
        if (!phone) throw new Error(ch.source === "voice" ? "The caller's number is hidden: send them the booking page instead (salon_info), or take a message" : "This chat has no phone number to book with: give the booking page link from salon_info instead");
        const r = await this.pub.bookFromWhatsApp(tenantId, { phone, name: d.name ?? ch.name ?? ch.fallbackName, serviceIds: d.serviceIds, staffId: d.staffId, startsAt: d.startsAt, optInWhatsapp: false, optInWording: "", source: ch.source });
        const [a] = await mine(r.ref);
        return {
          ...(a ? view(a) : { ref: r.ref, when: when(new Date(r.startsAt)), services: "", staff: null, manageUrl: r.manageUrl }),
          manageUrl: r.manageUrl,
          status: a?.status ?? "pending",
          depositUrl: r.deposit?.payUrl ?? null,
          depositAmount: r.deposit ? emailMoney(r.deposit.amount, r.deposit.currency) : null,
        };
      },
      bookings: async () => (await mine()).map(view),
      cancel: async (ref) => {
        const [a] = await mine(ref);
        if (!a) return { result: "not_found" };
        const r = await this.pub.byMessage(tenantId, a.id, "cancel");
        return { result: r.kind === "cancelled" ? "cancelled" : r.kind === "alreadyCancelled" ? "already_cancelled" : r.kind === "tooLateCancel" ? "too_late" : "not_found" };
      },
      info: async () => {
        const b = page.branches[0];
        return this.infoOf({ name: page.salon.name, slug: page.salon.slug, branch: b ?? null, bookingPage: true, cancelWindowH: page.booking.cancelWindowH, deposits: page.booking.deposits, depositMode: page.booking.depositMode, depositValue: page.booking.depositValue });
      },
    };
    return { port, mine, view, when, phone };
  }

  /** salon_info's answer (the WhatsApp bot's and the receptionist's). */
  private infoOf(d: {
    name: string;
    slug: string;
    branch: { address: string | null; city: string | null; lat: unknown; lng: unknown; phone: string | null; hours: Array<{ weekday: number; isClosed: boolean; openTime: string | null; closeTime: string | null; breakStart: string | null; breakEnd: string | null }> } | null;
    bookingPage: boolean;
    cancelWindowH: number;
    deposits: boolean;
    depositMode: string;
    depositValue: string;
  }): Record<string, unknown> {
    const b = d.branch;
    const where = [b?.address, b?.city].filter(Boolean).join(", ");
    return {
      name: d.name,
      address: where || null,
      map: b?.lat != null && b?.lng != null ? `https://maps.google.com/?q=${String(b.lat)},${String(b.lng)}` : where ? `https://maps.google.com/?q=${encodeURIComponent(where)}` : null,
      phone: b?.phone ?? null,
      opening_hours: (b?.hours ?? []).map((h) => ({ day: WEEKDAY[h.weekday] ?? String(h.weekday), open: h.isClosed ? "closed" : `${h.openTime}–${h.closeTime}`, break: h.breakStart && h.breakEnd ? `${h.breakStart}–${h.breakEnd}` : null })),
      booking_page: d.bookingPage ? `${this.env.BOOKING_URL.replace(/\/$/, "")}/${d.slug}` : null,
      cancel_or_move_up_to_hours_before: d.cancelWindowH,
      deposits: d.deposits && d.depositMode !== "none" ? { mode: d.depositMode, value: d.depositValue } : null,
    };
  }

  /**
   * salon_info's answer read straight from the salon's rows, for a salon whose booking page is off (no bookings module,
   * or not open) as well: the same reads as PublicService.page (the first open branch, its hours, the booking
   * settings' defaults, deposits once a payment account is connected); booking_page is null when there is none.
   */
  async infoFor(tenantId: string): Promise<Record<string, unknown>> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, status: true, enabledModules: true, deletedAt: true } });
      const b = await tx.branch.findFirst({ where: { tenantId, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { id: true, address: true, city: true, lat: true, lng: true, phone: true } });
      const hours = b ? await tx.businessHour.findMany({ where: { tenantId, branchId: b.id }, orderBy: { weekday: "asc" } }) : [];
      const settings = await tx.bookingSettings.findFirst({ where: { tenantId } });
      const paid = await tx.integration.count({ where: { tenantId, provider: { in: [...PAYMENT_PROVIDERS] }, status: "connected", deletedAt: null, configEnc: { not: null } } });
      return this.infoOf({
        name: t.name,
        slug: t.slug,
        branch: b ? { ...b, hours } : null,
        bookingPage: !t.deletedAt && OPEN.includes(t.status) && t.enabledModules.includes("bookings"),
        cancelWindowH: settings?.cancelWindowH ?? 4,
        deposits: paid > 0,
        depositMode: settings?.depositMode ?? "none",
        depositValue: (settings?.depositValue ?? 0).toString(),
      });
    });
  }
}
