// WhatsApp through the salon's own Twilio account (Phase 18E). Instead of Meta (WhatsAppService, Embedded Signup), a
// salon may send and receive WhatsApp through its Twilio account: the Account SID and Auth Token (or the ones its texts
// already use, which stay on the server), and the WhatsApp sender, a number enabled for WhatsApp in Twilio or a
// Messaging Service. The keys are checked with Twilio when saved (the account, and the Messaging Service when the
// sender is one; a number is checked by the test message, as Twilio's own WhatsApp senders aren't read here) and kept
// encrypted in channel_accounts (channel whatsapp, provider twilio), never shown again or audited. One provider at a
// time: connecting Twilio is refused while a Meta number is connected, and the other way round.
//
// Outside the 24 hours, WhatsApp delivers only approved templates: the owner maps each event to a Content template
// (its SID, and which of the event's words fills {{1}}, {{2}}…). Twilio posts incoming messages and our messages'
// statuses to POST /api/v1/hooks/whatsapp-twilio/:tenantId, signed with the salon's auth token over that exact URL.
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { ChannelError, twilioFetchAccount, twilioFetchMessagingService, verifyTwilioSignature } from "@salon/channels";
import { type PrismaClient, withTenant } from "@salon/db";
import { MESSAGE_EVENT_KEYS, MESSAGE_EVENTS, type MessageEvent } from "@salon/domain";
import type { WaTwilioConnectInput, WaTwilioContentInput, WaTwilioView } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { ChannelsService, type WaTwilioConfig } from "../channels/channels.service";
import { waConnection, waTwilioHookUrl } from "./wa-provider";
import { WhatsAppService } from "./whatsapp.service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The Account SID as shown: its start and last four (never the auth token). */
const masked = (sid: string) => `${sid.slice(0, 2)}…${sid.slice(-4)}`;
const invalid = (field: string, message: string, code = "VALIDATION_ERROR") => new BadRequestException({ code, message, fields: { [field]: [message] } });

@Injectable()
export class WaTwilioService {
  private readonly log = new Logger("WaTwilio");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly channels: ChannelsService,
    private readonly wa: WhatsAppService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  hookUrl(tenantId: string) {
    return waTwilioHookUrl(this.env.API_PUBLIC_URL, tenantId);
  }

  /** GET /whatsapp/twilio */
  async view(a: TenantAuth): Promise<WaTwilioView> {
    const { tw, sms, c } = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => ({ tw: await this.channels.waTwilio(tx, a.tenantId), sms: await this.channels.account(tx, a.tenantId, "sms"), c: await waConnection(tx, a.tenantId) }),
      { userId: a.userId },
    );
    return {
      fake: this.channels.fake,
      connected: Boolean(tw),
      account: tw ? masked(tw.cfg.accountSid) : null,
      from: tw?.cfg.from ?? null,
      connectedAt: tw?.updatedAt.toISOString() ?? null,
      inboundUrl: this.hookUrl(a.tenantId),
      smsTwilio: sms?.cfg.channel === "sms" && sms.cfg.provider === "twilio",
      metaConnected: c?.provider === "meta",
      content: tw?.cfg.content ?? {},
      events: MESSAGE_EVENT_KEYS.map((event) => ({ event, audience: MESSAGE_EVENTS[event].audience, words: [...MESSAGE_EVENTS[event].vars] })),
    };
  }

  /** Twilio's answer as the form's error: keys refused, Twilio down, or the sender not on the account. */
  private refused(err: unknown, field: "accountSid" | "from"): never {
    this.log.warn(`Twilio WhatsApp check failed: ${String(err)}`);
    if (err instanceof ChannelError && err.retryable) throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: "Twilio didn't answer. Try again in a minute." });
    if (field === "from") throw invalid("from", "Twilio has no Messaging Service with this SID on the account.", "CHANNEL_REJECTED");
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: "Twilio didn't accept these keys. Check the Account SID and Auth Token.", fields: { authToken: ["Twilio didn't accept these keys. Check the Account SID and Auth Token."] } });
  }

  /** PUT /whatsapp/twilio: check the keys and the sender with Twilio, keep them (encrypted), and use Twilio for WhatsApp. */
  async connect(a: TenantAuth, d: WaTwilioConnectInput): Promise<WaTwilioView> {
    // Refused early while Meta is connected (and again under the lock when saving).
    await withTenant(this.prisma, a.tenantId, (tx) => this.wa.refuseOtherProvider(tx, a.tenantId, "twilio"), { userId: a.userId });
    let keys: { accountSid: string; authToken: string };
    if (d.reuseSms) {
      // The texts' Twilio account: its keys never leave the server.
      const sms = await withTenant(this.prisma, a.tenantId, (tx) => this.channels.account(tx, a.tenantId, "sms"), { userId: a.userId });
      if (sms?.cfg.channel !== "sms" || sms.cfg.provider !== "twilio") throw invalid("reuseSms", "The salon's texts don't go through a Twilio account. Enter the keys instead.");
      keys = { accountSid: sms.cfg.accountSid, authToken: sms.cfg.authToken };
    } else keys = { accountSid: d.accountSid!, authToken: d.authToken! };
    try {
      const acct = await twilioFetchAccount(this.channels.fetch, keys);
      if (acct.status !== "active") throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `This Twilio account is ${acct.status}.`, fields: { accountSid: [`This Twilio account is ${acct.status}.`] } });
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      this.refused(err, "accountSid");
    }
    if (d.from.startsWith("MG"))
      try {
        await twilioFetchMessagingService(this.channels.fetch, keys, d.from);
      } catch (err) {
        this.refused(err, "from");
      }
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.wa.refuseOtherProvider(tx, a.tenantId, "twilio");
        // A new sender or new keys keep the salon's choices (AI replies, Content templates).
        const before = await this.channels.waTwilio(tx, a.tenantId);
        const cfg: WaTwilioConfig = { channel: "whatsapp", provider: "twilio", ...keys, from: d.from, aiReplies: before?.cfg.aiReplies ?? false, content: before?.cfg.content ?? {} };
        // The old account (if any) is kept, soft-deleted, so its messages still name it.
        await tx.channelAccount.updateMany({ where: { tenantId: a.tenantId, channel: "whatsapp", deletedAt: null }, data: { status: "disconnected", configEnc: null, deletedAt: new Date() } });
        await tx.channelAccount.create({ data: { tenantId: a.tenantId, channel: "whatsapp", status: "connected", configEnc: encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(cfg)) } });
        // Never the keys.
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.twilio.connect", entity: "channel_account", ip: a.ip, diff: { provider: "twilio", account: masked(keys.accountSid), from: d.from, ...(d.reuseSms ? { reusedSms: true } : {}) } });
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /** DELETE /whatsapp/twilio: the keys are dropped; messages already sent stay. Meta can then be connected. */
  async disconnect(a: TenantAuth): Promise<WaTwilioView> {
    const n = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const { count } = await tx.channelAccount.updateMany({ where: { tenantId: a.tenantId, channel: "whatsapp", deletedAt: null }, data: { status: "disconnected", configEnc: null, deletedAt: new Date() } });
        if (count) await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.twilio.disconnect", entity: "channel_account", ip: a.ip, diff: { provider: "twilio" } });
        return count;
      },
      { userId: a.userId },
    );
    if (!n) throw new NotFoundException({ code: "NOT_FOUND", message: "WhatsApp through Twilio isn't connected" });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /** PUT /whatsapp/twilio/content: each event's Content template; an event left out has none (its messages go another way). */
  async saveContent(a: TenantAuth, d: WaTwilioContentInput): Promise<WaTwilioView> {
    for (const [event, item] of Object.entries(d.content)) {
      if (!(MESSAGE_EVENT_KEYS as string[]).includes(event)) throw invalid(`content.${event}`, "No such message");
      const words: readonly string[] = MESSAGE_EVENTS[event as MessageEvent].vars;
      const bad = item.variables.find((w) => !words.includes(w));
      if (bad) throw invalid(`content.${event}`, `"${bad}" isn't one of this message's words (${words.join(", ")})`);
    }
    const saved = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const cfg = await this.channels.updateWaTwilio(tx, a.tenantId, (c) => ({ ...c, content: d.content }));
        if (cfg) await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.twilio.content", entity: "channel_account", ip: a.ip, diff: { events: Object.keys(d.content).sort() } });
        return cfg;
      },
      { userId: a.userId },
    );
    if (!saved) throw new BadRequestException({ code: "WA_NOT_CONNECTED", message: "Connect WhatsApp through Twilio first." });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /**
   * POST /hooks/whatsapp-twilio/:tenantId: Twilio's signature, keyed by this salon's auth token, over this URL and the
   * form fields (as the texts' hook). Returns the account's SID (for its media URLs).
   */
  async verify(tenantId: string, params: Record<string, string | string[] | undefined>, signature: string | undefined): Promise<string> {
    if (!UUID.test(tenantId)) throw new UnauthorizedException();
    const tw = await withTenant(this.prisma, tenantId, (tx) => this.channels.waTwilio(tx, tenantId));
    if (!tw || !verifyTwilioSignature(tw.cfg.authToken, this.hookUrl(tenantId), params, signature)) throw new UnauthorizedException();
    return tw.cfg.accountSid;
  }
}
