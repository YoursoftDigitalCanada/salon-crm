// What Meta's webhook brings for a salon (Phase 11, PLAN.md review log #56), after WhatsAppService has checked the
// signature and found the salon by its number:
// - delivery statuses: the message in the notification log moves to delivered, read or failed (never backwards: Meta
//   may send "delivered" after "read");
// - a tap on a reminder's button (Confirm / Reschedule / Cancel): only from the booking's own client (their number).
//   Confirm is noted in the audit log; Cancel and Reschedule follow the booking page's rules (PublicService.byMessage).
//   The answer goes back as free text: the client has just written, so the 24 hours are open. A tap Meta sends twice is
//   acted on and answered once (the answer's dedupe key is Meta's message id).
// - a tap on a waitlist offer's "Book it" / "No thanks" (review log #68): only from the entry's own client, for the time
//   that message offered; booked or passed on as the desk would (WaitlistService.fromWhatsApp), and answered;
// - "Hi" and the menu it opens, and the booking Flow's own completion message: the assistant (WaFlowService, review
//   log #60); "Talk to us" goes to the Inbox as well, for the team.
// - while a chat is with the team (the bot paused, review log #62), even "Hi" goes to them rather than the menu;
// - words, when the salon has AI replies on: the AI answers with the salon's tools (WaAiService, review log #62);
// - anything else the client sends (words, a photo, a voice note, a file, a place, another button) goes to the Inbox
//   (review log #59), where the team answers within Meta's 24 hours; a reaction (an emoji on a message) doesn't.
import { Inject, Injectable, Logger } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import {
  messageLocale,
  parseWaButton,
  parseWaMenu,
  parseWaRating,
  parseWaWaitlist,
  renderTemplate,
  WA_RATING_REPLIES,
  WA_REPLIES,
  WA_WAITLIST_REPLIES,
  type WaReplies,
} from "@salon/domain";
import { waBillable, waCostCategory, type WaIncoming, type WaPreferenceEvent, type WaStatus } from "@salon/whatsapp";
import { isTwilioMediaUrl, type TwilioWaEvent, twilioStatus } from "@salon/channels";
import { AuditService } from "../../common/audit.service";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { visitWhen } from "../messaging/events.service";
import { NotifyService } from "../messaging/notify.service";
import { InboxService } from "../messaging/inbox.service";
import { PublicService } from "../public/public.service";
import { ReviewsService } from "../reviews/reviews.service";
import { WaAiService } from "../ai/wa-ai.service";
import { WaCatalogService } from "./wa-catalog.service";
import { WaitlistService } from "../appointments/waitlist.service";
import { TeamBotService } from "./team-bot.service";
import { WaFlowService } from "./wa-flow.service";
import { numberOf } from "../messaging/reach";

const ORDER = { queued: 0, sent: 1, delivered: 2, read: 3 } as const;
/** Meta's message types, as the Inbox keeps them (the rest are kept as text, with Meta's name in the attachment). */
export const INBOX_TYPE: Record<string, "image" | "audio" | "document" | "location" | "interactive"> = {
  image: "image",
  sticker: "image",
  video: "document",
  audio: "audio",
  document: "document",
  location: "location",
  interactive: "interactive",
  button: "interactive",
};
/** The event a button's answer is logged under. */
export const WA_BUTTON_REPLY = "whatsapp_reply";

/**
 * A client's message through Twilio as the shape Meta's webhook gives (Phase 18E). A file keeps Twilio's media URL as
 * its id (downloaded with the salon's keys only, WhatsAppService.downloadMedia); a URL that isn't one of this account's
 * media files is dropped, the file's kind kept.
 */
export function twilioIncoming(e: Extract<TwilioWaEvent, { kind: "message" }>, accountSid: string): WaIncoming {
  const ct = (e.media?.contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const type = e.media ? (ct.startsWith("image/") ? "image" : ct.startsWith("audio/") ? "audio" : ct.startsWith("video/") ? "video" : "document") : e.location ? "location" : e.buttonPayload ? "button" : "text";
  const media = e.media && isTwilioMediaUrl(e.media.url, accountSid) ? { id: e.media.url, mimeType: ct || null, filename: null, voice: ct === "audio/ogg" } : null;
  return {
    kind: "message",
    phoneNumberId: "",
    from: e.from,
    userId: null,
    name: e.name,
    id: e.sid,
    at: new Date(),
    type,
    text: e.location ? null : e.text,
    buttonId: e.buttonPayload,
    contextId: e.repliedTo,
    media,
  };
}

@Injectable()
export class WaInboundService {
  private readonly log = new Logger("WaInbound");

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly pub: PublicService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly inbox: InboxService,
    private readonly bot: WaFlowService,
    private readonly ai: WaAiService,
    private readonly reviews: ReviewsService,
    private readonly waitlist: WaitlistService,
    private readonly team: TeamBotService,
    private readonly catalog: WaCatalogService,
  ) {}

  /** Each item for its salon. Never throws: Meta must get its 200, or it sends everything again. */
  async handle(routed: Array<{ tenantId: string; item: WaIncoming | WaStatus }>) {
    for (const { tenantId, item } of routed) {
      try {
        if (item.kind === "status") await this.status(tenantId, item);
        else if (parseWaButton(item.buttonId)) await this.button(tenantId, item);
        else if (parseWaRating(item.buttonId)) await this.rating(tenantId, item);
        else if (parseWaWaitlist(item.buttonId)) await this.waitlistTap(tenantId, item);
        // An order from the salon's catalog (review log #72): a sale, an answer, and the chat in the Inbox.
        else if (item.type === "order" && item.order) await this.catalog.order(tenantId, item);
        else if (item.type !== "reaction") await this.message(tenantId, item);
      } catch (err) {
        this.log.warn(`WhatsApp ${item.kind} ${item.id} not handled: ${String(err)}`);
      }
    }
  }

  /** Meta's user_preferences: a client stopping or resuming the salon's marketing messages in WhatsApp (Phase 17). */
  async preferences(list: Array<{ tenantId: string; item: WaPreferenceEvent }>) {
    for (const { tenantId, item } of list) {
      try {
        await this.inbox.marketingPreference(tenantId, item.address, item.value);
      } catch (err) {
        this.log.warn(`WhatsApp marketing preference not handled: ${String(err)}`);
      }
    }
  }

  /**
   * What Twilio posted for the salon's WhatsApp sender (Phase 18E), its signature already checked: a status of a
   * message we sent moves the log as Meta's do; a client's message goes the way a Meta one does (buttons, the team bot,
   * the Inbox, AI replies, STOP), except the "Hi" menu and booking Flow, which are Meta's interactive messages. Never
   * throws: Twilio must get its 200.
   */
  async twilio(tenantId: string, e: TwilioWaEvent, accountSid: string) {
    try {
      if (e.kind === "status") {
        const s = twilioStatus(e.status);
        if (s === "queued") return;
        const error = s === "failed" ? { code: Number(e.errorCode) || 0, title: e.status === "undelivered" ? "Undelivered" : "Failed" } : null;
        await this.status(tenantId, { kind: "status", phoneNumberId: "", id: e.sid, status: s, at: new Date(), error, pricing: null });
        return;
      }
      const m = twilioIncoming(e, accountSid);
      if (parseWaButton(m.buttonId)) await this.button(tenantId, m);
      else if (parseWaRating(m.buttonId)) await this.rating(tenantId, m);
      else if (parseWaWaitlist(m.buttonId)) await this.waitlistTap(tenantId, m);
      else await this.message(tenantId, m, false);
    } catch (err) {
      this.log.warn(`WhatsApp (Twilio) ${e.kind} ${e.sid} not handled: ${String(err)}`);
    }
  }

  /** What the client wrote: the menu's, the AI's (words) or the team's (everything lands in the Inbox but the menu's). */
  private async message(tenantId: string, m: WaIncoming, menu = true) {
    // A team member's link code or command ("today", "late 10") is the team bot's, not a client's message (review log #69).
    if (await this.team.onMessage(tenantId, m)) return;
    // While the chat is with the team, even "Hi" goes to them rather than the menu (review log #62).
    const withTeam = m.type === "text" && (await this.ai.pausedFor(tenantId, m.from ?? m.userId ?? ""));
    if (menu && !withTeam && (await this.bot.onMessage(tenantId, m))) return;
    const conversationId = await this.toInbox(tenantId, m);
    if (!conversationId || withTeam) return;
    // "Talk to us" from the menu: the client wants a person, so the AI stays out of the chat.
    if (parseWaMenu(m.buttonId) === "human") await this.ai.pause(tenantId, conversationId, { reason: "Talk to us", by: null, assign: true });
    // Words for the AI, when the salon has it on: answered off Meta's webhook, which must get its 200 now.
    else void this.ai.onInbound(tenantId, conversationId, m);
  }

  /** A message for the team, in the Inbox. Meta's types beyond ours keep their own name in the attachment. */
  private async toInbox(tenantId: string, m: WaIncoming): Promise<string | null> {
    const address = m.from ?? m.userId;
    if (!address) return null;
    const type = INBOX_TYPE[m.type] ?? "text";
    const kind = m.type === "audio" && m.media?.voice ? "voice" : m.type;
    const attachments = type === "text" && m.type === "text" ? [] : [{ kind, ...(m.media ? { mediaId: m.media.id, mimeType: m.media.mimeType, filename: m.media.filename } : {}) }];
    return this.inbox.receive(tenantId, "whatsapp", { externalId: address, name: m.name, text: m.text, providerId: m.id, type, attachments }, m.at);
  }

  private async status(tenantId: string, s: WaStatus) {
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      const failed = `${s.error?.title ?? "Failed"} (WhatsApp ${s.error?.code ?? "?"})`.slice(0, 500);
      /** Forward only: Meta may send "delivered" after "read"; failed always counts. */
      const moves = (now: string) => s.status === "failed" || (ORDER[now as keyof typeof ORDER] !== undefined && ORDER[s.status] > ORDER[now as keyof typeof ORDER]);
      const data = s.status === "failed" ? { status: "failed" as const, error: failed } : { status: s.status };
      const m = await tx.notificationLog.findFirst({ where: { tenantId, channel: "whatsapp", providerId: s.id }, select: { id: true, status: true, event: true, dedupeKey: true, recipient: true, sentAt: true } });
      // Delivered or read means Meta had it: a row whose own "sent" save hasn't landed yet (no sent_at) takes Meta's
      // time as sent_at in the same update (notification_log_sent_check needs one), so the status isn't lost (Phase 15
      // review). An earlier sent_at is kept.
      const sentAt = !m?.sentAt && (s.status === "delivered" || s.status === "read") ? { sentAt: s.at && Number.isFinite(s.at.getTime()) ? s.at : new Date() } : {};
      if (m && moves(m.status)) await tx.notificationLog.update({ where: { id: m.id }, data: { ...data, ...sentAt } });
      // An Inbox reply shows the same ticks.
      const r = await tx.message.findFirst({ where: { tenantId, direction: "outbound", providerMessageId: s.id, conversation: { channel: "whatsapp" } }, select: { id: true, status: true, conversationId: true } });
      if (r && moves(r.status)) await tx.message.update({ where: { id: r.id }, data });
      // Meta's pricing for it (review log #71): one row per message, whichever status carried it; a repeat changes nothing.
      if (s.pricing) {
        const category = waCostCategory(s.pricing.category);
        if (!category) this.log.warn(`WhatsApp pricing category "${s.pricing.category}" isn't one we know: not counted`);
        else
          await tx.waMessageCost.upsert({
            where: { tenantId_providerMessageId: { tenantId, providerMessageId: s.id } },
            create: {
              tenantId,
              providerMessageId: s.id,
              category,
              metaCategory: s.pricing.category,
              pricingType: s.pricing.type,
              billable: waBillable(s.pricing.type),
              notificationId: m?.id ?? null,
              messageId: r?.id ?? null,
              recipient: m?.recipient ?? null,
              at: s.at,
            },
            update: {},
          });
      }
      const failedNow = m && moves(m.status) && s.status === "failed" && m.status !== "failed" ? m : null;
      return { log: m && moves(m.status) ? m.id : null, conversationId: r && moves(r.status) ? r.conversationId : null, failedNow };
    });
    if (out.log) this.realtime.toTenant(tenantId, "notifications.log", { id: out.log, status: s.status });
    // Meta couldn't deliver it after all: whoever falls back (the e-bill by email) hears of it.
    if (out.failedNow) await this.notify.failed({ tenantId, id: out.failedNow.id, event: out.failedNow.event, channel: "whatsapp", dedupeKey: out.failedNow.dedupeKey });
    if (out.conversationId) this.realtime.toTenant(tenantId, "inbox.message", { conversationId: out.conversationId });
  }


  private async button(tenantId: string, m: WaIncoming) {
    const tap = parseWaButton(m.buttonId)!;
    const key = `wa-button:${m.id}`;
    const found = await withTenant(this.prisma, tenantId, async (tx) => {
      // Meta delivered this tap before: answered then, nothing more to do.
      if (await tx.notificationLog.findFirst({ where: { tenantId, dedupeKey: key }, select: { id: true } })) return null;
      const a = await tx.appointment.findFirst({
        where: { tenantId, id: tap.appointmentId, deletedAt: null },
        select: {
          id: true,
          status: true,
          startsAt: true,
          client: { select: { id: true, firstName: true, phoneE164: true, householdId: true, locale: true } },
          branch: { select: { timezone: true, phone: true } },
        },
      });
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true } });
      // The client's own number, else (a household member without one) the holder's, where the reminder went (reach.ts).
      const number = a?.client ? await numberOf(tx, tenantId, a.client) : null;
      return { a, t, number };
    });
    if (!found) return;
    const { a, t, number } = found;
    // Only the booking's own client: the tap must come from the number the reminder went to.
    if (!a?.client || !number || !m.from || number !== m.from) {
      this.log.warn(`WhatsApp button for ${tap.appointmentId} from a number that isn't its client's: ignored`);
      return;
    }
    const c = a.client;
    const locale = messageLocale(c.locale, t.locale);
    let reply: keyof WaReplies;
    let link: string | null = null;
    if (tap.action === "confirm") {
      if (a.status === "cancelled") reply = "alreadyCancelled";
      else if (!["pending", "confirmed"].includes(a.status) || a.startsAt.getTime() <= Date.now()) reply = "gone";
      else {
        reply = "confirmed";
        await withTenant(this.prisma, tenantId, (tx) =>
          this.audit.write(tx, { tenantId, userId: null, action: "appointment.client_confirmed", entity: "appointment", entityId: a.id, diff: { via: "whatsapp" } }),
        );
      }
    } else {
      const r = await this.pub.byMessage(tenantId, a.id, tap.action);
      reply = r.kind;
      if (r.kind === "reschedule") link = r.link;
    }
    const vars = {
      first_name: c.firstName,
      salon: t.name,
      phone: a.branch.phone ? ` (${a.branch.phone})` : "",
      link,
      ...visitWhen(a.startsAt, a.branch.timezone, locale, t.country),
    };
    await this.notify.notify(tenantId, {
      event: WA_BUTTON_REPLY,
      channel: "whatsapp",
      recipient: number,
      dedupeKey: key,
      body: renderTemplate(WA_REPLIES[locale][reply], vars),
      clientId: c.id,
      appointmentId: a.id,
    });
  }

  /**
   * A rating button of the review request (review log #64): the visit is rated, the tap shows in the Inbox, and the
   * client gets a line back: the Google page for a happy one; for an unhappy one, a person will be in touch, so the AI
   * leaves that chat to the team.
   */
  private async rating(tenantId: string, m: WaIncoming) {
    const tap = parseWaRating(m.buttonId)!;
    if (!m.from) return;
    const r = await this.reviews.fromWhatsApp(tenantId, { ...tap, from: m.from });
    if (r.kind === "not_theirs") {
      this.log.warn(`WhatsApp rating for ${tap.appointmentId} from a number that isn't its client's: ignored`);
      return;
    }
    const conversationId = await this.toInbox(tenantId, m);
    if (r.kind === "sorry" && conversationId) await this.ai.pause(tenantId, conversationId, { reason: `Rated their visit ${tap.rating}★`, by: null });
    const t = await withTenant(this.prisma, tenantId, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true } }));
    const locale = messageLocale(r.client.locale, t.locale);
    await this.notify.notify(tenantId, {
      event: WA_BUTTON_REPLY,
      channel: "whatsapp",
      recipient: r.client.phoneE164,
      dedupeKey: `wa-button:${m.id}`,
      body: renderTemplate(WA_RATING_REPLIES[locale][r.kind], { first_name: r.client.firstName, salon: t.name, link: r.link }),
      clientId: r.client.id,
      appointmentId: tap.appointmentId,
    });
  }

  /** "Book it" / "No thanks" on a waitlist offer (review log #68). A tap Meta sends twice is acted on and answered once. */
  private async waitlistTap(tenantId: string, m: WaIncoming) {
    const tap = parseWaWaitlist(m.buttonId)!;
    const key = `wa-button:${m.id}`;
    if (!m.from) return;
    const seen = await withTenant(this.prisma, tenantId, (tx) => tx.notificationLog.findFirst({ where: { tenantId, dedupeKey: key }, select: { id: true } }));
    if (seen) return;
    const r = await this.waitlist.fromWhatsApp(tenantId, { ...tap, from: m.from });
    if (r.kind === "not_theirs") {
      this.log.warn(`WhatsApp waitlist answer for ${tap.waitlistId} from a number that isn't its client's: ignored`);
      return;
    }
    const t = await withTenant(this.prisma, tenantId, async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true, country: true, timezone: true } });
      const w = await tx.waitlist.findFirst({ where: { tenantId, id: tap.waitlistId }, select: { branchId: true } });
      const b = await tx.branch.findFirst({ where: { tenantId, deletedAt: null, ...(w?.branchId ? { id: w.branchId } : {}) }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], select: { timezone: true } });
      return { ...tenant, tz: b?.timezone ?? tenant.timezone };
    });
    const locale = messageLocale(r.client.locale, t.locale);
    await this.notify.notify(tenantId, {
      event: WA_BUTTON_REPLY,
      channel: "whatsapp",
      recipient: r.client.phoneE164,
      dedupeKey: key,
      body: renderTemplate(WA_WAITLIST_REPLIES[locale][r.kind], { first_name: r.client.firstName, salon: t.name, staff: r.staff, ...visitWhen(r.startsAt, t.tz, locale, t.country) }),
      clientId: r.client.id,
    });
  }
}
