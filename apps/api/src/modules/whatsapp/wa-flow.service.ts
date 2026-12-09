// The salon's WhatsApp assistant (PLAN.md §2I "Book via WhatsApp, structured", review log #60):
// - "Hi" (or "menu") gets a list: Book / My bookings / Prices / Location / Talk to us. Each answer is free-form, so it
//   goes out only inside Meta's 24 hours, which the client's own message has just opened.
// - Book opens the salon's booking Flow (when it's published), else answers with the booking page's link.
// - The Flow's screens ask our endpoint (POST /hooks/whatsapp/flow/:tenant) for live services, staff, days and times,
//   then book with the booking page's rules (PublicService.bookFromWhatsApp). Meta's app encrypts every request with
//   the number's business public key; the private key is ours, kept encrypted (`wa_accounts.flow_key_enc`).
// - Each Flow message carries a random flow token, kept 24 hours in Redis with the salon and the client's address: the
//   endpoint believes only the token for who is booking.
// Set up per salon by whoever manages settings (Settings → Channels → WhatsApp): a key pair, the public key uploaded to
// Meta, then the Flow created and published (Meta asks for a verified business to publish).
import { createHmac } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { greetingLocale, isGreeting, MESSAGE_LOCALES, type MessageLocale, messageLocale, parseWaMenu, parseWaPerson, renderTemplate, WA_BOT, WA_MENU_ITEMS, WA_PERSON, type WaMenuItem, waLangHintKey, waMenuId } from "@salon/domain";
import {
  waCreateFlow,
  waFlowClient,
  WaFlowError,
  waFlowKeyPair,
  waFlowMessage,
  waFlowOpen,
  type WaFlowRequest,
  waFlowSeal,
  waFlowStatus,
  type WaIncoming,
  waListMessage,
  waSetBusinessPublicKey,
  waVerifySignature,
} from "@salon/whatsapp";
import type { WaFlowView } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt, randomToken } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { AvailabilityService } from "../appointments/availability.service";
import { ChannelsService } from "../channels/channels.service";
import { emailMoney } from "../mail/templates";
import { addToHousehold, HouseholdFullError, peopleOnNumber, removeAddedMember } from "../clients/household";
import { visitWhen } from "../messaging/events.service";
import { NotifyService } from "../messaging/notify.service";
import { PublicService } from "../public/public.service";
import { bookingFlowJson, FLOW_SCREENS } from "./wa-flow-json";
import { WhatsAppService } from "./whatsapp.service";

/** The event the assistant's answers are logged under (as the reminder buttons' answers). */
export const WA_BOT_REPLY = "whatsapp_reply";
const TOKEN = "wa:flow:";
const TOKEN_TTL_S = 86_400;
/** The language a greeting picked for someone who isn't a client with a language yet (Phase 17, review log #79), for the menu's answers. */

interface FlowSession {
  tenantId: string;
  /** The client's WhatsApp address: E.164, or Meta's user id when the number is hidden. */
  address: string;
  name: string | null;
  locale: MessageLocale;
  /** A family's shared phone (acceptance #24): the person the client chose, or someone new (named on the last screen). */
  clientId?: string;
  newPerson?: boolean;
}

const asIds = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x)) : []);
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

@Injectable()
export class WaFlowService {
  private readonly log = new Logger("WaFlow");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly wa: WhatsAppService,
    private readonly channels: ChannelsService,
    private readonly pub: PublicService,
    private readonly slots: AvailabilityService,
    private readonly notify: NotifyService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /* ---------------- set-up (Settings → Channels → WhatsApp) ---------------- */

  private async row(tenantId: string) {
    return withTenant(this.prisma, tenantId, (tx) =>
      tx.waFlow.findFirst({ where: { tenantId, kind: "booking", deletedAt: null }, orderBy: { createdAt: "desc" } }),
    );
  }

  private present(r: Awaited<ReturnType<WaFlowService["row"]>>): WaFlowView {
    if (!r) return { status: "none", flowId: null, errors: [], updatedAt: null };
    const json = (r.json ?? {}) as { errors?: string[] };
    return { status: r.status === "published" ? "published" : "draft", flowId: r.metaFlowId, errors: json.errors ?? [], updatedAt: r.updatedAt.toISOString() };
  }

  /** GET /whatsapp/flows/booking */
  async view(a: TenantAuth): Promise<WaFlowView> {
    return this.present(await this.row(a.tenantId));
  }

  /**
   * POST /whatsapp/flows/booking: (re)creates the salon's booking Flow. A new key pair each time the number has none;
   * the public key is uploaded first (Meta signs it), then the Flow is created and published in one call.
   */
  async setup(a: TenantAuth): Promise<WaFlowView> {
    const acct = await this.wa.account(a.tenantId);
    if (!acct) throw new BadRequestException({ code: "WHATSAPP_NOT_CONNECTED", message: "Connect WhatsApp first." });
    const f = this.channels.fetch;
    const t = await withTenant(this.prisma, a.tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true, locale: true } }), { userId: a.userId });
    const keys = await withTenant(this.prisma, a.tenantId, (tx) => tx.waAccount.findUniqueOrThrow({ where: { id: acct.id }, select: { flowKeyEnc: true } }));
    let created;
    try {
      if (!keys.flowKeyEnc) {
        const pair = waFlowKeyPair();
        await waSetBusinessPublicKey(f, acct.accessToken, acct.phoneNumberId, pair.publicPem);
        await withTenant(this.prisma, a.tenantId, (tx) => tx.waAccount.update({ where: { id: acct.id }, data: { flowKeyEnc: encrypt(this.env.ENCRYPTION_KEY, pair.privatePem) } }));
      }
      const texts = WA_BOT[messageLocale(t.locale)].screens;
      created = await waCreateFlow(f, acct.accessToken, acct.wabaId, {
        name: `booking_${Date.now().toString(36)}`,
        categories: ["APPOINTMENT_BOOKING"],
        flowJson: bookingFlowJson(texts, t.name),
        endpointUri: `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/hooks/whatsapp/flow/${a.tenantId}`,
        publish: true,
      });
    } catch (err) {
      this.log.warn(`booking Flow set-up failed: ${String(err)}`);
      throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `WhatsApp didn't accept the booking form: ${err instanceof Error ? err.message : "no answer"}` });
    }
    const errors = created.validationErrors.map((e) => `${e.error}: ${e.message}`);
    // Published at once when Meta found nothing wrong; otherwise it stays a draft (Book then sends the booking page link).
    let status = errors.length ? "draft" : "published";
    if (!errors.length) {
      const live = await waFlowStatus(f, acct.accessToken, created.id).catch(() => null);
      if (live && live !== "PUBLISHED") status = "draft";
    }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await tx.waFlow.updateMany({ where: { tenantId: a.tenantId, kind: "booking", deletedAt: null }, data: { deletedAt: new Date() } });
        await tx.waFlow.create({ data: { tenantId: a.tenantId, waAccountId: acct.id, kind: "booking", metaFlowId: created.id, status, json: { errors } } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.flow_setup", entity: "wa_flow", ip: a.ip, diff: { kind: "booking", flowId: created.id, status } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /* ---------------- the "Hi" menu ---------------- */

  /** True when the assistant answered this message (it doesn't go to the Inbox then). */
  async onMessage(tenantId: string, m: WaIncoming): Promise<boolean> {
    const address = m.from ?? m.userId;
    if (!address) return false;
    // The Flow's own completion message: the booking was made (and answered) by the endpoint.
    if (m.flowReply) return true;
    const person = parseWaPerson(m.buttonId);
    if (person) {
      await this.forPerson(tenantId, m, address, person);
      return true;
    }
    const item = parseWaMenu(m.buttonId);
    if (item) {
      await this.pick(tenantId, m, address, item);
      return item !== "human";
    }
    if (m.type === "text" && isGreeting(m.text)) {
      await this.menu(tenantId, m, address);
      return true;
    }
    return false;
  }

  private async who(tenantId: string, address: string, greeting?: string | null) {
    // A greeting only one language says ("Bonjour", "Namaste") sets the menu's language for 24 hours for a sender without
    // a language of their own; "Hi" keeps the salon's (review log #79). A client's own language always wins, and their
    // greeting writes no hint (review item 12).
    const key = waLangHintKey(tenantId, address);
    const { t, c } = await withTenant(this.prisma, tenantId, async (tx) => ({
      t: await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, slug: true, locale: true, country: true, currency: true } }),
      c: address.startsWith("+") ? await tx.client.findFirst({ where: { tenantId, phoneE164: address, deletedAt: null }, select: { id: true, firstName: true, locale: true } }) : null,
    }));
    if (c?.locale) return { t, c, locale: messageLocale(c.locale, t.locale) };
    const said = greetingLocale(greeting);
    if (said) await this.redis.set(key, said, "EX", TOKEN_TTL_S);
    const hint = said ?? (await this.redis.get(key));
    return { t, c, locale: messageLocale(hint, t.locale) };
  }

  private send(tenantId: string, m: WaIncoming, address: string, body: string, opts: { interactive?: Record<string, unknown>; clientId?: string | null; suffix?: string } = {}) {
    return this.notify.notify(tenantId, {
      event: WA_BOT_REPLY,
      channel: "whatsapp",
      recipient: address,
      dedupeKey: `wa-bot:${m.id}${opts.suffix ?? ""}`,
      body,
      clientId: opts.clientId ?? null,
      payload: opts.interactive ? { interactive: opts.interactive } : null,
    });
  }

  private async menu(tenantId: string, m: WaIncoming, address: string) {
    const { t, c, locale } = await this.who(tenantId, address, m.text);
    const x = WA_BOT[locale].menu;
    const body = renderTemplate(x.body, { salon: t.name });
    const interactive = waListMessage({
      body,
      button: x.button,
      sections: [{ title: renderTemplate(x.section, { salon: t.name }).slice(0, 24), rows: WA_MENU_ITEMS.map((i) => ({ id: waMenuId(i), ...x.rows[i] })) }],
    });
    await this.send(tenantId, m, address, body, { interactive, clientId: c?.id });
  }

  private async pick(tenantId: string, m: WaIncoming, address: string, item: WaMenuItem) {
    const { t, c, locale } = await this.who(tenantId, address);
    const x = WA_BOT[locale];
    const bookingPage = `${this.env.BOOKING_URL.replace(/\/$/, "")}/${t.slug}`;
    if (item === "book") {
      const flow = await this.row(tenantId);
      // Several people on this number (a family, acceptance #24): first, whom the booking is for.
      if (flow?.status === "published" && flow.metaFlowId && address.startsWith("+")) {
        const people = await withTenant(this.prisma, tenantId, (tx) => peopleOnNumber(tx, tenantId, address));
        if (people.length > 1) {
          const p = WA_PERSON[locale];
          const interactive = waListMessage({
            body: p.body,
            button: p.button,
            sections: [{ title: p.section.slice(0, 24), rows: [...people.slice(0, 9).map((x) => ({ id: `person:${x.id}`, title: x.firstName.slice(0, 24) })), { id: "person:new", title: p.someoneElse.slice(0, 24) }] }],
          });
          await this.send(tenantId, m, address, p.body, { interactive, clientId: c?.id, suffix: ":person" });
          return;
        }
      }
      await this.offerBooking(tenantId, m, address, {});
      return;
    }
    if (item === "human") {
      await this.send(tenantId, m, address, renderTemplate(x.human, { salon: t.name }), { clientId: c?.id });
      return;
    }
    if (item === "location") {
      const b = await withTenant(this.prisma, tenantId, (tx) =>
        tx.branch.findFirst({ where: { tenantId, deletedAt: null, isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { address: true, city: true, lat: true, lng: true } }),
      );
      const where = [b?.address, b?.city].filter(Boolean).join(", ");
      const map = b?.lat != null && b?.lng != null ? `https://maps.google.com/?q=${String(b.lat)},${String(b.lng)}` : `https://maps.google.com/?q=${encodeURIComponent(where)}`;
      // No address on file yet: the salon's page, which shows how to reach it.
      const body = where ? renderTemplate(x.location, { salon: t.name, address: where, map }).trim() : `${t.name}: ${bookingPage}`;
      await this.send(tenantId, m, address, body, { clientId: c?.id });
      return;
    }
    if (item === "prices") {
      const services = await withTenant(this.prisma, tenantId, (tx) =>
        tx.service.findMany({ where: { tenantId, deletedAt: null, isActive: true, onlineBookable: true }, orderBy: [{ sort: "asc" }, { name: "asc" }], take: 20, select: { name: true, price: true, durationMin: true } }),
      );
      const lines = services.map((s) => `• ${s.name}: ${emailMoney(s.price.toString(), t.currency, locale)} (${s.durationMin} min)`);
      const body = [renderTemplate(x.prices.header, { salon: t.name }), ...lines, "", renderTemplate(x.prices.more, { link: bookingPage })].join("\n");
      await this.send(tenantId, m, address, body, { clientId: c?.id });
      return;
    }
    // My bookings: the upcoming ones of the client with this number, each with its own change-or-cancel link.
    const upcoming = c
      ? await withTenant(this.prisma, tenantId, async (tx) =>
          tx.appointment.findMany({
            // Everyone on the number (a family's shared phone, acceptance #24).
            where: { tenantId, clientId: { in: [c.id, ...(await peopleOnNumber(tx, tenantId, address)).map((p) => p.id)] }, deletedAt: null, status: { in: ["pending", "confirmed"] }, startsAt: { gt: new Date() } },
            orderBy: { startsAt: "asc" },
            take: 5,
            select: { id: true, refCode: true, startsAt: true, branch: { select: { timezone: true } }, appointmentItems: { where: { deletedAt: null }, select: { service: { select: { name: true } } } } },
          }),
        )
      : [];
    const body = upcoming.length
      ? [
          renderTemplate(x.bookings.header, { salon: t.name }),
          ...upcoming.map((a) =>
            renderTemplate(x.bookings.line, { ...visitWhen(a.startsAt, a.branch.timezone, locale, t.country), services: a.appointmentItems.map((i) => i.service.name).join(", "), link: this.pub.manageLinkFor(tenantId, a) }),
          ),
        ].join("\n")
      : renderTemplate(x.bookings.none, { salon: t.name });
    await this.send(tenantId, m, address, body, { clientId: c?.id });
  }

  /** Book: the salon's Flow (for the person chosen on a shared number), else the booking page's link. */
  private async offerBooking(tenantId: string, m: WaIncoming, address: string, who: { clientId?: string; newPerson?: boolean }) {
    const { t, c, locale } = await this.who(tenantId, address);
    const x = WA_BOT[locale];
    const flow = await this.row(tenantId);
    // The Flow books by phone number: a client whose number Meta hides (only a user id) gets the booking page.
    if (flow?.status === "published" && flow.metaFlowId && address.startsWith("+")) {
      const token = randomToken(24);
      const s: FlowSession = { tenantId, address, name: m.name ?? null, locale, ...who };
      await this.redis.set(TOKEN + token, JSON.stringify(s), "EX", TOKEN_TTL_S);
      const body = renderTemplate(x.flow.body, { salon: t.name });
      await this.send(tenantId, m, address, body, { interactive: waFlowMessage({ body, cta: x.flow.cta, flowId: flow.metaFlowId, flowToken: token }), clientId: c?.id });
    } else await this.send(tenantId, m, address, renderTemplate(x.bookLink, { link: `${this.env.BOOKING_URL.replace(/\/$/, "")}/${t.slug}` }), { clientId: c?.id });
  }

  /** The client picked whom the booking is for (acceptance #24): only someone on this number, or someone new. */
  private async forPerson(tenantId: string, m: WaIncoming, address: string, picked: string) {
    if (picked === "new") return this.offerBooking(tenantId, m, address, { newPerson: true });
    const people = await withTenant(this.prisma, tenantId, (tx) => peopleOnNumber(tx, tenantId, address));
    const p = people.find((x) => x.id === picked);
    return this.offerBooking(tenantId, m, address, p ? { clientId: p.id } : {});
  }

  /* ---------------- the Flow's endpoint ---------------- */

  /**
   * POST /hooks/whatsapp/flow/:tenant. Meta signs the body with the app secret (432 when it doesn't match); the request
   * is opened with the salon's private key (421 when it can't be). Returns the sealed answer (base64 text).
   */
  async endpoint(tenantId: string, raw: Buffer | undefined, signature: string | undefined, body: unknown): Promise<string> {
    if (!raw || !signature) throw new WaFlowError(432, "Bad signature");
    // Phase 18C: a salon on its own Meta app has its Flow requests signed with that app's secret (only that one);
    // every other salon, or an unknown one, with the platform app's.
    const salonApp = /^[0-9a-f-]{36}$/i.test(tenantId) ? await this.wa.appOf(tenantId) : null;
    const app = salonApp?.own ? salonApp : this.wa.app;
    if (!app || !waVerifySignature(app.appSecret, raw, signature)) throw new WaFlowError(432, "Bad signature");
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw new WaFlowError(421, "Unknown salon");
    const acct = await withTenant(this.prisma, tenantId, (tx) =>
      tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null }, select: { flowKeyEnc: true } }),
    );
    if (!acct?.flowKeyEnc) throw new WaFlowError(421, "No Flow key");
    const { request, aesKey, iv } = waFlowOpen(body, decrypt(this.env.ENCRYPTION_KEY, acct.flowKeyEnc));
    return waFlowSeal(await this.answer(tenantId, request), aesKey, iv);
  }

  private async answer(tenantId: string, r: WaFlowRequest): Promise<unknown> {
    if (r.action === "ping") return { data: { status: "active" } };
    // The app tells us about an error it showed (a bad answer of ours): noted, acknowledged.
    if (r.data && "error" in r.data) {
      this.log.warn(`Flow error from WhatsApp: ${JSON.stringify(r.data).slice(0, 300)}`);
      return { data: { acknowledged: true } };
    }
    const raw = r.flow_token ? await this.redis.get(TOKEN + r.flow_token) : null;
    const s = raw ? (JSON.parse(raw) as FlowSession) : null;
    if (!s || s.tenantId !== tenantId) throw new WaFlowError(427, "Flow token no longer valid");
    const d = r.data ?? {};
    if (r.action === "INIT" || r.action === "BACK" || d.step === undefined) return this.servicesScreen(tenantId, s);
    if (d.step === "services" || d.step === "times") return this.whenScreen(tenantId, s, asIds(d.services ?? d.service_ids), d.staff, d.date);
    if (d.step === "confirm") return this.confirmScreen(tenantId, s, asIds(d.service_ids), d.staff, d.date, d.time);
    if (d.step === "book") return this.book(tenantId, s, r.flow_token!, d);
    return this.servicesScreen(tenantId, s);
  }

  private async page(tenantId: string) {
    const slug = await withTenant(this.prisma, tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } }));
    return this.pub.page(slug.slug);
  }

  private async servicesScreen(tenantId: string, s: FlowSession) {
    const p = await this.page(tenantId);
    return {
      screen: FLOW_SCREENS.services,
      data: {
        services: p.services.slice(0, 20).map((x) => ({ id: x.id, title: x.name.slice(0, 30), description: `${x.durationMin} min · ${emailMoney(x.price, p.salon.currency, s.locale)}`.slice(0, 300) })),
      },
    };
  }

  /** Who can do every chosen service (and "Anyone" when the salon allows it), the days open to booking, and free times. */
  private async whenScreen(tenantId: string, s: FlowSession, serviceIds: string[], staff: unknown, date: unknown, note?: string) {
    const p = await this.page(tenantId);
    const chosen = p.services.filter((x) => serviceIds.includes(x.id));
    if (!chosen.length) return this.servicesScreen(tenantId, s);
    const can = p.staff.filter((st) => chosen.every((x) => x.staff.some((o) => o.id === st.id)));
    const options = [...(p.booking.allowAnyStaff && can.length > 1 ? [{ id: "any", title: WA_BOT[s.locale].screens.anyone }] : []), ...can.map((st) => ({ id: st.id, title: st.name.slice(0, 30) }))];
    const tz = p.branches[0]?.timezone ?? p.salon.timezone;
    const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
    const now = Date.now();
    const base = {
      service_ids: chosen.map((x) => x.id),
      staff: options,
      min_date: day(now + p.booking.minNoticeMin * 60_000),
      max_date: day(now + p.booking.maxAdvanceDays * 86_400_000),
    };
    const staffId = typeof staff === "string" && options.some((o) => o.id === staff) ? staff : null;
    if (!staffId || !isDate(date)) return { screen: FLOW_SCREENS.when, data: { ...base, times: [], has_times: false, note: note ?? "", show_note: Boolean(note) } };
    const found = await this.slots.findFor(tenantId, { serviceIds: base.service_ids, staffId, date }, staffId, "online");
    const times = found.slots.slice(0, 200).map((x) => ({ id: x.startsAt, title: x.time }));
    const t = WA_BOT[s.locale].screens;
    const shown = note ?? (times.length ? "" : t.noTimes);
    return { screen: FLOW_SCREENS.when, data: { ...base, times, has_times: times.length > 0, note: shown, show_note: Boolean(shown) } };
  }

  private async confirmScreen(tenantId: string, s: FlowSession, serviceIds: string[], staff: unknown, date: unknown, time: unknown) {
    if (typeof time !== "string" || Number.isNaN(Date.parse(time))) return this.whenScreen(tenantId, s, serviceIds, staff, date);
    const p = await this.page(tenantId);
    const chosen = p.services.filter((x) => serviceIds.includes(x.id));
    const staffId = typeof staff === "string" ? staff : "any";
    const who = p.staff.find((x) => x.id === staffId)?.name ?? WA_BOT[s.locale].screens.anyone;
    const tz = p.branches[0]?.timezone ?? p.salon.timezone;
    const when = visitWhen(new Date(time), tz, s.locale, p.salon.country);
    const known = s.address.startsWith("+")
      ? await withTenant(this.prisma, tenantId, (tx) => tx.client.count({ where: { tenantId, phoneE164: s.address, deletedAt: null } }))
      : 0;
    return {
      screen: FLOW_SCREENS.confirm,
      data: {
        summary: [chosen.map((x) => x.name).join(", "), `${when.date}, ${when.time}`, who].join("\n"),
        service_ids: chosen.map((x) => x.id),
        staff_id: staffId,
        starts_at: new Date(time).toISOString(),
        ask_name: !known || s.newPerson === true,
      },
    };
  }

  private async book(tenantId: string, s: FlowSession, token: string, d: Record<string, unknown>) {
    const serviceIds = asIds(d.service_ids);
    const staffId = typeof d.staff === "string" ? d.staff : "any";
    const startsAt = typeof d.starts_at === "string" ? d.starts_at : "";
    const t = WA_BOT[s.locale];
    if (!s.address.startsWith("+")) throw new WaFlowError(427, "No phone number to book with");
    const p = await this.page(tenantId);
    const tz = p.branches[0]?.timezone ?? p.salon.timezone;
    // A family's shared phone (acceptance #24): the person chosen, still on this number; someone new joins the household.
    const named = (typeof d.name === "string" && d.name.trim()) || "";
    let clientId: string | undefined;
    // Rows made from here on are this booking's: the greeting's language goes to a client it creates (review item 12).
    const started = new Date();
    let created = false;
    if (s.clientId || (s.newPerson && named)) {
      clientId = await withTenant(this.prisma, tenantId, async (tx) => {
        const people = await peopleOnNumber(tx, tenantId, s.address);
        if (s.clientId) return people.find((x) => x.id === s.clientId)?.id;
        if (!people.length) return undefined;
        const [firstName, ...rest] = named.split(/\s+/);
        let id: string;
        try {
          id = await addToHousehold(tx, tenantId, people[0]!.id, { firstName: firstName!, lastName: rest.join(" ") || null, source: "family member" });
        } catch (err) {
          if (err instanceof HouseholdFullError) throw new WaFlowError(427, err.message);
          throw err;
        }
        await this.audit.write(tx, { tenantId, userId: null, action: "client.household.add", entity: "client", entityId: id, diff: { holder: people[0]!.id, name: named, via: "whatsapp_flow" } });
        created = true;
        return id;
      });
    }
    let r;
    try {
      r = await this.pub.bookFromWhatsApp(tenantId, {
        clientId,
        phone: s.address,
        name: (typeof d.name === "string" && d.name.trim()) || s.name || "WhatsApp",
        serviceIds,
        staffId,
        startsAt,
        optInWhatsapp: d.opt_in === true || d.opt_in === "true",
        optInWording: renderTemplate(t.screens.optIn, { salon: p.salon.name }),
      });
    } catch (err) {
      // The person added for this booking goes again (review item 10): a retry from the times screen adds them once more.
      if (created && clientId) {
        const id = clientId;
        await withTenant(this.prisma, tenantId, (tx) => removeAddedMember(tx, tenantId, id));
      }
      // Taken meanwhile (or no longer allowed by the salon's rules): back to the times, saying so.
      if (err instanceof ConflictException || err instanceof BadRequestException || err instanceof NotFoundException) {
        const day = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.parse(startsAt) || Date.now()));
        return this.whenScreen(tenantId, s, serviceIds, staffId, day, t.screens.taken);
      }
      if (err instanceof ForbiddenException) throw new WaFlowError(427, "Bookings closed");
      throw err;
    }
    await this.redis.del(TOKEN + token);
    await saveLangHint(this.prisma, this.redis, tenantId, s.address, r.ref, started);
    const when = visitWhen(new Date(r.startsAt), tz, s.locale, p.salon.country);
    const chosen = p.services.filter((x) => serviceIds.includes(x.id)).map((x) => x.name).join(", ");
    const lines = [renderTemplate(t.booked, { salon: p.salon.name, ...when, services: chosen, link: r.manageUrl })];
    if (r.deposit?.payUrl) lines.push(renderTemplate(t.deposit, { amount: emailMoney(r.deposit.amount, r.deposit.currency, s.locale), link: r.deposit.payUrl }));
    await this.notify.notify(tenantId, { event: WA_BOT_REPLY, channel: "whatsapp", recipient: s.address, dedupeKey: `wa-flow-booked:${r.ref}`, body: lines.join("\n\n") });
    return { screen: "SUCCESS", data: { extension_message_response: { params: { flow_token: token, ref: r.ref } } } };
  }

  /* ---------------- the local stand-in plays the WhatsApp app (CHANNELS_MODE=fake) ---------------- */

  /** What the app would do with a Flow message: seal a request with the uploaded public key, sign it, and open the answer. */
  async devCall(tenantId: string, request: WaFlowRequest, publicPem: string) {
    const c = waFlowClient(publicPem);
    const sealed = c.seal(request);
    const raw = Buffer.from(JSON.stringify(sealed.body));
    // Signed as Meta would: with the app the salon's number is connected through (its own app, Phase 18C).
    const app = (await this.wa.appOf(tenantId)) ?? this.wa.app!;
    const sig = `sha256=${createHmac("sha256", app.appSecret).update(raw).digest("hex")}`;
    try {
      return { status: 200, body: c.open(await this.endpoint(tenantId, raw, sig, sealed.body), sealed.aesKey, sealed.iv) };
    } catch (err) {
      if (err instanceof WaFlowError) return { status: err.status, body: null };
      throw err;
    }
  }
}

/**
 * A client this booking just made from WhatsApp keeps the language their greeting was in (review item 12): saved as
 * their own, so later messages (reminders, the e-bill) are in it too. Clients made earlier, or with a language, keep theirs.
 */
export async function saveLangHint(prisma: PrismaClient, redis: Redis, tenantId: string, address: string, ref: string, since: Date): Promise<void> {
  const hint = await redis.get(waLangHintKey(tenantId, address));
  if (!hint || !(MESSAGE_LOCALES as readonly string[]).includes(hint)) return;
  await withTenant(prisma, tenantId, async (tx) => {
    const a = await tx.appointment.findFirst({ where: { tenantId, refCode: ref }, select: { clientId: true } });
    if (a?.clientId) await tx.client.updateMany({ where: { tenantId, id: a.clientId, locale: null, createdAt: { gte: since } }, data: { locale: hint } });
  });
}
