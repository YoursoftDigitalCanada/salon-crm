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
import { AuditService } from "../../common/audit.service";
import { ENV, PRISMA } from "../../infra/infra.module";
import { AvailabilityService } from "../appointments/availability.service";
import { emailMoney } from "../mail/templates";
import { addToHousehold, HOUSEHOLD_MAX, HouseholdFullError, peopleOnNumber, personNamed, removeAddedMember } from "../clients/household";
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
  /** WhatsApp: the language the sender's greeting was in, when they have none of their own (review item 12). */
  localeHint?: MessageLocale | null;
}

@Injectable()
export class SalonPorts {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly pub: PublicService,
    private readonly slots: AvailabilityService,
    private readonly audit: AuditService,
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
        // Everyone on the number: a family's shared phone sees the bookings of each of them (acceptance #24).
        const people = await peopleOnNumber(tx, tenantId, phone);
        if (!people.length) return [];
        return tx.appointment.findMany({
          where: { tenantId, clientId: { in: people.map((p) => p.id) }, deletedAt: null, status: { in: ["pending", "confirmed"] }, startsAt: { gt: new Date() }, ...(refCode ? { refCode } : {}) },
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
        services: page.services.map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, price: emailMoney(s.price, page.salon.currency, ch.locale), staff: s.staff.map((o) => ({ id: o.id, name: staffName(o.id) ?? "" })) })),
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
        // Rows made from here on are this booking's: the greeting's language goes to a client it creates (review item 12).
        const started = new Date();
        const who = await this.personFor(tenantId, phone, d);
        let r;
        try {
          r = await this.pub.bookFromWhatsApp(tenantId, { phone, name: d.name ?? ch.name ?? ch.fallbackName, serviceIds: d.serviceIds, staffId: d.staffId, startsAt: d.startsAt, optInWhatsapp: false, optInWording: "", source: ch.source, clientId: who?.id });
        } catch (err) {
          // Someone new was added for this booking and it failed: they go again (review item 10), so a retry adds them once.
          if (who?.created) await withTenant(this.prisma, tenantId, (tx) => removeAddedMember(tx, tenantId, who.id));
          throw err;
        }
        // A client this booking made keeps the greeting's language as their own (review item 12).
        if (ch.localeHint)
          await withTenant(this.prisma, tenantId, async (tx) => {
            const b = await tx.appointment.findFirst({ where: { tenantId, refCode: r.ref }, select: { clientId: true } });
            if (b?.clientId) await tx.client.updateMany({ where: { tenantId, id: b.clientId, locale: null, createdAt: { gte: started } }, data: { locale: ch.localeHint! } });
          });
        const [a] = await mine(r.ref);
        return {
          person: who?.name ?? null,
          ...(a ? view(a) : { ref: r.ref, when: when(new Date(r.startsAt)), services: "", staff: null, manageUrl: r.manageUrl }),
          manageUrl: r.manageUrl,
          status: a?.status ?? "pending",
          depositUrl: r.deposit?.payUrl ?? null,
          depositAmount: r.deposit ? emailMoney(r.deposit.amount, r.deposit.currency, ch.locale) : null,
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
        return this.infoOf({ name: page.salon.name, slug: page.salon.slug, branch: b ?? null, bookingPage: true, cancelWindowH: page.booking.cancelWindowH, deposits: page.booking.deposits, depositMode: page.booking.depositMode, depositValue: page.booking.depositValue, money: (v) => emailMoney(v, page.salon.currency, ch.locale) });
      },
    };
    return { port, mine, view, when, phone };
  }

  /**
   * Who a booking from this number is for (acceptance #24). One person (or nobody yet) on the number: as before, the
   * number's own client (a new person, with `newPerson`, joins the holder's household). Several: `person` must name one
   * of them, or a new one with `newPerson`; otherwise the model is told to ask, with their names.
   */
  private async personFor(tenantId: string, phone: string, d: { person?: string; newPerson?: boolean }): Promise<{ id: string; name: string; created: boolean } | null> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const people = await peopleOnNumber(tx, tenantId, phone);
      const names = people.map((p) => p.firstName).join(", ");
      const asked = d.person?.trim();
      // Someone new: only their full name can mean a person already here (review item 10), not a shared first name.
      const named = personNamed(people, asked, { fullOnly: d.newPerson === true });
      if (named) return { id: named.id, name: [named.firstName, named.lastName].filter(Boolean).join(" "), created: false };
      if (asked && d.newPerson && people.length) {
        if (people.length >= HOUSEHOLD_MAX) throw new Error(`At most ${HOUSEHOLD_MAX} people can share one number (${names}). Book for one of them, or give the booking page link from salon_info.`);
        const [firstName, ...rest] = asked.split(/\s+/);
        let id: string;
        try {
          id = await addToHousehold(tx, tenantId, people[0]!.id, { firstName: firstName!, lastName: rest.join(" ") || null, source: "family member" });
        } catch (err) {
          if (err instanceof HouseholdFullError) throw new Error(`At most ${HOUSEHOLD_MAX} people can share one number (${names}). Book for one of them, or give the booking page link from salon_info.`);
          throw err;
        }
        await this.audit.write(tx, { tenantId, userId: null, action: "client.household.add", entity: "client", entityId: id, diff: { holder: people[0]!.id, name: asked, via: "ai" } });
        return { id, name: asked, created: true };
      }
      // The number has a holder and the request names someone who isn't on it (review item 10): ask, even with one person.
      if (asked && people.length) throw new Error(`"${asked}" isn't one of the people on this number (${names}). Ask again; if it's someone new, confirm their name and book with new_person true.`);
      if (people.length < 2) return null;
      throw new Error(`Several people share this number (${names}). Ask who the booking is for (or someone else), then book with their first name as person.`);
    });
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
    /** A fixed deposit as the client reads it (review item 14: "45,00 $" in French for a Canadian salon). */
    money?: (v: string) => string;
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
      deposits: d.deposits && d.depositMode !== "none" ? { mode: d.depositMode, value: d.depositValue, ...(d.depositMode === "fixed" && d.money ? { amount: d.money(d.depositValue) } : {}) } : null,
    };
  }

  /**
   * salon_info's answer read straight from the salon's rows, for a salon whose booking page is off (no bookings module,
   * or not open) as well: the same reads as PublicService.page (the first open branch, its hours, the booking
   * settings' defaults, deposits once a payment account is connected); booking_page is null when there is none.
   */
  async infoFor(tenantId: string): Promise<Record<string, unknown>> {
    return withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, status: true, enabledModules: true, deletedAt: true, currency: true, locale: true } });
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
        money: (v) => emailMoney(v, t.currency, t.locale),
      });
    });
  }
}
