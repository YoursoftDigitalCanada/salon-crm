// The two-way Inbox (PLAN.md §2J "unified two-way client conversations … with assign/close/snooze, quick replies",
// §2K "STOP keyword opt-out", §5.9 conversations/messages; review log #49).
//
// What a client sends to the salon's Twilio number, Telegram bot or Viber bot arrives by the channel's webhook (checked
// there) and lands here: one conversation per channel and address (a phone number, a Telegram chat, a Viber user),
// matched to the client with that address when there is one. A message the provider sends again is kept once. A new
// message opens a closed or snoozed conversation again and counts as unread until someone opens it.
//
// The team replies from the conversation: the reply is a message of its own and goes out through the notification log
// (its retries and failure reasons), by the same channel and to the same address. A reply answers the client, so it
// is not marketing and needs no consent.
//
// WhatsApp (Phase 11, review log #59): what a client writes to the salon's WhatsApp number lands here too, the
// conversation's address being their number, or Meta's business-scoped user id when they hide it behind a username.
// Photos, voice notes, files and stickers show what they are (and any caption); they are kept with Meta's media id.
// Meta takes a free reply only within 24 hours of the client's last message: the conversation says until when, and a
// reply after that is refused here (outside it, the salon's approved templates are the only way to reach them).
//
// STOP and START (CASL s.11): a client's whole message "STOP" (or Twilio's other opt-out words, or "ARRÊT") unsubscribes
// that client from marketing on every channel, like the unsubscribe link; "START" opts them in again, for texts when it
// came by text, else for marketing (and WhatsApp, when it came by WhatsApp). On Telegram, Viber and WhatsApp the bot says so; on a Twilio number, Twilio answers STOP and
// START itself, so we don't answer twice. Recorded with the source "keyword" and the client's own words.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { messageLocale } from "@salon/domain";
import { BOT_PAUSE_MS, setPause } from "../ai/pause";
import { type Channel, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import {
  WA_REPLY_WINDOW_MS,
  type ConversationStart,
  type ConversationStatus,
  type ConversationUpdate,
  effectivePermissions,
  type InboxChannel,
  type InboxListQuery,
  type InboxMessagesQuery,
  FRENCH_KEYWORDS,
  keywordOf,
  keywordWord,
  type PermissionOverrides,
  type QuickReplySave,
  type Role,
  SNOOZE_MAX_DAYS,
} from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { type OpenQueue, openQueue } from "../../infra/queues";
import { ChannelsService } from "../channels/channels.service";
import { WhatsAppService } from "../whatsapp/whatsapp.service";
import { NotifyService, replyDedupeKey } from "./notify.service";

/** Whether a member's role and overrides give them the Inbox. */
const usesInbox = (m: { role: Role; permissions: Prisma.JsonValue }) => effectivePermissions(m.role, m.permissions as PermissionOverrides).includes("inbox.use");

const QUEUE = "inbox";
const WAKE_EVERY_MS = 60_000;
const DAY = 86_400_000;

/** What a webhook hands over: one text from one address. */
export interface Incoming {
  /** The address: an E.164 number, a Telegram chat id, a Viber user id. */
  externalId: string;
  /** The name the provider gives (Telegram, Viber); none for a text. */
  name: string | null;
  /** What they wrote; none for a photo or voice note without a caption. */
  text: string | null;
  /** The provider's id for the message, so a retry is kept once. */
  providerId: string;
  /** Not a text (WhatsApp): a photo, voice note, file, place…, with what is known of it. `text` is then its caption. */
  type?: "text" | "image" | "audio" | "document" | "location" | "interactive";
  attachments?: Prisma.InputJsonValue[];
}

/** A message's type in the Inbox, for one copied from the WhatsApp Business app. */
export type InboxCopyType = NonNullable<Incoming["type"]>;


/** What the bot answers to STOP and START, in the salon's language. */
const KEYWORD_REPLY: Record<string, { stop: string; start: string }> = {
  en: { stop: "You won't get offers from {salon} any more. Send START to get them again.", start: "You'll get offers from {salon} again. Send STOP to stop them." },
  fr: { stop: "Vous ne recevrez plus d'offres de {salon}. Envoyez START pour les recevoir à nouveau.", start: "Vous recevrez à nouveau les offres de {salon}. Envoyez STOP pour les arrêter." },
  es: { stop: "Ya no recibirás ofertas de {salon}. Envía START para volver a recibirlas.", start: "Volverás a recibir ofertas de {salon}. Envía STOP para dejar de recibirlas." },
  pt: { stop: "Você não receberá mais ofertas de {salon}. Envie START para recebê-las de novo.", start: "Você voltará a receber ofertas de {salon}. Envie STOP para pará-las." },
  it: { stop: "Non riceverai più offerte da {salon}. Invia START per riceverle di nuovo.", start: "Riceverai di nuovo le offerte di {salon}. Invia STOP per interromperle." },
  hi: { stop: "अब आपको {salon} से ऑफ़र नहीं मिलेंगे। फिर से पाने के लिए START भेजें।", start: "आपको {salon} से ऑफ़र फिर से मिलेंगे। बंद करने के लिए STOP भेजें।" },
};

type ConvRow = Prisma.ConversationGetPayload<{ include: { client: { select: { id: true; firstName: true; lastName: true } }; assigneeUser: { select: { id: true; name: true } } } }>;
const include = { client: { select: { id: true, firstName: true, lastName: true } }, assigneeUser: { select: { id: true, name: true } } } as const;
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Conversation not found" });
const invalid = (field: string, message: string) => new BadRequestException({ code: "VALIDATION", message, fields: { [field]: [message] } });

@Injectable()
export class InboxService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Inbox");
  private q?: OpenQueue<Record<string, never>>;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly notify: NotifyService,
    private readonly channels: ChannelsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly wa: WhatsAppService,
  ) {}

  async onModuleInit() {
    this.q = openQueue<Record<string, never>>(this.env, QUEUE, () => this.wake().then(() => undefined), this.log);
    try {
      await this.q.queue.upsertJobScheduler("inbox-wake", { every: WAKE_EVERY_MS }, { name: "wake", data: {} });
    } catch (err) {
      this.log.warn(`snooze scan not scheduled: ${String(err)}`);
    }
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /* ---------------- in from the webhooks ---------------- */

  /** The client with this address on this channel (the oldest, if two share it). */
  private findClient(tx: Tx, tenantId: string, channel: InboxChannel, externalId: string) {
    // A WhatsApp address is the client's number, unless they hide it (Meta's user id): then nobody is found by it.
    if (channel === "whatsapp" && !externalId.startsWith("+")) return Promise.resolve(null);
    const by = channel === "sms" || channel === "whatsapp" ? { phoneE164: externalId } : channel === "telegram" ? { telegramChatId: externalId } : { viberUserId: externalId };
    return tx.client.findFirst({ where: { tenantId, deletedAt: null, ...by }, orderBy: { createdAt: "asc" }, select: { id: true } });
  }

  /** The conversation for an address, made if there is none. */
  private async conversationFor(tx: Tx, tenantId: string, channel: InboxChannel, externalId: string, name: string | null, clientId: string | null) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO conversations (tenant_id, client_id, channel, external_id, contact_name, status, updated_at)
      VALUES (${tenantId}::uuid, ${clientId}::uuid, ${channel}::"Channel", ${externalId}, ${name}, 'open', now())
      ON CONFLICT (tenant_id, channel, external_id) WHERE external_id IS NOT NULL AND deleted_at IS NULL
      DO UPDATE SET contact_name = coalesce(EXCLUDED.contact_name, conversations.contact_name),
                    client_id = coalesce(conversations.client_id, EXCLUDED.client_id)
      RETURNING id`;
    return rows[0]!.id;
  }

  /** A message from a client. Returns the conversation id, or null when it was a repeat. */
  async receive(tenantId: string, channel: InboxChannel, m: Incoming, now = new Date()): Promise<string | null> {
    const text = m.text ? m.text.slice(0, 4096) : null;
    const type = m.type ?? "text";
    const attachments = JSON.stringify(m.attachments ?? []);
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      const client = await this.findClient(tx, tenantId, channel, m.externalId);
      const id = await this.conversationFor(tx, tenantId, channel, m.externalId, m.name, client?.id ?? null);
      // The provider's time (Meta's is to the second), but never before what the chat already has: a client who writes
      // again within a second of an answer must come after it (review log #62), or the chat reads out of order.
      const inserted = await tx.$queryRaw<{ id: string; created_at: Date }[]>`
        INSERT INTO messages (tenant_id, conversation_id, direction, type, body, attachments, status, provider_message_id, created_at, updated_at)
        SELECT ${tenantId}::uuid, ${id}::uuid, 'inbound', ${type}::"MessageType", ${text}, ${attachments}::jsonb, 'received', ${m.providerId || null},
               GREATEST(${now}::timestamptz, (SELECT max(created_at) + interval '1 millisecond' FROM messages WHERE conversation_id = ${id}::uuid)), ${now}
        ON CONFLICT (conversation_id, direction, provider_message_id) WHERE provider_message_id IS NOT NULL AND provider_message_id <> '' DO NOTHING
        RETURNING id, created_at`;
      if (!inserted.length) return null;
      await tx.$executeRaw`
        UPDATE conversations SET last_message_at = ${inserted[0]!.created_at}, unread_count = unread_count + 1, status = 'open', snoozed_until = NULL, updated_at = now()
         WHERE id = ${id}::uuid`;
      // A typed word, or a tapped button with that word (a template's "Unsubscribe" quick reply).
      // On WhatsApp, Telegram and Viber only clear opt-out words count; "Cancel" there goes to the bot or the team.
      const kw = text && (type === "text" || type === "interactive") ? keywordOf(text, channel) : null;
      const conv = await tx.conversation.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
      // The address's own record (CASL, review item 5): a STOP from someone who isn't a client yet is kept, and applied
      // when a client gets this address (the clients trigger) or the chat is linked to one; START removes it.
      if (kw) await this.addressKeyword(tx, tenantId, channel, m.externalId, kw, text ?? "");
      if (kw && conv.clientId) await this.keyword(tx, tenantId, conv.clientId, channel, kw, text ?? "");
      // Every STOP and START is answered, a client's or not (Twilio answers them itself on a text number).
      return { id, kw };
    });
    if (!out) return null;
    this.realtime.toTenant(tenantId, "inbox.message", { conversationId: out.id });
    // Telegram and Viber: the bot says what happened. A Twilio number answers STOP and START itself.
    if (out.kw && channel !== "sms") await this.answerKeyword(tenantId, out.id, out.kw, text);
    return out.id;
  }

  /**
   * Messages copied from the WhatsApp Business app on a coexistence number (review log #73): what the salon sent from
   * the app (Meta's smb_message_echoes) and the app's past chats (history). Kept once by Meta's id, at their own times,
   * in the chat with that address. Not unread and not answered: the salon has seen them in the app. Returns the
   * conversation and how many were new.
   */
  async copyWa(
    tenantId: string,
    address: string,
    msgs: Array<{ id: string; outbound: boolean; at: Date; type: InboxCopyType; text: string | null; attachments: unknown[]; status: "sent" | "delivered" | "read" | "failed" | "received" }>,
  ): Promise<{ conversationId: string; added: number }> {
    const out = await withTenant(this.prisma, tenantId, async (tx) => {
      const client = await this.findClient(tx, tenantId, "whatsapp", address);
      const id = await this.conversationFor(tx, tenantId, "whatsapp", address, null, client?.id ?? null);
      let added = 0;
      let last: Date | null = null;
      for (const m of msgs) {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO messages (tenant_id, conversation_id, direction, type, body, attachments, status, provider_message_id, created_at, updated_at)
          VALUES (${tenantId}::uuid, ${id}::uuid, ${m.outbound ? "outbound" : "inbound"}::"Direction", ${m.type}::"MessageType", ${m.text ? m.text.slice(0, 4096) : null},
                  ${JSON.stringify(m.attachments)}::jsonb, ${m.status}::"MessageStatus", ${m.id}, ${m.at}, now())
          ON CONFLICT (conversation_id, direction, provider_message_id) WHERE provider_message_id IS NOT NULL AND provider_message_id <> '' DO NOTHING
          RETURNING id`;
        if (!rows.length) continue;
        added++;
        if (!last || m.at > last) last = m.at;
      }
      if (last) await tx.$executeRaw`UPDATE conversations SET last_message_at = GREATEST(coalesce(last_message_at, ${last}), ${last}), updated_at = now() WHERE id = ${id}::uuid`;
      return { conversationId: id, added };
    });
    if (out.added) this.realtime.toTenant(tenantId, "inbox.message", { conversationId: out.conversationId });
    return out;
  }

  /** The salon edited (new words) or deleted (null) in the WhatsApp Business app a message it sent from there. */
  async changeWa(tenantId: string, providerMessageId: string, text: string | null) {
    const r = await withTenant(this.prisma, tenantId, async (tx) => {
      const m = await tx.message.findFirst({ where: { tenantId, direction: "outbound", providerMessageId, conversation: { channel: "whatsapp" } }, select: { id: true, conversationId: true } });
      if (!m) return null;
      await tx.message.update({ where: { id: m.id }, data: text === null ? { body: null, attachments: [{ kind: "deleted" }] } : { body: text.slice(0, 4096) } });
      return m.conversationId;
    });
    if (r) this.realtime.toTenant(tenantId, "inbox.message", { conversationId: r });
    return Boolean(r);
  }

  /** STOP or START from a known client: their consent changes, recorded as theirs. Returns whether anything changed. */
  private async keyword(tx: Tx, tenantId: string, clientId: string, channel: InboxChannel, kw: "stop" | "start", words: string) {
    await tx.$queryRaw`SELECT set_config('app.consent_source', 'keyword', true), set_config('app.consent_wording', ${words.slice(0, 200)}, true)`;
    const c = await tx.client.findFirstOrThrow({ where: { tenantId, id: clientId }, select: { optInSms: true, optInMarketing: true, marketingUnsubscribedAt: true } });
    if (kw === "stop") {
      await tx.client.update({
        where: { id: clientId },
        data: { optInMarketing: false, optInEmail: false, optInSms: false, optInWhatsapp: false, marketingUnsubscribedAt: c.marketingUnsubscribedAt ?? new Date() },
      });
      await this.audit.write(tx, { tenantId, userId: null, action: "client.unsubscribe", entity: "client", entityId: clientId, diff: { source: "keyword", channel } });
    } else {
      await tx.client.update({ where: { id: clientId }, data: channel === "sms" ? { optInSms: true } : channel === "whatsapp" ? { optInMarketing: true, optInWhatsapp: true } : { optInMarketing: true } });
      await this.audit.write(tx, { tenantId, userId: null, action: "client.opt_in", entity: "client", entityId: clientId, diff: { source: "keyword", channel } });
    }
    this.realtime.toTenant(tenantId, "clients.changed", { id: clientId });
    return true;
  }

  /**
   * Meta's user_preferences webhook: a client chose in WhatsApp to stop (or resume) the salon's marketing messages.
   * stop: no marketing from the salon anywhere (CASL: one unsubscribe ends it), but WhatsApp service messages stay
   * allowed (it was marketing only). resume: noted only; marketing comes back with an express opt-in (START or a
   * marketing tick box), never by itself (to be confirmed). A non-client's stop is Meta's to enforce, so nothing is kept.
   */
  async marketingPreference(tenantId: string, address: string, value: "stop" | "resume"): Promise<boolean> {
    const changed = await withTenant(this.prisma, tenantId, async (tx) => {
      const client = await this.findClient(tx, tenantId, "whatsapp", address);
      if (!client) return null;
      if (value === "stop") {
        await tx.$queryRaw`SELECT set_config('app.consent_source', 'keyword', true), set_config('app.consent_wording', 'WhatsApp: stop marketing messages', true)`;
        const c = await tx.client.findFirstOrThrow({ where: { tenantId, id: client.id }, select: { marketingUnsubscribedAt: true } });
        await tx.client.update({ where: { id: client.id }, data: { optInMarketing: false, optInEmail: false, optInSms: false, marketingUnsubscribedAt: c.marketingUnsubscribedAt ?? new Date() } });
      }
      await this.audit.write(tx, { tenantId, userId: null, action: value === "stop" ? "client.unsubscribe" : "client.marketing_resume_requested", entity: "client", entityId: client.id, diff: { source: "whatsapp_user_preferences", channel: "whatsapp" } });
      return client.id;
    });
    if (changed) this.realtime.toTenant(tenantId, "clients.changed", { id: changed });
    return Boolean(changed);
  }

  /** A STOP kept for the address (upserted), or a START that removes it. */
  private async addressKeyword(tx: Tx, tenantId: string, channel: InboxChannel, address: string, kw: "stop" | "start", words: string) {
    if (kw === "stop") {
      await tx.channelOptOut.upsert({
        where: { tenantId_channel_address: { tenantId, channel: channel as Channel, address } },
        create: { tenantId, channel: channel as Channel, address, words: words.slice(0, 200) },
        update: { words: words.slice(0, 200) },
      });
    } else await tx.channelOptOut.deleteMany({ where: { tenantId, channel: channel as Channel, address } });
  }

  /**
   * A chat linked to a client: a STOP its address sent before (when it wasn't anyone's) becomes the client's, as when a
   * client is given that address (review item 5).
   */
  private async applyAddressOptOut(tx: Tx, tenantId: string, clientId: string, channel: string, address: string | null) {
    if (!address) return;
    const o = await tx.channelOptOut.findFirst({ where: { tenantId, channel: channel as Channel, address }, select: { words: true } });
    if (o) await this.keyword(tx, tenantId, clientId, channel as InboxChannel, "stop", o.words ?? "STOP");
  }

  private async answerKeyword(tenantId: string, conversationId: string, kw: "stop" | "start", said: string | null = null) {
    try {
      const { t, client } = await withTenant(this.prisma, tenantId, async (tx) => ({
        t: await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, locale: true } }),
        client: (await tx.conversation.findFirst({ where: { tenantId, id: conversationId }, select: { client: { select: { locale: true } } } }))?.client ?? null,
      }));
      // In the client's language, else the word's ("ARRÊT" is French), else the salon's (Phase 17, review log #79).
      const wordLocale = said && (FRENCH_KEYWORDS as readonly string[]).includes(keywordWord(said)) ? "fr" : null;
      const words = KEYWORD_REPLY[messageLocale(client?.locale, wordLocale, t.locale)] ?? KEYWORD_REPLY.en!;
      await this.send(tenantId, conversationId, words[kw].replace("{salon}", t.name), null);
    } catch (err) {
      this.log.warn(`keyword answer not sent: ${String(err)}`);
    }
  }

  /* ---------------- out: replies ---------------- */

  /** Writes a reply and queues it. userId null: the system's (a keyword answer) or, with bot, the WhatsApp bot's. */
  private async send(tenantId: string, conversationId: string, body: string, userId: string | null, bot = false) {
    const ids = await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const c = await tx.conversation.findFirst({ where: { tenantId, id: conversationId, deletedAt: null } });
        if (!c) throw notFound();
        if (!c.externalId) throw new ConflictException({ code: "NO_ADDRESS", message: "This conversation has no address to reply to" });
        const now = new Date();
        const m = await tx.message.create({ data: { tenantId, conversationId, direction: "outbound", type: "text", body, status: "queued", sentBy: userId, bot, createdAt: now } });
        await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: now, unreadCount: 0 } });
        const logId = await this.notify.add(tx, tenantId, {
          event: "inbox_reply",
          channel: c.channel as Channel,
          recipient: c.externalId,
          dedupeKey: replyDedupeKey(m.id),
          body,
          clientId: c.clientId,
        });
        return { messageId: m.id, logId };
      },
      userId ? { userId } : undefined,
    );
    if (ids.logId) await this.notify.kick(tenantId, ids.logId);
    this.realtime.toTenant(tenantId, "inbox.message", { conversationId });
    return ids.messageId;
  }

  /** The WhatsApp bot's answer (review log #62): in the conversation as the bot's, sent like any reply. */
  botReply(tenantId: string, conversationId: string, body: string) {
    return this.send(tenantId, conversationId, body, null, true);
  }

  /** POST /inbox/:id/messages */
  async reply(a: TenantAuth, id: string, body: string, now = Date.now()) {
    const channel = await this.tx(a, async (tx) => {
      const c = await tx.conversation.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null }, select: { channel: true } });
      if (!c) throw notFound();
      if (c.channel === "telegram" || c.channel === "viber")
        if (!(await this.channels.account(tx, a.tenantId, c.channel))) throw invalid("body", `${c.channel === "telegram" ? "Telegram" : "Viber"} isn't connected (Settings → Channels)`);
      if (c.channel === "whatsapp") {
        const until = (await this.replyUntil(tx, a.tenantId, [id])).get(id);
        if (!until || until.getTime() <= now)
          throw new ConflictException({
            code: "WHATSAPP_WINDOW_CLOSED",
            message: "WhatsApp takes a free reply only within 24 hours of the client's last message",
            fields: { body: ["WhatsApp takes a free reply only within 24 hours of the client's last message"] },
          });
      }
      return c.channel;
    });
    if (channel === "whatsapp" && !(await this.wa.connection(a.tenantId))) throw invalid("body", "WhatsApp isn't connected (Settings → Channels)");
    const sent = await this.send(a.tenantId, id, body, a.userId);
    // Someone from the team answered: the WhatsApp bot leaves the chat to them for 24 hours (review log #62).
    if (channel === "whatsapp") await this.tx(a, (tx) => setPause(tx, a.tenantId, id, new Date(now + BOT_PAUSE_MS)));
    return { id: sent, status: "queued" as const };
  }

  /* ---------------- reading ---------------- */

  /** WhatsApp conversations: until when a free reply can go (24 hours after the client's last message). */
  /** WhatsApp conversations: until when the bot is paused there (null: it isn't). */
  private async botPaused(tx: Tx, tenantId: string, ids: string[]) {
    if (!ids.length) return new Map<string, Date>();
    const rows = await tx.waSession.findMany({ where: { tenantId, conversationId: { in: ids }, botPausedUntil: { gt: new Date() } }, select: { conversationId: true, botPausedUntil: true } });
    return new Map(rows.map((r) => [r.conversationId, r.botPausedUntil!]));
  }

  private async replyUntil(tx: Tx, tenantId: string, ids: string[]) {
    if (!ids.length) return new Map<string, Date>();
    const rows = await tx.$queryRaw<{ conversation_id: string; at: Date }[]>`
      SELECT m.conversation_id, max(m.created_at) AS at
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.tenant_id = ${tenantId}::uuid AND m.conversation_id = ANY (${ids}::uuid[]) AND m.direction = 'inbound' AND c.channel = 'whatsapp'
       GROUP BY m.conversation_id`;
    return new Map(rows.map((r) => [r.conversation_id, new Date(r.at.getTime() + WA_REPLY_WINDOW_MS)]));
  }

  private view(c: ConvRow, last: { body: string | null; direction: string; createdAt: Date } | undefined, until?: Date, paused?: Date) {
    return {
      id: c.id,
      channel: c.channel as InboxChannel,
      address: c.externalId,
      name: c.client ? [c.client.firstName, c.client.lastName].filter(Boolean).join(" ") : (c.contactName ?? c.externalId),
      client: c.client ? { id: c.client.id, name: [c.client.firstName, c.client.lastName].filter(Boolean).join(" ") } : null,
      contactName: c.contactName,
      status: c.status as ConversationStatus,
      snoozedUntil: c.snoozedUntil?.toISOString() ?? null,
      assignee: c.assigneeUser ? { id: c.assigneeUser.id, name: c.assigneeUser.name } : null,
      unread: c.unreadCount,
      lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
      last: last ? { body: last.body, direction: last.direction, at: last.createdAt.toISOString() } : null,
      /** WhatsApp only: the end of the 24 hours for a free reply (null: the client hasn't written). */
      replyUntil: c.channel === "whatsapp" ? (until?.toISOString() ?? null) : null,
      /** WhatsApp only: the bot stays quiet here until then (handed to the team); null when it isn't paused. */
      botPausedUntil: c.channel === "whatsapp" ? (paused?.toISOString() ?? null) : null,
    };
  }

  private async lastOf(tx: Tx, tenantId: string, ids: string[]) {
    if (!ids.length) return new Map<string, { body: string | null; direction: string; createdAt: Date }>();
    const rows = await tx.$queryRaw<{ conversation_id: string; body: string | null; direction: string; created_at: Date }[]>`
      SELECT DISTINCT ON (conversation_id) conversation_id, body, direction::text AS direction, created_at
        FROM messages WHERE tenant_id = ${tenantId}::uuid AND conversation_id = ANY (${ids}::uuid[])
       ORDER BY conversation_id, created_at DESC, id DESC`;
    return new Map(rows.map((r) => [r.conversation_id, { body: r.body, direction: r.direction, createdAt: r.created_at }]));
  }

  /** GET /inbox: newest first, by status, channel, who has it, or name / number / words. */
  list(a: TenantAuth, q: InboxListQuery) {
    return this.tx(a, async (tx) => {
      const text = q.q?.trim();
      const [cAt, cId] = q.cursor?.split("_") ?? [];
      const where: Prisma.ConversationWhereInput = {
        tenantId: a.tenantId,
        deletedAt: null,
        lastMessageAt: { not: null },
        ...(q.status !== "all" ? { status: q.status } : {}),
        ...(q.channel ? { channel: q.channel } : {}),
        ...(q.assigned === "me" ? { assigneeUserId: a.userId } : q.assigned === "unassigned" ? { assigneeUserId: null } : {}),
        ...(text
          ? {
              OR: [
                { contactName: { contains: text, mode: "insensitive" } },
                { externalId: { contains: text.replace(/[\s()-]/g, "") } },
                { client: { OR: [{ firstName: { contains: text, mode: "insensitive" } }, { lastName: { contains: text, mode: "insensitive" } }] } },
                { messages: { some: { body: { contains: text, mode: "insensitive" } } } },
              ],
            }
          : {}),
        ...(cAt && cId && !Number.isNaN(Date.parse(cAt))
          ? { OR: [{ lastMessageAt: { lt: new Date(cAt) } }, { lastMessageAt: new Date(cAt), id: { lt: cId } }] }
          : {}),
      };
      // Search and the cursor both use OR: keep both.
      if (text && cAt && cId) {
        const { OR: cur, ...rest } = where;
        Object.assign(where, rest, { AND: [{ OR: cur }] });
      }
      const rows = await tx.conversation.findMany({ where, include, orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }], take: q.limit + 1 });
      const page = rows.slice(0, q.limit);
      const last = await this.lastOf(tx, a.tenantId, page.map((r) => r.id));
      const waIds = page.filter((r) => r.channel === "whatsapp").map((r) => r.id);
      const until = await this.replyUntil(tx, a.tenantId, waIds);
      const paused = await this.botPaused(tx, a.tenantId, waIds);
      const counts = await tx.conversation.groupBy({ by: ["status"], where: { tenantId: a.tenantId, deletedAt: null, lastMessageAt: { not: null } }, _count: true });
      const unread = await tx.conversation.count({ where: { tenantId: a.tenantId, deletedAt: null, status: "open", unreadCount: { gt: 0 } } });
      const tail = page[page.length - 1];
      return {
        data: page.map((r) => this.view(r, last.get(r.id), until.get(r.id), paused.get(r.id))),
        next: rows.length > q.limit && tail ? `${tail.lastMessageAt!.toISOString()}_${tail.id}` : null,
        counts: { ...Object.fromEntries(counts.map((c) => [c.status, c._count])), unread },
      };
    });
  }

  /** GET /inbox/:id: the conversation (opening it reads it). */
  async get(a: TenantAuth, id: string) {
    const { view, wasUnread } = await this.tx(a, async (tx) => {
      const c = await tx.conversation.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null }, include });
      if (!c) throw notFound();
      if (c.unreadCount) await tx.conversation.update({ where: { id }, data: { unreadCount: 0 } });
      const last = await this.lastOf(tx, a.tenantId, [id]);
      return { view: this.view({ ...c, unreadCount: 0 }, last.get(id), (await this.replyUntil(tx, a.tenantId, [id])).get(id), (await this.botPaused(tx, a.tenantId, [id])).get(id)), wasUnread: c.unreadCount > 0 };
    });
    // Announced once committed: a page that refetches the list on this event must not read it still unread.
    if (wasUnread) this.realtime.toTenant(a.tenantId, "inbox.read", { conversationId: id });
    return view;
  }

  /** GET /inbox/:id/messages: newest last, 50 at a time going back. */
  messages(a: TenantAuth, id: string, q: Pick<InboxMessagesQuery, "before"> & { limit: number }) {
    return this.tx(a, async (tx) => {
      const c = await tx.conversation.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null }, select: { id: true } });
      if (!c) throw notFound();
      const before = q.before ? await tx.message.findFirst({ where: { tenantId: a.tenantId, conversationId: id, id: q.before }, select: { createdAt: true, id: true } }) : null;
      const rows = await tx.message.findMany({
        where: {
          tenantId: a.tenantId,
          conversationId: id,
          ...(before ? { OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] } : {}),
        },
        include: { sentByRel: { select: { name: true } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit).reverse();
      return {
        data: page.map((m) => ({
          id: m.id,
          direction: m.direction,
          type: m.type,
          attachments: m.attachments,
          body: m.body,
          status: m.status,
          error: m.error,
          by: m.direction === "outbound" ? (m.sentByRel?.name ?? null) : null,
          bot: m.bot,
          at: m.createdAt.toISOString(),
        })),
        more: rows.length > q.limit,
      };
    });
  }

  /* ---------------- changing a conversation ---------------- */

  /** PATCH /inbox/:id: open, close, snooze, assign, or link to a client. */
  async update(a: TenantAuth, id: string, d: ConversationUpdate, now = Date.now()) {
    const out = await this.tx(a, async (tx) => {
      const c = await tx.conversation.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null } });
      if (!c) throw notFound();
      let data: Prisma.ConversationUpdateInput = {};
      let action = "conversation.update";
      if (d.status) {
        data = { status: d.status, snoozedUntil: null };
        action = d.status === "closed" ? "conversation.close" : "conversation.open";
      } else if (d.snoozedUntil !== undefined) {
        const until = Date.parse(d.snoozedUntil);
        if (until <= now) throw invalid("snoozedUntil", "Pick a time to come");
        if (until > now + SNOOZE_MAX_DAYS * DAY) throw invalid("snoozedUntil", `At most ${SNOOZE_MAX_DAYS} days`);
        data = { status: "snoozed", snoozedUntil: new Date(until) };
        action = "conversation.snooze";
      } else if (d.assigneeUserId !== undefined) {
        if (d.assigneeUserId) {
          const m = await tx.membership.findFirst({ where: { tenantId: a.tenantId, userId: d.assigneeUserId, status: "active" }, select: { role: true, permissions: true } });
          if (!m || !usesInbox(m)) throw invalid("assigneeUserId", "Choose someone who uses the Inbox");
        }
        data = { assigneeUser: d.assigneeUserId ? { connect: { id: d.assigneeUserId } } : { disconnect: true } };
        action = "conversation.assign";
      } else if (d.clientId !== undefined) {
        data = d.clientId ? { client: { connect: { id: await this.link(tx, a, c, d.clientId) } } } : { client: { disconnect: true } };
        if (d.clientId) await this.applyAddressOptOut(tx, a.tenantId, d.clientId, c.channel, c.externalId);
        action = "conversation.link";
      } else if (d.bot) {
        if (c.channel !== "whatsapp") throw invalid("bot", "Only WhatsApp chats have the bot");
        await setPause(tx, a.tenantId, id, d.bot === "pause" ? new Date(now + BOT_PAUSE_MS) : null);
        action = d.bot === "pause" ? "inbox.bot_paused" : "inbox.bot_resumed";
      }
      await tx.conversation.update({ where: { id }, data });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity: "conversation", entityId: id, ip: a.ip, diff: d as Prisma.InputJsonValue });
      const row = await tx.conversation.findUniqueOrThrow({ where: { id }, include });
      return this.view(row, (await this.lastOf(tx, a.tenantId, [id])).get(id), (await this.replyUntil(tx, a.tenantId, [id])).get(id), (await this.botPaused(tx, a.tenantId, [id])).get(id));
    });
    this.realtime.toTenant(a.tenantId, "inbox.changed", { conversationId: id });
    return out;
  }

  /**
   * Links a conversation to a client. A Telegram chat or Viber user becomes the client's own (so booking messages go
   * there too), unless another client has it. A text or WhatsApp conversation is only linked: the client's number stays theirs.
   */
  private async link(tx: Tx, a: TenantAuth, c: { channel: string; externalId: string | null }, clientId: string) {
    const client = await tx.client.findFirst({ where: { tenantId: a.tenantId, id: clientId, deletedAt: null }, select: { id: true, firstName: true } });
    if (!client) throw invalid("clientId", "Client not found");
    if (c.externalId && (c.channel === "telegram" || c.channel === "viber")) {
      const field = c.channel === "telegram" ? "telegramChatId" : "viberUserId";
      const other = await tx.client.findFirst({ where: { tenantId: a.tenantId, deletedAt: null, [field]: c.externalId, id: { not: clientId } }, select: { firstName: true, lastName: true } });
      if (other) throw new ConflictException({ code: "ADDRESS_TAKEN", message: `This chat belongs to ${[other.firstName, other.lastName].filter(Boolean).join(" ")}`, fields: { clientId: ["This chat belongs to another client"] } });
      await tx.client.update({ where: { id: clientId }, data: { [field]: c.externalId } });
      this.realtime.toTenant(a.tenantId, "clients.changed", { id: clientId });
    }
    return client.id;
  }

  /** POST /inbox: the conversation with a client on a channel (from their profile), found or made. */
  async start(a: TenantAuth, d: ConversationStart) {
    const id = await this.tx(a, async (tx) => {
      const c = await tx.client.findFirst({ where: { tenantId: a.tenantId, id: d.clientId, deletedAt: null }, select: { id: true, phoneE164: true, telegramChatId: true, viberUserId: true } });
      if (!c) throw invalid("clientId", "Client not found");
      const address = d.channel === "sms" ? c.phoneE164 : d.channel === "telegram" ? c.telegramChatId : c.viberUserId;
      if (!address) throw invalid("channel", d.channel === "sms" ? "This client has no mobile number" : `This client hasn't written to your ${d.channel === "telegram" ? "Telegram" : "Viber"} bot yet`);
      if (d.channel !== "sms" && !(await this.channels.account(tx, a.tenantId, d.channel))) throw invalid("channel", `${d.channel === "telegram" ? "Telegram" : "Viber"} isn't connected (Settings → Channels)`);
      const cid = await this.conversationFor(tx, a.tenantId, d.channel, address, null, c.id);
      // A new one shows in the list from now (an empty one has no last message).
      await tx.$executeRaw`UPDATE conversations SET last_message_at = coalesce(last_message_at, now()) WHERE id = ${cid}::uuid`;
      return cid;
    });
    this.realtime.toTenant(a.tenantId, "inbox.changed", { conversationId: id });
    return this.get(a, id);
  }

  /** Every minute: snoozed conversations whose time has come open again. */
  async wake(now = Date.now()): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ tenant_id: string; id: string }[]>`SELECT tenant_id, id FROM app_conversations_wake(${new Date(now)}, 500)`;
    for (const r of rows) {
      await withTenant(this.prisma, r.tenant_id, (tx) => tx.$executeRaw`UPDATE conversations SET status = 'open', snoozed_until = NULL, updated_at = now() WHERE id = ${r.id}::uuid AND status = 'snoozed'`);
      this.realtime.toTenant(r.tenant_id, "inbox.changed", { conversationId: r.id });
    }
    return rows.length;
  }

  /** GET /inbox/team: who a conversation can be given to (active, with `inbox.use`); `/members` needs `team.manage`. */
  team(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const rows = await tx.membership.findMany({ where: { tenantId: a.tenantId, status: "active" }, select: { role: true, permissions: true, user: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } });
      return { data: rows.filter(usesInbox).map((m) => ({ id: m.user.id, name: m.user.name, isYou: m.user.id === a.userId })) };
    });
  }

  /* ---------------- quick replies ---------------- */

  listQuick(a: TenantAuth) {
    return this.tx(a, async (tx) => ({
      data: (await tx.quickReply.findMany({ where: { tenantId: a.tenantId, deletedAt: null }, orderBy: [{ title: "asc" }, { id: "asc" }] })).map((r) => ({ id: r.id, title: r.title, body: r.body })),
    }));
  }

  async saveQuick(a: TenantAuth, id: string | null, d: QuickReplySave) {
    const out = await this.tx(a, async (tx) => {
      if (id && !(await tx.quickReply.findFirst({ where: { tenantId: a.tenantId, id, deletedAt: null }, select: { id: true } })))
        throw new NotFoundException({ code: "NOT_FOUND", message: "Quick reply not found" });
      const r = id ? await tx.quickReply.update({ where: { id }, data: d }) : await tx.quickReply.create({ data: { ...d, tenantId: a.tenantId } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: id ? "quick_reply.update" : "quick_reply.create", entity: "quick_reply", entityId: r.id, ip: a.ip, diff: { title: d.title } });
      return { id: r.id, title: r.title, body: r.body };
    });
    this.realtime.toTenant(a.tenantId, "inbox.quick", {});
    return out;
  }

  async removeQuick(a: TenantAuth, id: string) {
    await this.tx(a, async (tx) => {
      const { count } = await tx.quickReply.updateMany({ where: { tenantId: a.tenantId, id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!count) throw new NotFoundException({ code: "NOT_FOUND", message: "Quick reply not found" });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "quick_reply.delete", entity: "quick_reply", entityId: id, ip: a.ip });
    });
    this.realtime.toTenant(a.tenantId, "inbox.quick", {});
    return { ok: true };
  }
}
