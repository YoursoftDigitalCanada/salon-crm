// The notification log (PLAN.md §2I "Notification log with status + retry", §5.9 notification_log; review log #41).
// Every message to a client or the team goes through here: it is written to the log first (once per dedupe key, so a
// reminder is never sent twice), then sent from a queue through the salon's own channel (Settings → Channels) or the
// platform's sender (email; texts when the salon has no Twilio account). A send that can get better by trying again
// (the provider is busy or down) is tried again after 30 s, 2 min and 10 min; one that can't (a wrong number, a
// blocked bot, a channel not connected) fails at once with the reason. A failed message can be sent again by hand.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { ChannelError, msg91SendSms, telegramEscape, telegramSend, twilioSendSms, twilioSendWhatsApp, viberSend } from "@salon/channels";
import { type Channel, type MessageStatus, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { CAMPAIGN_EVENT, isMarketingEvent, isNoticeEvent, MESSAGE_EVENTS, type WaInteractivePayload, type WaPayload } from "@salon/domain";
import { type TemplateComponent, waSendInteractive, waSendTemplate, waSendText } from "@salon/whatsapp";
import { WhatsAppService } from "../whatsapp/whatsapp.service";
import { campaignOfKey, openPixelFor } from "./campaign-links";
import { ChannelsService, type WaTwilioConfig } from "../channels/channels.service";
import { waTwilioHookUrl, waWindowOpen } from "../whatsapp/wa-provider";
import { MailService } from "../mail/mail.service";
import { type Mail, mails } from "../mail/templates";
import { SmsService } from "../sms/sms.service";
import { type MarketingChannel, MarketingConsentService } from "./marketing-consent.service";
import { planRoomNow } from "../billing/limits";
import { MessagingRulesService } from "./rules.service";

const QUEUE = "notifications";
/** An Inbox reply's dedupe key in the log, and back (review log #49). */
export const replyDedupeKey = (messageId: string) => `inbox:${messageId}`;
export const replyOfKey = (key: string) => (/^inbox:[0-9a-f-]{36}$/i.test(key) ? key.slice(6) : null);
/** The waits before each automatic retry: 4 tries in all. */
export const RETRY_AFTER_MS = [30_000, 120_000, 600_000];
const MAX_TRIES = RETRY_AFTER_MS.length + 1;
const PAGE = 50;

export interface Notice {
  /** What it is about: booking_confirmed, reminder_24h, channel_test… */
  event: string;
  channel: Channel;
  /** An email, an E.164 number, a Telegram chat id or a Viber user id. */
  recipient: string;
  /** Once per salon: a second notice with the same key is dropped (e.g. reminder_24h:{appointment}:sms). */
  dedupeKey: string;
  subject?: string | null;
  body: string;
  link?: string | null;
  clientId?: string | null;
  appointmentId?: string | null;
  /** WhatsApp: the approved template to send (review log #56); none for a free-form reply. */
  payload?: WaPayload | WaInteractivePayload | null;
}
type Job = { tenantId: string; id: string };
/** A message that ended failed (after its last try, or when the provider later says so): who wants to know. */
export type FailedMessage = { tenantId: string; id: string; event: string; channel: string; dedupeKey: string };
type FailedListener = (m: FailedMessage) => Promise<unknown>;
type Outcome = { status: MessageStatus; error: string | null; providerId: string | null };
type LogRow = Prisma.NotificationLogGetPayload<object>;
/** A try's outcome as recorded, and what to tell once it is committed. */
type Recorded = { o: Outcome; retryIn: number | null; campaignId: string | null; conversationId: string | null; m: LogRow };
/** An email claimed for sending (see attempt()). */
type Claim = { token: string; mail: Mail; tries: number; release: () => Promise<void>; m: LogRow };

/** provider_id of an email being sent (claimed): "sending:" and the claim's token. */
const SENDING = "sending:";
const claimOf = (providerId: string | null) => (providerId?.startsWith(SENDING) ? providerId : null);
/**
 * How long a claim holds: far longer than one email can take (the salon's SMTP server SMTP_SEND_DEADLINE_MS at most,
 * then the platform's sender 10 s). An older claim means the process stopped between sending and recording.
 */
export const SEND_LEASE_MS = 5 * 60_000;
/** The outcome of a claim that was never recorded. */
export const UNRECORDED_SEND = "The email was being sent when the server stopped; it may or may not have arrived. Send it again if needed.";

/** Why a send failed, in words for the log; and whether trying again can help. */
class SendFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** A provider's error as a SendFailure: a ChannelError says whether trying again can help; anything else can. */
const asFailure = (err: unknown): never => {
  if (err instanceof SendFailure) throw err;
  if (err instanceof ChannelError) throw new SendFailure(err.message, err.retryable);
  throw new SendFailure(err instanceof Error ? err.message : String(err), true);
};

@Injectable()
export class NotifyService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Notify");
  private q?: OpenQueue<Job>;
  private readonly failedListeners: FailedListener[] = [];

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly channels: ChannelsService,
    private readonly mail: MailService,
    private readonly sms: SmsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
    private readonly consent: MarketingConsentService,
    private readonly wa: WhatsAppService,
    private readonly rules: MessagingRulesService,
  ) {}

  onModuleInit() {
    this.q = openQueue<Job>(this.env, QUEUE, (d) => this.attempt(d.tenantId, d.id).then(() => undefined), this.log);
    void this.resume();
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  /** After a restart (or Redis lost its jobs), messages still waiting are queued again. */
  private async resume() {
    try {
      const rows = await this.prisma.$queryRaw<{ tenant_id: string; id: string; next_attempt_at: Date | null }[]>`
        SELECT tenant_id, id, next_attempt_at FROM app_notifications_waiting(500)`;
      for (const r of rows) await this.kick(r.tenant_id, r.id, r.next_attempt_at ? Math.max(0, r.next_attempt_at.getTime() - Date.now()) : 0);
    } catch (err) {
      this.log.warn(`waiting messages not resumed: ${String(err)}`);
    }
  }

  /** Puts a message in the log, inside the caller's transaction. Returns null when its dedupe key was used already. */
  async add(tx: Tx, tenantId: string, n: Notice): Promise<string | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO notification_log (tenant_id, client_id, appointment_id, event, channel, recipient, dedupe_key, subject, body, link, payload, updated_at)
      VALUES (${tenantId}::uuid, ${n.clientId ?? null}::uuid, ${n.appointmentId ?? null}::uuid, ${n.event}, ${n.channel}::"Channel",
              ${n.recipient}, ${n.dedupeKey}, ${n.subject ?? null}, ${n.body}, ${n.link ?? null}, ${n.payload ? JSON.stringify(n.payload) : null}::jsonb, now())
      ON CONFLICT (tenant_id, dedupe_key) DO NOTHING
      RETURNING id`;
    return rows[0]?.id ?? null;
  }

  /** Sends it soon (after the caller's transaction commits). Never throws. */
  async kick(tenantId: string, id: string, delay = 0): Promise<void> {
    try {
      await this.q?.queue.add("send", { tenantId, id }, { delay, jobId: `notify-${id}-${Date.now()}` });
    } catch (err) {
      this.log.warn(`message ${id} not queued (it is resumed on restart): ${String(err)}`);
    }
  }

  /** Logs and sends one message in its own transaction (for callers that have none). */
  async notify(tenantId: string, n: Notice): Promise<string | null> {
    const id = await withTenant(this.prisma, tenantId, (tx) => this.add(tx, tenantId, n));
    if (id) await this.kick(tenantId, id);
    return id;
  }

  /** The email a message in the log becomes (read inside the row's transaction, sent after it: see attempt()). */
  private async emailOf(tx: Tx, tenantId: string, m: { channel: Channel; recipient: string; subject: string | null; body: string; link: string | null; event: string }) {
    const salon = (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } })).name;
    return mails.message(`notify:${m.event}`, m.recipient, salon, m.subject ?? salon, m.body, m.link, m.event === CAMPAIGN_EVENT ? openPixelFor(m.link) : null);
  }

  /**
   * Sends an email (outside any transaction). Phase 18B: to a client, from the salon's own sender when it has one
   * (falling back to the platform's when it fails; a send that may have arrived is a SenderError that isn't retried).
   * The team's notices (new_booking…) stay on the platform's sender.
   */
  private async deliverEmail(tenantId: string, m: { id: string; event: string; clientId: string | null }, mail: Mail): Promise<void> {
    if (clientFacing(m.event, m.clientId)) await this.mail.sendAsSalon(tenantId, mail, { idempotencyKey: `notify-${m.id}` }).catch(asFailure);
    else await this.mail.send(mail).catch(asFailure);
  }

  /** Where it goes and how: the salon's own channel, or the platform's sender. */
  private async send(
    tx: Tx,
    tenantId: string,
    m: { id: string; channel: Channel; recipient: string; subject: string | null; body: string; link: string | null; event: string; clientId: string | null; payload: Prisma.JsonValue | null },
  ): Promise<{ providerId: string | null }> {
    const f = this.channels.fetch;
    const failed = (err: unknown): never => {
      if (err instanceof ChannelError) throw new SendFailure(err.message, err.retryable);
      throw new SendFailure(err instanceof Error ? err.message : String(err), true);
    };
    switch (m.channel) {
      case "email":
        // Sent outside the row's transaction (emailOf, then deliverEmail): see attempt().
        throw new SendFailure("An email is sent through deliverEmail", false);
      case "sms": {
        // Phase 16: the plan's monthly text messages (packs add more).
        if (!(await planRoomNow(tx, tenantId, "sms")).ok) throw new SendFailure("Not sent: this month's text messages on the salon's plan are used up (Settings → Billing)", false);
        const acct = await this.channels.account(tx, tenantId, "sms");
        const text = m.link ? `${m.body}\n${m.link}` : m.body;
        if (acct?.cfg.channel === "sms" && acct.cfg.provider === "msg91") return msg91SendSms(f, acct.cfg, { to: m.recipient, body: text }).catch(failed);
        if (acct?.cfg.channel === "sms") return twilioSendSms(f, acct.cfg, { to: m.recipient, body: text }).catch(failed);
        // No text provider of its own: the platform's sender (MOCKED until the platform has one).
        await this.sms.send({ to: m.recipient, text, kind: `notify:${m.event}`, tenantId }).catch(failed);
        return { providerId: null };
      }
      case "telegram": {
        const acct = await this.channels.account(tx, tenantId, "telegram");
        if (acct?.cfg.channel !== "telegram") throw new SendFailure("Telegram isn't connected (Settings → Channels)", false);
        const html = telegramEscape(m.body) + (m.link ? `\n\n${telegramEscape(m.link)}` : "");
        return telegramSend(f, acct.cfg.botToken, m.recipient, html).catch(failed);
      }
      case "viber": {
        const acct = await this.channels.account(tx, tenantId, "viber");
        if (acct?.cfg.channel !== "viber") throw new SendFailure("Viber isn't connected (Settings → Channels)", false);
        const salon = (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } })).name;
        return viberSend(f, acct.cfg.authToken, m.recipient, m.link ? `${m.body}\n${m.link}` : m.body, salon).catch(failed);
      }
      case "whatsapp": {
        // The salon's own number (Embedded Signup). An approved template works any time; free text only in the 24 hours
        // after the client last wrote (Meta refuses it otherwise, and says so).
        // Phase 18E: through Meta (the salon's number) or through the salon's own Twilio account.
        const acct = await this.wa.sender(tenantId);
        if (!acct) throw new SendFailure("WhatsApp isn't connected (Settings → Channels)", false);
        // Phase 16: the plan's monthly WhatsApp conversations, when it limits them.
        if (!(await planRoomNow(tx, tenantId, "whatsapp")).ok) throw new SendFailure("Not sent: this month's WhatsApp conversations on the salon's plan are used up (Settings → Billing)", false);
        const raw = m.payload as (Partial<WaPayload> & Partial<WaInteractivePayload>) | null;
        if (acct.provider === "twilio") return this.sendTwilioWhatsApp(tx, tenantId, acct.cfg, m, raw);
        const to = { phoneNumberId: acct.phoneNumberId, accessToken: acct.accessToken };
        // A list or a Flow (the menu, booking): free-form, so inside the 24 hours only (review log #60).
        if (raw?.interactive) return waSendInteractive(f, to, { to: m.recipient, interactive: raw.interactive }).catch(failed);
        const p = raw as WaPayload | null;
        if (!p?.template) return waSendText(f, to, { to: m.recipient, body: m.link ? `${m.body}\n${m.link}` : m.body, previewUrl: Boolean(m.link) }).catch(failed);
        const components: TemplateComponent[] = [];
        // The e-bill's PDF (review log #58): Meta downloads it from the link.
        if (p.document) components.push({ type: "header", parameters: [{ type: "document", document: { link: p.document.link, filename: p.document.filename } }] });
        if (p.params.length) components.push({ type: "body", parameters: p.params.map((text) => ({ type: "text", text })) });
        p.buttons.forEach((payload, i) => components.push({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload }] }));
        // The link button comes after the quick replies (review log #65): its URL's last part, percent-encoded.
        if (p.link) components.push({ type: "button", sub_type: "url", index: String(p.buttons.length), parameters: [{ type: "text", text: encodeURIComponent(p.link) }] });
        return waSendTemplate(f, to, { to: m.recipient, name: p.template, locale: p.language, components }).catch(failed);
      }
      default:
        throw new SendFailure(`Messages can't go by ${m.channel}`, false);
    }
  }

  /**
   * WhatsApp through the salon's Twilio account (Phase 18E). Inside the 24 hours after the client last wrote, the words
   * go as free text (a template's too: the same words, no template needed). Outside them, an event's Content template
   * (its SID in the payload, its variables {{1}}, {{2}}… in order). A list or a Flow (Meta's interactive messages) isn't sent through Twilio: its words go as free text.
   * Status callbacks come back to the salon's hook and move the log like Meta's statuses.
   */
  private async sendTwilioWhatsApp(
    tx: Tx,
    tenantId: string,
    cfg: WaTwilioConfig,
    m: { recipient: string; body: string; link: string | null },
    raw: (Partial<WaPayload> & Partial<WaInteractivePayload>) | null,
  ): Promise<{ providerId: string | null }> {
    const failed = (err: unknown): never => {
      if (err instanceof ChannelError) throw new SendFailure(err.message, err.retryable);
      throw new SendFailure(err instanceof Error ? err.message : String(err), true);
    };
    const f = this.channels.fetch;
    const statusCallback = waTwilioHookUrl(this.env.API_PUBLIC_URL, tenantId);
    const text = m.link ? `${m.body}\n${m.link}` : m.body;
    const p = raw?.interactive ? null : (raw as WaPayload | null);
    // Free text (a reply, the bot's answer, a test): sent as is; outside the 24 hours WhatsApp refuses it and Twilio's
    // status callback says so (error 63016), as Meta's webhook does.
    if (!p?.template || (await waWindowOpen(tx, tenantId, m.recipient))) return twilioSendWhatsApp(f, cfg, { to: m.recipient, body: text, statusCallback }).catch(failed);
    // A Meta template name (written before the salon moved to Twilio) can't go through Twilio.
    if (!/^HX[0-9a-fA-F]{32}$/.test(p.template)) throw new SendFailure("Not sent: this message names a Meta template, and WhatsApp now goes through Twilio", false);
    const contentVariables = Object.fromEntries(p.params.map((v, i) => [String(i + 1), v]));
    return twilioSendWhatsApp(f, cfg, { to: m.recipient, contentSid: p.template, contentVariables, statusCallback }).catch(failed);
  }

  /**
   * One try at a message still waiting (or failed, when sent again by hand): under a row lock, so two workers never send
   * it twice. Returns what happened, or null when there was nothing to do.
   *
   * Texts and chat messages are sent inside the row's transaction (their providers answer within 10 seconds). An email
   * is not (review of Phase 18B): a salon's SMTP server can be slow, and a send that outlived the transaction would
   * leave the row queued to be sent again. So an email is claimed instead: the row is marked as being sent (status
   * queued, provider_id "sending:<token>") and committed, the email goes with no transaction open, and what happened is
   * recorded in a fresh one. A claimed row is never sent again: another job (or resume() after a restart) waits for
   * the claim, and once it is older than SEND_LEASE_MS (the process stopped between sending and recording) the message
   * ends failed as "may or may not have arrived", like an ambiguous delivery, and can be sent again by hand.
   */
  async attempt(tenantId: string, id: string, opts: { byHand?: boolean; once?: boolean } = {}): Promise<Outcome | null> {
    const byHand = opts.byHand ?? false;
    const first = await withTenant(
      this.prisma,
      tenantId,
      async (tx): Promise<{ done: Recorded } | { claim: Claim } | { wait: number } | null> => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM notification_log WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
            AND status = ${byHand ? "failed" : "queued"}::"MessageStatus" FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return null;
        const m = await tx.notificationLog.findUniqueOrThrow({ where: { id } });
        if (claimOf(m.providerId)) {
          const age = Date.now() - m.updatedAt.getTime();
          if (age < SEND_LEASE_MS) return { wait: SEND_LEASE_MS - age + 1_000 };
          this.log.warn(`message ${id} (${m.event}) was being sent when it was last seen, with no outcome recorded: not sent again`);
          return { done: await this.record(tx, tenantId, m, { status: "failed", error: UNRECORDED_SEND, providerId: null }, null, m.attempts) };
        }
        const tries = m.attempts + 1;
        let o: Outcome;
        let retryIn: number | null = null;
        let held = false;
        try {
          // Phase 16 review (item 12): a read-only or suspended salon sends nothing to its clients, decided by the
          // message's audience rather than its client id (a call link to a caller not on file yet has none). The team's
          // own notices still go; billing and sign-in emails don't come through here.
          // Phase 17 QA: a deleted salon (waiting for its purge) sends nothing at all; the message ends, not retried.
          const salon = await tx.tenant.findUnique({ where: { id: tenantId }, select: { deletedAt: true } });
          if (!salon || salon.deletedAt) {
            this.log.log(`message ${id} (${m.event}) not sent: the salon was deleted`);
            throw new SendFailure("Not sent: the salon was deleted", false);
          }
          if (clientFacing(m.event, m.clientId)) {
            const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true } });
            if (t && (t.status === "read_only" || t.status === "suspended")) {
              this.log.log(`message ${id} (${m.event}) not sent: the salon is ${t.status} (subscription)`);
              throw new SendFailure(`Not sent: the salon's subscription is ${t.status === "suspended" ? "suspended" : "read-only"}`, false);
            }
          }
          // Marketing waits in the queue; the client may have unsubscribed since it was written. Asked again at send.
          if (isMarketingEvent(m.event)) {
            const ok = m.clientId ? await this.consent.canMarket(tx, tenantId, m.clientId, m.channel as MarketingChannel) : { ok: false as const, reason: "Marketing goes to clients only" };
            if (!ok.ok) throw new SendFailure(`Not sent: ${ok.reason}`, false);
            // WhatsApp marketing also needs the client's WhatsApp opt-in, which Meta requires (review log #70).
            if (m.channel === "whatsapp" && m.clientId) {
              const c = await tx.client.findFirst({ where: { tenantId, id: m.clientId }, select: { optInWhatsapp: true } });
              if (!c?.optInWhatsapp) throw new SendFailure("Not sent: The client hasn't opted in to WhatsApp", false);
            }
          }
          // A package or membership notice (review log #67) needs no consent, but stops once the client unsubscribed.
          if (isNoticeEvent(m.event) && m.clientId) {
            const c = await tx.client.findFirst({ where: { tenantId, id: m.clientId }, select: { marketingUnsubscribedAt: true } });
            if (c?.marketingUnsubscribedAt) throw new SendFailure("Not sent: The client unsubscribed", false);
          }
          // Phase 18F: the owner's messaging rules (the main switch, the SMS hours and limits; rules.service.ts).
          const gate = await this.rules.gate(tx, tenantId, { ...m, toClient: clientFacing(m.event, m.clientId) });
          if (gate.act === "skip") throw new SendFailure(gate.reason, false);
          if (gate.act === "defer") {
            // Waiting for the hours is not a try: it is decided again then.
            held = true;
            retryIn = Math.max(0, gate.until.getTime() - Date.now());
            o = { status: "queued", error: gate.reason, providerId: null };
          } else if (m.channel === "email") {
            // Claimed and committed; sent after the transaction (see above). A row sent by hand leaves 'failed', so a
            // second press of "send again" finds nothing to send.
            const mail = await this.emailOf(tx, tenantId, m);
            const token = `${SENDING}${randomUUID()}`;
            await tx.notificationLog.update({ where: { id }, data: { status: "queued", providerId: token, attempts: tries, nextAttemptAt: null } });
            return { claim: { token, mail, tries, release: gate.release, m } };
          } else {
            const r = await this.send(tx, tenantId, m).catch(async (err: unknown) => {
              await gate.release();
              throw err;
            });
            o = { status: "sent", error: null, providerId: r.providerId };
          }
        } catch (err) {
          const f = err instanceof SendFailure ? err : new SendFailure(String(err), true);
          // By hand: one try now, then the automatic ones if they're left.
          if (f.retryable && !opts.once && tries < MAX_TRIES) retryIn = RETRY_AFTER_MS[tries - 1] ?? null;
          o = { status: retryIn !== null ? "queued" : "failed", error: f.message.slice(0, 500), providerId: null };
        }
        return { done: await this.record(tx, tenantId, m, o, retryIn, held ? m.attempts : tries) };
      },
      { timeout: 30_000 },
    );
    if (!first) return null;
    if ("wait" in first) {
      // Another job is sending it now (or was, and stopped): asked again when its claim runs out.
      await this.kick(tenantId, id, first.wait);
      return null;
    }
    const out = "claim" in first ? await this.sendClaimed(tenantId, id, first.claim, opts) : first.done;
    if (!out) return null;
    if (out.retryIn !== null) await this.kick(tenantId, id, out.retryIn);
    this.realtime.toTenant(tenantId, "notifications.log", { id, status: out.o.status });
    if (out.campaignId) this.realtime.toTenant(tenantId, "campaigns.changed", { id: out.campaignId });
    if (out.conversationId) this.realtime.toTenant(tenantId, "inbox.message", { conversationId: out.conversationId });
    if (out.o.status === "failed") await this.failed({ tenantId, id, event: out.m.event, channel: out.m.channel, dedupeKey: out.m.dedupeKey });
    return out.o;
  }

  /** A claimed email: sent with no transaction open, then its outcome recorded in a fresh one (while the claim is still its). */
  private async sendClaimed(tenantId: string, id: string, c: Claim, opts: { once?: boolean }): Promise<Recorded | null> {
    let o: Outcome;
    let retryIn: number | null = null;
    try {
      await this.deliverEmail(tenantId, c.m, c.mail);
      o = { status: "sent", error: null, providerId: null };
    } catch (err) {
      await c.release();
      const f = err instanceof SendFailure ? err : new SendFailure(String(err), true);
      if (f.retryable && !opts.once && c.tries < MAX_TRIES) retryIn = RETRY_AFTER_MS[c.tries - 1] ?? null;
      o = { status: retryIn !== null ? "queued" : "failed", error: f.message.slice(0, 500), providerId: null };
    }
    return withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM notification_log WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid AND provider_id = ${c.token} FOR UPDATE`;
        if (!rows.length) {
          // Its claim ran out and was settled meanwhile (failed, "may or may not have arrived"): left as it is.
          this.log.warn(`message ${id}: its outcome (${o.status}) came after its claim ran out; not recorded`);
          return null;
        }
        const m = await tx.notificationLog.findUniqueOrThrow({ where: { id } });
        return this.record(tx, tenantId, m, o, retryIn, c.tries);
      },
      { timeout: 30_000 },
    );
  }

  /** Writes a try's outcome on its row (and on its campaign recipient or Inbox reply), inside the row's transaction. */
  private async record(tx: Tx, tenantId: string, m: LogRow, o: Outcome, retryIn: number | null, attempts: number): Promise<Recorded> {
    const id = m.id;
    // Our "sent" save never moves a status Meta already reported (delivered / read) back, nor replaces a sent_at
    // already set (the earlier one stays; Phase 15 review: Meta's webhook can beat this save).
    const ahead = o.status === "sent" && (m.status === "delivered" || m.status === "read");
    await tx.notificationLog.update({
      where: { id },
      data: {
        status: ahead ? m.status : o.status,
        error: o.error,
        providerId: o.providerId,
        attempts,
        ...(o.status === "sent" ? { sentAt: m.sentAt ?? new Date() } : {}),
        nextAttemptAt: retryIn !== null ? new Date(Date.now() + retryIn) : null,
      },
    });
    // A campaign's recipient follows its message (review log #47).
    const c = m.event === CAMPAIGN_EVENT ? campaignOfKey(m.dedupeKey) : null;
    if (c)
      await tx.campaignRecipient.updateMany({
        where: { tenantId, campaignId: c.campaignId, clientId: c.clientId },
        data: { status: o.status, ...(o.status === "sent" ? { sentAt: new Date() } : {}) },
      });
    // An Inbox reply's message follows its message in the log (review log #49).
    const replyId = replyOfKey(m.dedupeKey);
    const reply = replyId ? await tx.message.findFirst({ where: { tenantId, id: replyId }, select: { conversationId: true } }) : null;
    // Forward only, as the webhook: a reply Meta already marked delivered / read keeps that tick.
    if (reply) {
      const cur = await tx.message.findFirst({ where: { tenantId, id: replyId! }, select: { status: true } });
      const keep = o.status === "sent" && (cur?.status === "delivered" || cur?.status === "read");
      await tx.message.update({ where: { id: replyId! }, data: { status: keep ? cur!.status : o.status, error: o.error, providerMessageId: o.providerId } });
    }
    return { o, retryIn, campaignId: c?.campaignId ?? null, conversationId: reply?.conversationId ?? null, m };
  }

  /** Called back (once committed) for every message that ends failed, e.g. the e-bill's email fallback (acceptance #17). */
  onFailed(fn: FailedListener) {
    this.failedListeners.push(fn);
  }

  /** A message ended failed: here after its last try, or from the provider's later status (WhatsApp's webhook). */
  async failed(m: FailedMessage) {
    for (const fn of this.failedListeners) await fn(m).catch((err: unknown) => this.log.warn(`after failed message ${m.id}: ${String(err)}`));
  }

  /**
   * POST /channels/sms/test (Settings → Channels): a test text through the salon's Twilio number or MSG91, sent now and once, and
   * kept in the log like any other message (so a failed one can be sent again from there).
   */
  async testText(a: TenantAuth, to: string) {
    const salon = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await this.channels.account(tx, a.tenantId, "sms");
        if (acct?.cfg.channel !== "sms") throw new ConflictException({ code: "NOT_CONNECTED", message: "Connect a text provider first" });
        return (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true } })).name;
      },
      { userId: a.userId },
    );
    const id = await withTenant(
      this.prisma,
      a.tenantId,
      (tx) =>
        this.add(tx, a.tenantId, {
          event: "channel_test",
          channel: "sms",
          recipient: to,
          dedupeKey: `channel_test:${randomUUID()}`,
          body: `${salon}: this test shows texts to your clients will come from this number.`,
        }),
      { userId: a.userId },
    );
    const o = id ? await this.attempt(a.tenantId, id, { once: true }) : null;
    if (o?.status !== "sent") {
      const message = `The text wasn't sent: ${o?.error ?? "the provider didn't answer"}`;
      throw new BadRequestException({ code: "CHANNEL_SEND_FAILED", message, fields: { to: [message] } });
    }
    return { sent: true, providerId: o.providerId, id };
  }

  /**
   * POST /whatsapp/twilio/test (Phase 18E): a test WhatsApp message through the salon's Twilio account, sent now and
   * once, kept in the log like any other. Free text: WhatsApp delivers it only when the number wrote to the sender in
   * the last 24 hours (or the sender is Twilio's sandbox); Twilio's status callback says when it didn't.
   */
  async testWhatsApp(a: TenantAuth, to: string) {
    const salon = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        if (!(await this.channels.waTwilio(tx, a.tenantId))) throw new ConflictException({ code: "NOT_CONNECTED", message: "Connect WhatsApp through Twilio first" });
        return (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true } })).name;
      },
      { userId: a.userId },
    );
    const id = await withTenant(
      this.prisma,
      a.tenantId,
      (tx) =>
        this.add(tx, a.tenantId, {
          event: "channel_test",
          channel: "whatsapp",
          recipient: to,
          dedupeKey: `channel_test:${randomUUID()}`,
          body: `${salon}: this test shows WhatsApp messages to your clients will come from this sender.`,
        }),
      { userId: a.userId },
    );
    const o = id ? await this.attempt(a.tenantId, id, { once: true }) : null;
    if (o?.status !== "sent") {
      const message = `The WhatsApp message wasn't sent: ${o?.error ?? "Twilio didn't answer"}`;
      throw new BadRequestException({ code: "CHANNEL_SEND_FAILED", message, fields: { to: [message] } });
    }
    return { sent: true, providerId: o.providerId, id };
  }

  /* ---------------- the log screen ---------------- */

  private view(r: Prisma.NotificationLogGetPayload<{ include: { client: { select: { id: true; firstName: true; lastName: true } } } }>) {
    return {
      id: r.id,
      event: r.event,
      channel: r.channel,
      recipient: r.recipient,
      client: r.client ? { id: r.client.id, name: [r.client.firstName, r.client.lastName].filter(Boolean).join(" ") } : null,
      subject: r.subject,
      body: r.body,
      status: r.status,
      error: r.error,
      attempts: r.attempts,
      nextAttemptAt: r.nextAttemptAt?.toISOString() ?? null,
      sentAt: r.sentAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  }

  /** GET /messaging/log: newest first, 50 a page, by status, channel, or recipient / text. */
  list(a: TenantAuth, f: { status?: MessageStatus; channel?: Channel; q?: string; before?: string }) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const q = f.q?.trim();
        const rows = await tx.notificationLog.findMany({
          where: {
            tenantId: a.tenantId,
            ...(f.status ? { status: f.status } : {}),
            ...(f.channel ? { channel: f.channel } : {}),
            ...(q ? { OR: [{ recipient: { contains: q, mode: "insensitive" } }, { body: { contains: q, mode: "insensitive" } }, { event: { contains: q, mode: "insensitive" } }] } : {}),
            ...(f.before ? { createdAt: { lt: new Date(f.before) } } : {}),
          },
          include: { client: { select: { id: true, firstName: true, lastName: true } } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: PAGE + 1,
        });
        const page = rows.slice(0, PAGE);
        const counts = await tx.notificationLog.groupBy({ by: ["status"], where: { tenantId: a.tenantId }, _count: true });
        return {
          data: page.map((r) => this.view(r)),
          next: rows.length > PAGE ? page[page.length - 1]!.createdAt.toISOString() : null,
          counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
        };
      },
      { userId: a.userId },
    );
  }

  /** POST /messaging/log/:id/retry: a failed message, sent again as it was. */
  async retry(a: TenantAuth, id: string) {
    const row = await withTenant(this.prisma, a.tenantId, (tx) => tx.notificationLog.findFirst({ where: { id, tenantId: a.tenantId } }), { userId: a.userId });
    if (!row) throw new NotFoundException({ code: "NOT_FOUND", message: "Message not found" });
    if (row.status !== "failed") throw new BadRequestException({ code: "NOT_FAILED", message: "Only a failed message can be sent again" });
    await withTenant(
      this.prisma,
      a.tenantId,
      (tx) => this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "notification.retry", entity: "notification_log", entityId: id, ip: a.ip, diff: { event: row.event, channel: row.channel } }),
      { userId: a.userId },
    );
    await this.attempt(a.tenantId, id, { byHand: true });
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => this.view(await tx.notificationLog.findUniqueOrThrow({ where: { id }, include: { client: { select: { id: true, firstName: true, lastName: true } } } })),
      { userId: a.userId },
    );
  }
}

/**
 * Messages that reach clients or the public (held while the salon is read-only or suspended; review item 12): every
 * template event whose audience is "client", marketing, anything written for a client, and the messages without a
 * template that go to clients or to a number typed in (an inbox reply, a payment link, the channel's test text).
 * Team-audience events (new_booking, low_stock, daily_summary, staff_schedule…) still go.
 */
const CLIENT_FACING_UNTEMPLATED = new Set(["inbox_reply", "payment_link", "channel_test", CAMPAIGN_EVENT]);
export function clientFacing(event: string, clientId: string | null): boolean {
  const def = (MESSAGE_EVENTS as Record<string, { audience: "client" | "team" }>)[event];
  if (def) return def.audience === "client"; // a team notice about a client (new_booking) still goes to the team
  return clientId !== null || isMarketingEvent(event) || CLIENT_FACING_UNTEMPLATED.has(event);
}
