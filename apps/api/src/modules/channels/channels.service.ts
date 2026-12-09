// A salon's own messaging channels (PLAN.md §2I "Per-tenant credentials", §5.9 channel_accounts; review log #40).
// Settings → Channels connects a Telegram bot, a Viber bot or the salon's Twilio account: the token is checked with
// the provider, the bot's webhook is pointed at us, and the keys are kept encrypted (never shown again, never in the
// audit log). Sending through them comes with the notification log; the webhooks here only let genuine calls in.
import { createHmac } from "node:crypto";
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import {
  ChannelError,
  type Fetch,
  telegramBotInfo,
  telegramSetWebhook,
  telegramWebhookSecret,
  verifyTelegramWebhook,
  verifyTwilioSignature,
  verifyViberSignature,
  viberBotInfo,
  viberSetWebhook,
} from "@salon/channels";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type ChannelConnectInput, OWN_CHANNELS, type OwnChannel, type WaTwilioContentItem } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import type { BytesFetch, MediaFetch } from "@salon/whatsapp";
import { fakeChannels, fakeMediaDownload, fakeMediaUpload } from "./fake";

/** What is kept (encrypted) for each channel: the keys, and what the provider told us about the bot. */
export type ChannelConfig =
  | { channel: "telegram"; botToken: string; username: string }
  | { channel: "viber"; authToken: string; name: string; uri: string }
  | { channel: "sms"; provider: "twilio"; accountSid: string; authToken: string; from: string }
  | { channel: "sms"; provider: "msg91"; authKey: string; templateId: string };

/**
 * WhatsApp through the salon's own Twilio account (Phase 18E; channel_accounts, channel whatsapp): the keys, the
 * WhatsApp sender, and the salon's choices for it (AI replies, each event's Content template), in the one encrypted config.
 */
export interface WaTwilioConfig {
  channel: "whatsapp";
  provider: "twilio";
  accountSid: string;
  authToken: string;
  /** A number enabled for WhatsApp in Twilio (E.164) or a Messaging Service SID (MG…). */
  from: string;
  aiReplies?: boolean;
  content?: Record<string, WaTwilioContentItem>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAMES: Record<OwnChannel, string> = { telegram: "Telegram", viber: "Viber", sms: "Twilio" };
/** Who a channel's errors are about: for texts, the salon's provider. */
const nameOf = (channel: OwnChannel, provider?: string) => (channel === "sms" && provider === "msg91" ? "MSG91" : NAMES[channel]);

/** The global fetch, with a time limit (a provider that doesn't answer in 10 s counts as down); the caller's own signal (a shutdown) still applies. */
const liveFetch: Fetch = (url, init) => fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
/** The same for uploads (bytes in the body): a minute, files take longer. */
const liveBytesFetch: BytesFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
const liveMediaFetch: MediaFetch = (url, init) => fetch(url, { ...init, body: init?.body as NonNullable<Parameters<typeof fetch>[1]>["body"], signal: AbortSignal.timeout(60_000) });

@Injectable()
export class ChannelsService {
  private readonly log = new Logger("Channels");
  /** How we reach the providers: the real APIs, or the local stand-in (CHANNELS_MODE=fake). */
  readonly fetch: Fetch;
  /** For uploads to Meta (a template's example PDF, review log #58). */
  readonly fetchMedia: MediaFetch;
  /** Downloads (a client's WhatsApp voice note, review log #63). */
  readonly fetchBytes: BytesFetch;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) redis: Redis,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {
    this.fetch = env.CHANNELS_MODE === "fake" ? fakeChannels(redis) : liveFetch;
    this.fetchMedia = env.CHANNELS_MODE === "fake" ? fakeMediaUpload(redis) : liveMediaFetch;
    this.fetchBytes = env.CHANNELS_MODE === "fake" ? fakeMediaDownload(redis) : liveBytesFetch;
  }

  get fake() {
    return this.env.CHANNELS_MODE === "fake";
  }

  /** The key Telegram webhook secrets are made from: our encryption key, used for this purpose only. */
  private get telegramKey() {
    return createHmac("sha256", this.env.ENCRYPTION_KEY).update("telegram-webhook").digest("hex");
  }

  webhookUrl(channel: "telegram" | "viber" | "sms", tenantId: string) {
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/hooks/${channel}/${tenantId}`;
  }

  /** The salon's connected account for a channel, with its keys, or null. */
  async account(tx: Tx, tenantId: string, channel: OwnChannel): Promise<{ id: string; cfg: ChannelConfig; updatedAt: Date } | null> {
    const row = await tx.channelAccount.findFirst({ where: { tenantId, channel, status: "connected", deletedAt: null } });
    if (!row?.configEnc) return null;
    return { id: row.id, cfg: JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as ChannelConfig, updatedAt: row.updatedAt };
  }

  /** The salon's WhatsApp-through-Twilio account with its keys, or null (Phase 18E). */
  async waTwilio(tx: Tx, tenantId: string): Promise<{ id: string; cfg: WaTwilioConfig; updatedAt: Date } | null> {
    const row = await tx.channelAccount.findFirst({ where: { tenantId, channel: "whatsapp", status: "connected", deletedAt: null } });
    if (!row?.configEnc) return null;
    const cfg = JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as WaTwilioConfig;
    return cfg.provider === "twilio" ? { id: row.id, cfg, updatedAt: row.updatedAt } : null;
  }

  /**
   * Changes the salon's WhatsApp-through-Twilio settings (AI replies, Content templates), kept encrypted with its keys.
   * Null when it isn't connected. The connected row is locked first (FOR UPDATE), so a disconnect or a new connect at
   * the same moment either goes first (this then finds nothing connected) or waits for this change: the keys are never
   * written back onto a row a disconnect let go, and two changes at once don't undo each other. The write itself is
   * kept to a row still connected.
   */
  async updateWaTwilio(tx: Tx, tenantId: string, change: (cfg: WaTwilioConfig) => WaTwilioConfig): Promise<WaTwilioConfig | null> {
    await tx.$queryRaw`
      SELECT id FROM channel_accounts WHERE tenant_id = ${tenantId}::uuid AND channel = 'whatsapp' AND status = 'connected' AND deleted_at IS NULL FOR UPDATE`;
    const cur = await this.waTwilio(tx, tenantId);
    if (!cur) return null;
    const cfg = change(structuredClone(cur.cfg));
    const { count } = await tx.channelAccount.updateMany({
      where: { tenantId, id: cur.id, status: "connected", deletedAt: null },
      data: { configEnc: encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(cfg)) },
    });
    return count === 1 ? cfg : null;
  }

  private describe(channel: OwnChannel, a: Awaited<ReturnType<ChannelsService["account"]>>) {
    let hint: string | null = null;
    if (a?.cfg.channel === "telegram") hint = `@${a.cfg.username}`;
    if (a?.cfg.channel === "viber") hint = a.cfg.name;
    if (a?.cfg.channel === "sms") hint = a.cfg.provider === "twilio" ? a.cfg.from : `MSG91 · ${a.cfg.templateId}`;
    return { channel, connected: Boolean(a), hint, provider: a?.cfg.channel === "sms" ? a.cfg.provider : null, connectedAt: a ? a.updatedAt.toISOString() : null };
  }

  /**
   * Where Twilio sends the salon's incoming texts: set by hand on the number in Twilio (the bots' are set for them).
   * MSG91 texts are one-way here (its reference has no incoming-text callback we use), so none.
   */
  private inbound(channel: OwnChannel, tenantId: string, a: Awaited<ReturnType<ChannelsService["account"]>>) {
    return channel === "sms" && !(a?.cfg.channel === "sms" && a.cfg.provider === "msg91") ? this.webhookUrl("sms", tenantId) : null;
  }

  /** GET /channels */
  async list(a: TenantAuth) {
    const accounts = await withTenant(this.prisma, a.tenantId, (tx) => Promise.all(OWN_CHANNELS.map((c) => this.account(tx, a.tenantId, c))), { userId: a.userId });
    return { fake: this.fake, data: OWN_CHANNELS.map((c, i) => ({ ...this.describe(c, accounts[i]!), inboundUrl: this.inbound(c, a.tenantId, accounts[i]!) })) };
  }

  private rejected(channel: OwnChannel, err: unknown, provider?: string): never {
    this.log.warn(`${channel} check failed: ${String(err)}`);
    if (err instanceof ChannelError && err.retryable)
      throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: `${nameOf(channel, provider)} didn't answer. Try again in a minute.` });
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `${nameOf(channel, provider)} didn't accept this token. Check it and try again.` });
  }

  /** Checks the token with the provider: the bot's name, or nothing to check (texts: the test text checks the keys). */
  private async check(d: ChannelConnectInput): Promise<ChannelConfig> {
    try {
      if (d.channel === "telegram") return { ...d, username: (await telegramBotInfo(this.fetch, d.botToken)).username };
      if (d.channel === "viber") return { ...d, ...(await viberBotInfo(this.fetch, d.authToken)) };
      // The schema has checked that the provider's own fields, and only those, are there.
      if (d.provider === "msg91") return { channel: "sms", provider: "msg91", authKey: d.authKey!, templateId: d.templateId! };
      return { channel: "sms", provider: "twilio", accountSid: d.accountSid!, authToken: d.authToken!, from: d.from! };
    } catch (err) {
      this.rejected(d.channel, err);
    }
  }

  private async save(a: TenantAuth, cfg: ChannelConfig, action: string) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // The old account (if any) is kept, soft-deleted, so its messages still name it.
        await tx.channelAccount.updateMany({
          where: { tenantId: a.tenantId, channel: cfg.channel, deletedAt: null },
          data: { status: "disconnected", configEnc: null, deletedAt: new Date() },
        });
        await tx.channelAccount.create({
          data: { tenantId: a.tenantId, channel: cfg.channel, status: "connected", configEnc: encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(cfg)) },
        });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action,
          entity: "channel_account",
          ip: a.ip,
          // Never the keys.
          diff: { channel: cfg.channel, account: this.describe(cfg.channel, { id: "", cfg, updatedAt: new Date() }).hint },
        });
      },
      { userId: a.userId },
    );
  }

  /**
   * PUT /channels/:channel: check the token, keep it, and point the bot's webhook at us. Viber calls the webhook while it
   * is being set, so the account is saved first and taken back if the webhook can't be set.
   */
  async connect(a: TenantAuth, d: ChannelConnectInput) {
    const cfg = await this.check(d);
    const before = await withTenant(this.prisma, a.tenantId, (tx) => this.account(tx, a.tenantId, d.channel), { userId: a.userId });
    await this.save(a, cfg, "channels.connect");
    try {
      if (cfg.channel === "telegram")
        await telegramSetWebhook(this.fetch, cfg.botToken, this.webhookUrl("telegram", a.tenantId), telegramWebhookSecret(this.telegramKey, a.tenantId));
      if (cfg.channel === "viber") await viberSetWebhook(this.fetch, cfg.authToken, this.webhookUrl("viber", a.tenantId));
    } catch (err) {
      // Put back what was there.
      if (before) await this.save(a, before.cfg, "channels.connect_undone");
      else await this.remove(a, d.channel, "channels.connect_undone");
      this.log.warn(`${d.channel} webhook not set for ${a.tenantId}: ${String(err)}`);
      throw new BadRequestException({
        code: "CHANNEL_WEBHOOK_FAILED",
        message: `${nameOf(d.channel)} accepted the token but couldn't reach this server (${err instanceof Error ? err.message : "no answer"}). Try again.`,
      });
    }
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.list(a);
  }

  private async remove(a: TenantAuth, channel: OwnChannel, action: string) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const { count } = await tx.channelAccount.updateMany({
          where: { tenantId: a.tenantId, channel, deletedAt: null },
          data: { status: "disconnected", configEnc: null, deletedAt: new Date() },
        });
        if (count) await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action, entity: "channel_account", ip: a.ip, diff: { channel } });
        return count;
      },
      { userId: a.userId },
    );
  }

  /** DELETE /channels/:channel. The keys are dropped; messages already sent stay. */
  async disconnect(a: TenantAuth, channel: OwnChannel) {
    if (!(await this.remove(a, channel, "channels.disconnect")))
      throw new NotFoundException({ code: "NOT_FOUND", message: `${NAMES[channel]} isn't connected` });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.list(a);
  }

  /* ---------------- webhooks: only genuine calls get in ---------------- */

  /** POST /hooks/telegram/:tenantId: the secret Telegram sends back must be this salon's. */
  async telegramHook(tenantId: string, secretHeader: string | undefined) {
    if (!UUID.test(tenantId) || !verifyTelegramWebhook(this.telegramKey, tenantId, secretHeader)) throw new UnauthorizedException();
    // Only while the bot is connected: one disconnected keeps no conversations.
    return Boolean(await withTenant(this.prisma, tenantId, (tx) => this.account(tx, tenantId, "telegram")));
  }

  /** POST /hooks/viber/:tenantId: signed with the salon's bot token, over the exact bytes received. */
  async viberHook(tenantId: string, raw: Buffer | undefined, signature: string | undefined) {
    if (!UUID.test(tenantId) || !raw) throw new UnauthorizedException();
    const acct = await withTenant(this.prisma, tenantId, (tx) => this.account(tx, tenantId, "viber"));
    if (acct?.cfg.channel !== "viber" || !verifyViberSignature(acct.cfg.authToken, raw, signature)) throw new UnauthorizedException();
    return true;
  }

  /**
   * POST /hooks/sms/:tenantId: Twilio's signature, keyed by the salon's auth token, over this URL and the form fields
   * (the URL must be the one set on the number, so it is the API's public URL).
   */
  async smsHook(tenantId: string, params: Record<string, string | string[] | undefined>, signature: string | undefined) {
    if (!UUID.test(tenantId)) throw new UnauthorizedException();
    const acct = await withTenant(this.prisma, tenantId, (tx) => this.account(tx, tenantId, "sms"));
    if (acct?.cfg.channel !== "sms" || acct.cfg.provider !== "twilio" || !verifyTwilioSignature(acct.cfg.authToken, this.webhookUrl("sms", tenantId), params, signature)) throw new UnauthorizedException();
    return true;
  }
}
