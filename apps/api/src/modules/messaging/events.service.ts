// Notification events for bookings (PLAN.md §2I "Events", §9 reminders.scan; review log #43). A booking made, moved or
// cancelled, and the reminders a day and an hour before, go to the client through the notification log, in the
// salon's text for that event, channel and language (Automations → Templates) or the default. Each goes out once per
// channel (the log's dedupe key): a move to a new time is a new message, a second save of the same time isn't.
//
// Which channels: email when the client has an address, plus one chat channel: the client's Telegram or Viber when
// they are linked and the salon's bot is connected, else WhatsApp when they opted in to it and the salon's template is
// approved (review log #56), else a text when they have a mobile number. Online bookings already
// get the booking page's own confirmation email (with the manage link and any deposit), so their confirmation skips
// email. These are service messages, not marketing, so they don't wait for marketing consent (CASL, PLAN.md §2I).
// New online bookings also tell the salon's owners by email (new_booking).
import { createHash } from "node:crypto";
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import {
  CALL_LINK_WHAT,
  type CallLinkKind,
  type MessageEvent,
  messageLocale,
  type MessageLocale,
  renderTemplate,
  type TemplateChannel,
  waPayloadsFor,
  waParams,
  waWaitlistRef,
} from "@salon/domain";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { expressConsentOnly, isPromotionalCall, VOICE_MESSAGE_KINDS, VOICE_MESSAGES_QUEUE, type VoiceMessageJob } from "@salon/shared";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { WaTemplatesService } from "../whatsapp/wa-templates.service";
import { reachOf } from "./reach";
import { CONSENT_FIELDS, consentOf } from "./marketing-consent.service";
import { NotifyService } from "./notify.service";
import { TemplatesService } from "./templates.service";
import { MessagingRulesService } from "./rules.service";

/** Pronto's reminder windows (`app/api/cron/notify`): 23–25 h before, and 45–75 min before. */
export const REMINDER_WINDOWS = {
  reminder_24h: { from: 23 * 3_600_000, to: 25 * 3_600_000 },
  reminder_1h: { from: 45 * 60_000, to: 75 * 60_000 },
} as const;
const SCAN_EVERY_MS = 5 * 60_000;
const QUEUE = "reminders";

export type BookingEvent = "booking_confirmed" | "booking_rescheduled" | "booking_cancelled" | "reminder_24h" | "reminder_1h" | "running_late";

/** A date and a time as a client reads them, in the branch's time zone and the message's language. */
export function visitWhen(at: Date, timezone: string, locale: MessageLocale, country: string) {
  const tag = `${locale}-${country}`;
  return {
    date: new Intl.DateTimeFormat(tag, { timeZone: timezone, weekday: "long", day: "numeric", month: "long" }).format(at),
    time: new Intl.DateTimeFormat(tag, { timeZone: timezone, hour: "numeric", minute: "2-digit" }).format(at),
  };
}

/** Where a client is reached: email when they have an address, plus one chat channel: their Telegram or Viber when
 * linked and the salon's bot is connected, else a text when they have a mobile number. */
export async function clientChannels(
  tx: Tx,
  channels: ChannelsService,
  tenantId: string,
  c: { email: string | null; phoneE164: string | null; telegramChatId: string | null; viberUserId: string | null },
  opts: { email?: boolean } = {},
): Promise<{ channel: TemplateChannel; recipient: string }[]> {
  const to: { channel: TemplateChannel; recipient: string }[] = [];
  if (c.email && opts.email !== false) to.push({ channel: "email", recipient: c.email });
  if (c.telegramChatId && (await channels.account(tx, tenantId, "telegram"))) to.push({ channel: "telegram", recipient: c.telegramChatId });
  else if (c.viberUserId && (await channels.account(tx, tenantId, "viber"))) to.push({ channel: "viber", recipient: c.viberUserId });
  else if (c.phoneE164) to.push({ channel: "sms", recipient: c.phoneE164 });
  return to;
}

/** Missed-call messages one salon sends an hour at most (review item 11). */
export const MISSED_CALL_MESSAGES_PER_HOUR = 50;

@Injectable()
export class EventsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Events");
  private q?: OpenQueue<Record<string, never>>;
  private voice?: OpenQueue<VoiceMessageJob>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly templates: TemplatesService,
    private readonly channels: ChannelsService,
    private readonly waTemplates: WaTemplatesService,
    private readonly rules: MessagingRulesService,
  ) {}

  async onModuleInit() {
    this.q = openQueue<Record<string, never>>(this.env, QUEUE, () => this.scan().then(() => undefined), this.log);
    // Phase 13: messages about calls, handed over by the voice service and the worker.
    this.voice = openQueue<VoiceMessageJob>(this.env, VOICE_MESSAGES_QUEUE, (job) => this.callMessage(job).then(() => undefined), this.log);
    try {
      // One schedule however many API processes run: BullMQ keeps it by id.
      await this.q.queue.upsertJobScheduler("reminders-scan", { every: SCAN_EVERY_MS }, { name: "scan", data: {} });
    } catch (err) {
      this.log.warn(`reminders scan not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    await Promise.allSettled([this.q?.close(), this.voice?.close()]);
  }

  /**
   * A message about a call (Phase 13, PLAN.md §9 voice.missed_call / voice.dial / voice.post_call): "sorry we missed
   * your call", "we left you a voicemail", or a follow-up after an AI call, to the caller's or client's own number. As
   * callLink: by WhatsApp when the client said yes to it and the salon's template for the event is approved, else a
   * text. Once per dedupe key (the job's: one per missed call, outbound call or call). Not for a salon that doesn't
   * send messages. Returns what was logged.
   */
  async callMessage(job: VoiceMessageJob): Promise<{ sent: boolean; channel: "whatsapp" | "sms" | null; reason?: string }> {
    if (!(VOICE_MESSAGE_KINDS as readonly string[]).includes(job.kind) || !/^\+[1-9]\d{6,14}$/.test(job.phone ?? "") || !job.dedupeKey) return { sent: false, channel: null, reason: "Not a message about a call" };
    const event: MessageEvent = job.kind;
    const out = await withTenant(this.prisma, job.tenantId, async (tx) => {
      const t = await tx.tenant.findFirst({ where: { id: job.tenantId }, select: { name: true, locale: true, enabledModules: true, status: true } });
      if (!t || !t.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(t.status)) return { id: null, channel: null, reason: "This salon doesn't send messages right now" };
      if (job.kind === "missed_call") {
        const limit = await this.missedCallLimit(tx, job);
        if (limit) return { id: null, channel: null, reason: limit };
      }
      const select = { id: true, firstName: true, lastName: true, locale: true, ...CONSENT_FIELDS } as const;
      const c =
        (job.clientId ? await tx.client.findFirst({ where: { tenantId: job.tenantId, id: job.clientId, deletedAt: null }, select }) : null) ??
        (await tx.client.findFirst({ where: { tenantId: job.tenantId, phoneE164: job.phone, deletedAt: null }, select }));
      const locale = messageLocale(c?.locale, t.locale);
      const vars = { first_name: c?.firstName ?? "", client_name: c ? [c.firstName, c.lastName].filter(Boolean).join(" ") : "", salon: t.name };
      // Phase 13 review item 5: the voicemail message after a promotional call is marketing itself: by WhatsApp or text
      // only with the client's marketing consent for that channel (express only in Canada), else nothing.
      const promo = job.kind === "call_voicemail" && job.callId ? await this.promotionalCall(tx, job.tenantId, job.callId) : null;
      const now = Date.now();
      const may = (channel: "whatsapp" | "sms") => !promo || (c !== null && consentOf(c, channel, now, { expressOnly: expressConsentOnly(promo.country) }).ok);
      if (promo && !may("whatsapp") && !may("sms")) return { id: null, channel: null, reason: "No marketing consent for a message after a promotional call" };
      const wa = c?.optInWhatsapp && may("whatsapp") ? await this.waTemplates.approved(tx, job.tenantId, event, locale) : null;
      if (wa) {
        const id = await this.notify.add(tx, job.tenantId, {
          event,
          channel: "whatsapp",
          recipient: job.phone,
          dedupeKey: `${job.dedupeKey}:whatsapp`,
          body: renderTemplate(wa.text, vars),
          clientId: c?.id ?? null,
          payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [] },
        });
        return { id, channel: "whatsapp" as const };
      }
      if (!may("sms")) return { id: null, channel: null, reason: "No marketing consent for a text after a promotional call" };
      const text = await this.templates.compose(tx, job.tenantId, event, "sms", locale, vars);
      const id = await this.notify.add(tx, job.tenantId, { event, channel: "sms", recipient: job.phone, dedupeKey: `${job.dedupeKey}:sms`, body: text.body, clientId: c?.id ?? null });
      return { id, channel: "sms" as const };
    });
    if (!out.channel) return { sent: false, channel: null, reason: out.reason };
    if (out.id) await this.notify.kick(job.tenantId, out.id);
    return { sent: true, channel: out.channel };
  }

  /** The salon's country when this call was a promotional one the AI placed (isPromotionalCall), else null. */
  private async promotionalCall(tx: Tx, tenantId: string, callId: string): Promise<{ country: string } | null> {
    const o = await tx.outboundCall.findFirst({ where: { tenantId, callId }, select: { reason: true, source: true } });
    if (!o || !isPromotionalCall(o)) return null;
    return { country: (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } })).country };
  }

  /**
   * Review items 6 and 11: "sorry we missed your call" goes at most once per number per 30 minutes, and at most
   * MISSED_CALL_MESSAGES_PER_HOUR an hour per salon (a burst of missed calls can't run up the salon's messaging). This
   * job's own earlier log rows (a retry) don't count. Under a per-salon lock, so two at once can't both slip through.
   */
  private async missedCallLimit(tx: Tx, job: VoiceMessageJob): Promise<string | null> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`missed_call_msg:${job.tenantId}`}, 0))`;
    const now = Date.now();
    const others = { tenantId: job.tenantId, event: "missed_call", NOT: { dedupeKey: { startsWith: `${job.dedupeKey}:` } } };
    if (await tx.notificationLog.count({ where: { ...others, recipient: job.phone, createdAt: { gte: new Date(now - 30 * 60_000) } } })) return "A missed-call message went to this number in the last 30 minutes";
    if ((await tx.notificationLog.count({ where: { ...others, createdAt: { gte: new Date(now - 3_600_000) } } })) >= MISSED_CALL_MESSAGES_PER_HOUR) return "The salon sent 50 missed-call messages in the last hour";
    return null;
  }

  /** Reminders due now: every confirmed appointment starting inside a window, across salons. */
  async scan(now = Date.now()): Promise<{ queued: number }> {
    let queued = 0;
    for (const [event, w] of Object.entries(REMINDER_WINDOWS) as [BookingEvent, { from: number; to: number }][]) {
      const rows = await this.prisma.$queryRaw<{ tenant_id: string; id: string }[]>`
        SELECT tenant_id, id FROM app_reminders_due(${new Date(now + w.from)}, ${new Date(now + w.to)}, 5000)`;
      for (const r of rows) queued += await this.booking(r.tenant_id, r.id, event, { now });
    }
    return { queued };
  }

  /**
   * Tells the client about their booking. Called after the change has committed; never throws (a message must never
   * undo a booking). Returns how many messages were queued.
   */
  async booking(tenantId: string, appointmentId: string, event: BookingEvent, opts: { online?: boolean; now?: number; minutes?: number } = {}): Promise<number> {
    try {
      const ids = await withTenant(this.prisma, tenantId, (tx) => this.compose(tx, tenantId, appointmentId, event, opts));
      for (const id of ids) await this.notify.kick(tenantId, id);
      return ids.length;
    } catch (err) {
      this.log.warn(`${event} for ${appointmentId} not queued: ${String(err)}`);
      return 0;
    }
  }

  private async compose(tx: Tx, tenantId: string, appointmentId: string, event: BookingEvent, opts: { online?: boolean; now?: number; minutes?: number }): Promise<string[]> {
    const now = opts.now ?? Date.now();
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true, enabledModules: true, status: true } });
    if (!tenant.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(tenant.status)) return [];
    const a = await tx.appointment.findFirst({
      where: { tenantId, id: appointmentId },
      include: {
        appointmentItems: { where: { deletedAt: null }, orderBy: { startsAt: "asc" }, include: { service: { select: { name: true } }, staff: { select: { name: true } } } },
        client: {
          select: { id: true, firstName: true, lastName: true, email: true, phoneE164: true, locale: true, telegramChatId: true, viberUserId: true, optInWhatsapp: true, householdId: true, deletedAt: true },
        },
        branch: { select: { timezone: true, address: true, city: true } },
      },
    });
    if (!a || a.deletedAt || !a.client || a.client.deletedAt) return [];
    // Only what still holds: a cancellation for a cancelled booking; "running late" (the stylist's "late 10" to the team
    // bot, review log #69) for a visit not yet begun; the rest for one still ahead and not cancelled.
    if (event === "running_late") {
      if (!["pending", "confirmed", "checked_in"].includes(a.status) || !opts.minutes) return [];
    } else if (event === "booking_cancelled" ? a.status !== "cancelled" : a.status !== "confirmed" || a.startsAt.getTime() <= now) return [];

    // A household member without a number of their own: by the holder's number and opt-ins, still in their own name.
    const c = await reachOf(tx, tenantId, a.client);
    const locale = messageLocale(c.locale, tenant.locale);
    const { date, time } = visitWhen(a.startsAt, a.branch.timezone, locale, tenant.country);
    const vars = {
      first_name: c.firstName,
      client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
      salon: tenant.name,
      service: [...new Set(a.appointmentItems.map((i) => i.service.name))].join(", "),
      staff: [...new Set(a.appointmentItems.map((i) => i.staff.name))].join(", "),
      date,
      time,
      address: [a.branch.address, a.branch.city].filter(Boolean).join(", "),
      ...(event === "running_late" ? { minutes: String(opts.minutes) } : {}),
    };

    const to: { channel: TemplateChannel | "whatsapp"; recipient: string }[] = await clientChannels(tx, this.channels, tenantId, c, { email: !(event === "booking_confirmed" && opts.online) });
    // WhatsApp instead of a text (review log #56): the client said yes to WhatsApp (Meta requires their opt-in), and the
    // salon's template for this event and language is approved. A client on Telegram or Viber stays there.
    const wa = c.optInWhatsapp && c.phoneE164 && to.some((t) => t.channel === "sms") ? await this.waTemplates.approved(tx, tenantId, event, locale, c.phoneE164) : null;
    if (wa) for (const t of to) if (t.channel === "sms") t.channel = "whatsapp";
    // Phase 18F: the owner's channels for today (Settings → Messaging rules), in the branch's zone.
    to.splice(0, to.length, ...(await this.rules.byDay(tx, tenantId, to, { phone: c.phoneE164, whatsapp: Boolean(wa), tz: a.branch.timezone, now })));

    // A move is a new message for each new time; the rest once per booking.
    const key =
      event === "booking_rescheduled" ? `${event}:${a.id}:${a.startsAt.getTime()}` : event === "running_late" ? `${event}:${a.id}:${opts.minutes}` : `${event}:${a.id}`;
    const ids: string[] = [];
    for (const t of to) {
      if (t.channel === "whatsapp" && wa) {
        const id = await this.notify.add(tx, tenantId, {
          event,
          channel: "whatsapp",
          recipient: t.recipient,
          dedupeKey: `${key}:whatsapp`,
          body: renderTemplate(wa.text, vars),
          clientId: c.id,
          appointmentId: a.id,
          payload: {
            template: wa.name,
            language: wa.language,
            params: waParams(wa.params, vars),
            buttons: waPayloadsFor(event, a.id, wa.buttons),
          },
        });
        if (id) ids.push(id);
        continue;
      }
      if (t.channel === "whatsapp") continue;
      const text = await this.templates.compose(tx, tenantId, event, t.channel, locale, vars);
      const id = await this.notify.add(tx, tenantId, {
        event,
        channel: t.channel,
        recipient: t.recipient,
        dedupeKey: `${key}:${t.channel}`,
        subject: t.channel === "email" ? text.subject : null,
        body: text.body,
        clientId: c.id,
        appointmentId: a.id,
      });
      if (id) ids.push(id);
    }
    return ids;
  }

  /**
   * A link the caller asked the phone receptionist for (review log #75, event call_link): to the caller's own number,
   * by WhatsApp when they said yes to it and the salon's call_link template is approved, else a text. Once per call
   * and link. A transactional answer to the caller's own request, so no marketing consent is needed.
   */
  async callLink(tenantId: string, d: { phone: string; kind: CallLinkKind; link: string; callId: string }): Promise<{ sent: boolean; channel: "whatsapp" | "sms" | null; reason?: string }> {
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, enabledModules: true, status: true } });
      if (!t.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(t.status)) return { id: null, channel: null, reason: "This salon doesn't send messages right now" };
      const c = await tx.client.findFirst({ where: { tenantId, phoneE164: d.phone, deletedAt: null }, select: { id: true, firstName: true, lastName: true, locale: true, optInWhatsapp: true } });
      const locale = messageLocale(c?.locale, t.locale);
      const vars = { first_name: c?.firstName ?? "", client_name: c ? [c.firstName, c.lastName].filter(Boolean).join(" ") : "", salon: t.name, what: CALL_LINK_WHAT[locale][d.kind], link: d.link };
      // Once per call and link: the same link asked for twice goes once, but the change link of a second booking (or
      // its deposit link) is a different link and goes too.
      const key = `call_link:${d.callId}:${d.kind}:${createHash("sha256").update(d.link).digest("hex").slice(0, 16)}`;
      const wa = c?.optInWhatsapp ? await this.waTemplates.approved(tx, tenantId, "call_link", locale) : null;
      if (wa) {
        const id = await this.notify.add(tx, tenantId, {
          event: "call_link",
          channel: "whatsapp",
          recipient: d.phone,
          dedupeKey: `${key}:whatsapp`,
          body: renderTemplate(wa.text, vars),
          clientId: c?.id ?? null,
          payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [] },
        });
        return { id, channel: "whatsapp" as const };
      }
      const text = await this.templates.compose(tx, tenantId, "call_link", "sms", locale, vars);
      const id = await this.notify.add(tx, tenantId, { event: "call_link", channel: "sms", recipient: d.phone, dedupeKey: `${key}:sms`, body: text.body, clientId: c?.id ?? null });
      return { id, channel: "sms" as const };
    });
    if (!out.channel) return { sent: false, channel: null, reason: out.reason };
    // Already sent on this call (the model asked twice): it went, once.
    if (out.id) await this.notify.kick(tenantId, out.id);
    return { sent: true, channel: out.channel };
  }

  /**
   * A time held for a client on the waitlist (review log #68): by the same channels as a booking message, so WhatsApp
   * with "Book it" / "No thanks" for a client who opted in when the salon's template is approved, else email and a
   * text (Telegram, Viber); the desk sees the offer on the Waitlist page either way. Once per offered time. Never throws.
   */
  async waitlistOffer(tenantId: string, waitlistId: string): Promise<number> {
    try {
      const ids = await withTenant(this.prisma, tenantId, async (tx) => {
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true, timezone: true, enabledModules: true, status: true } });
        if (!tenant.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(tenant.status)) return [];
        const w = await tx.waitlist.findFirst({
          where: { tenantId, id: waitlistId, deletedAt: null, status: "offered" },
          include: {
            service: { select: { name: true } },
            offerStaff: { select: { name: true } },
            client: {
              select: { id: true, firstName: true, lastName: true, email: true, phoneE164: true, locale: true, telegramChatId: true, viberUserId: true, optInWhatsapp: true, householdId: true, deletedAt: true },
            },
          },
        });
        if (!w?.offerStartsAt || !w.offerExpiresAt || !w.client || w.client.deletedAt) return [];
        const branch = await tx.branch.findFirst({
          where: { tenantId, deletedAt: null, ...(w.branchId ? { id: w.branchId } : {}) },
          orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
          select: { timezone: true, address: true, city: true },
        });
        const tz = branch?.timezone ?? tenant.timezone;
        const c = await reachOf(tx, tenantId, w.client);
        const locale = messageLocale(c.locale, tenant.locale);
        const vars = {
          first_name: c.firstName,
          client_name: [c.firstName, c.lastName].filter(Boolean).join(" "),
          salon: tenant.name,
          service: w.service.name,
          staff: w.offerStaff?.name ?? "",
          ...visitWhen(w.offerStartsAt, tz, locale, tenant.country),
          until: visitWhen(w.offerExpiresAt, tz, locale, tenant.country).time,
          address: [branch?.address, branch?.city].filter(Boolean).join(", "),
        };
        const event = "waitlist_offer" as const;
        const to: { channel: TemplateChannel | "whatsapp"; recipient: string }[] = await clientChannels(tx, this.channels, tenantId, c);
        const wa = c.optInWhatsapp && c.phoneE164 && to.some((t) => t.channel === "sms") ? await this.waTemplates.approved(tx, tenantId, event, locale, c.phoneE164) : null;
        if (wa) for (const t of to) if (t.channel === "sms") t.channel = "whatsapp";
        // Phase 18F: the owner's channels for today (Settings → Messaging rules).
        to.splice(0, to.length, ...(await this.rules.byDay(tx, tenantId, to, { phone: c.phoneE164, whatsapp: Boolean(wa), tz })));
        const key = `${event}:${w.id}:${w.offerStartsAt.getTime()}`;
        const out: string[] = [];
        for (const t of to) {
          const id =
            t.channel === "whatsapp"
              ? wa
                ? await this.notify.add(tx, tenantId, {
                    event,
                    channel: "whatsapp",
                    recipient: t.recipient,
                    dedupeKey: `${key}:whatsapp`,
                    body: renderTemplate(wa.text, vars),
                    clientId: c.id,
                    payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: waPayloadsFor(event, waWaitlistRef(w.id, w.offerStartsAt.getTime()), wa.buttons) },
                  })
                : null
              : await this.templates.compose(tx, tenantId, event, t.channel, locale, vars).then((text) =>
                  this.notify.add(tx, tenantId, {
                    event,
                    channel: t.channel as TemplateChannel,
                    recipient: t.recipient,
                    dedupeKey: `${key}:${t.channel}`,
                    subject: t.channel === "email" ? text.subject : null,
                    body: text.body,
                    clientId: c.id,
                  }),
                );
          if (id) out.push(id);
        }
        return out;
      });
      for (const id of ids) await this.notify.kick(tenantId, id);
      return ids.length;
    } catch (err) {
      this.log.warn(`waitlist_offer for ${waitlistId} not queued: ${String(err)}`);
      return 0;
    }
  }

  /** A booking from the booking page: the salon's owners hear of it by email (pending or confirmed). Never throws. */
  async newOnlineBooking(tenantId: string, appointmentId: string): Promise<number> {
    try {
      const ids = await withTenant(this.prisma, tenantId, async (tx) => {
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true, enabledModules: true, status: true } });
        if (!tenant.enabledModules.includes("notifications") || !["trial", "active", "past_due"].includes(tenant.status)) return [];
        const a = await tx.appointment.findFirst({
          where: { tenantId, id: appointmentId, deletedAt: null },
          include: {
            appointmentItems: { where: { deletedAt: null }, orderBy: { startsAt: "asc" }, include: { service: { select: { name: true } }, staff: { select: { name: true } } } },
            client: { select: { firstName: true, lastName: true } },
            branch: { select: { timezone: true } },
          },
        });
        if (!a) return [];
        const locale = messageLocale(tenant.locale);
        return this.toOwners(tx, tenantId, "new_booking", `new_booking:${a.id}`, {
          ...visitWhen(a.startsAt, a.branch.timezone, locale, tenant.country),
          client_name: a.client ? [a.client.firstName, a.client.lastName].filter(Boolean).join(" ") : "",
          salon: tenant.name,
          service: [...new Set(a.appointmentItems.map((i) => i.service.name))].join(", "),
          staff: [...new Set(a.appointmentItems.map((i) => i.staff.name))].join(", "),
        }, locale, a.id);
      });
      for (const id of ids) await this.notify.kick(tenantId, id);
      return ids.length;
    } catch (err) {
      this.log.warn(`new_booking for ${appointmentId} not queued: ${String(err)}`);
      return 0;
    }
  }

  /**
   * A message to the salon's owners, by email, in the salon's language; and on WhatsApp to the owners and managers who
   * linked their phone to the team bot and want new bookings there (review log #69), when the salon's template for it is
   * approved (Meta's rule for a message nobody has just written for).
   */
  private async toOwners(tx: Tx, tenantId: string, event: MessageEvent, key: string, vars: Record<string, string>, locale: MessageLocale, appointmentId: string | null): Promise<string[]> {
    const team = await tx.teamWhatsapp.findMany({
      where: { tenantId, linkedAt: { not: null }, newBookings: true, membership: { status: "active", role: { in: ["owner", "manager"] } } },
      select: { phoneE164: true },
    });
    const wa = team.length ? await this.waTemplates.approved(tx, tenantId, event, locale) : null;
    const viaWa: string[] = [];
    if (wa)
      for (const m of team) {
        const id = await this.notify.add(tx, tenantId, {
          event,
          channel: "whatsapp",
          recipient: m.phoneE164!,
          dedupeKey: `${key}:wa:${m.phoneE164}`,
          body: renderTemplate(wa.text, vars),
          appointmentId,
          payload: { template: wa.name, language: wa.language, params: waParams(wa.params, vars), buttons: [] },
        });
        if (id) viaWa.push(id);
      }
    const owners = await tx.membership.findMany({ where: { tenantId, status: "active", role: "owner" }, select: { user: { select: { email: true } } } });
    const text = await this.templates.compose(tx, tenantId, event, "email", locale, vars);
    const ids: string[] = [];
    for (const o of owners) {
      if (!o.user.email) continue;
      const id = await this.notify.add(tx, tenantId, {
        event,
        channel: "email",
        recipient: o.user.email,
        dedupeKey: `${key}:${o.user.email}`,
        subject: text.subject,
        body: text.body,
        link: `${this.env.WEB_URL}/calendar`,
        appointmentId,
      });
      if (id) ids.push(id);
    }
    return [...ids, ...viaWa];
  }
}
