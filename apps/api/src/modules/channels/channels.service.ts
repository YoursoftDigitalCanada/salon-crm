// A salon's own messaging channels (PLAN.md §2I "Per-tenant credentials", §5.9 channel_accounts; review log #40).
// Settings → Channels connects a Telegram bot, a Viber bot or the salon's Twilio account: the token is checked with
// the provider, the bot's webhook is pointed at us, and the keys are kept encrypted (never shown again, never in the
// audit log). Sending through them comes with the notification log; the webhooks here only let genuine calls in.
import { createHmac } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import {
  ChannelError,
  type Fetch,
  telegramBotInfo,
  telegramSetWebhook,
  telegramWebhookSecret,
  twilioSendSms,
  verifyTelegramWebhook,
  verifyViberSignature,
  viberBotInfo,
  viberSetWebhook,
} from "@salon/channels";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type ChannelConnectInput, OWN_CHANNELS, type OwnChannel } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { fakeChannels } from "./fake";

/** What is kept (encrypted) for each channel: the keys, and what the provider told us about the bot. */
export type ChannelConfig =
  | { channel: "telegram"; botToken: string; username: string }
  | { channel: "viber"; authToken: string; name: string; uri: string }
  | { channel: "sms"; provider: "twilio"; accountSid: string; authToken: string; from: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAMES: Record<OwnChannel, string> = { telegram: "Telegram", viber: "Viber", sms: "Twilio" };

/** The global fetch, with a time limit (a provider that doesn't answer in 10 s counts as down). */
const liveFetch: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });

@Injectable()
export class ChannelsService {
  private readonly log = new Logger("Channels");
  /** How we reach the providers: the real APIs, or the local stand-in (CHANNELS_MODE=fake). */
  readonly fetch: Fetch;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) redis: Redis,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {
    this.fetch = env.CHANNELS_MODE === "fake" ? fakeChannels(redis) : liveFetch;
  }

  get fake() {
    return this.env.CHANNELS_MODE === "fake";
  }

  /** The key Telegram webhook secrets are made from: our encryption key, used for this purpose only. */
  private get telegramKey() {
    return createHmac("sha256", this.env.ENCRYPTION_KEY).update("telegram-webhook").digest("hex");
  }

  webhookUrl(channel: "telegram" | "viber", tenantId: string) {
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/hooks/${channel}/${tenantId}`;
  }

  /** The salon's connected account for a channel, with its keys, or null. */
  async account(tx: Tx, tenantId: string, channel: OwnChannel): Promise<{ id: string; cfg: ChannelConfig; updatedAt: Date } | null> {
    const row = await tx.channelAccount.findFirst({ where: { tenantId, channel, status: "connected", deletedAt: null } });
    if (!row?.configEnc) return null;
    return { id: row.id, cfg: JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as ChannelConfig, updatedAt: row.updatedAt };
  }

  private describe(channel: OwnChannel, a: Awaited<ReturnType<ChannelsService["account"]>>) {
    let hint: string | null = null;
    if (a?.cfg.channel === "telegram") hint = `@${a.cfg.username}`;
    if (a?.cfg.channel === "viber") hint = a.cfg.name;
    if (a?.cfg.channel === "sms") hint = a.cfg.from;
    return { channel, connected: Boolean(a), hint, connectedAt: a ? a.updatedAt.toISOString() : null };
  }

  /** GET /channels */
  async list(a: TenantAuth) {
    const accounts = await withTenant(this.prisma, a.tenantId, (tx) => Promise.all(OWN_CHANNELS.map((c) => this.account(tx, a.tenantId, c))), { userId: a.userId });
    return { fake: this.fake, data: OWN_CHANNELS.map((c, i) => this.describe(c, accounts[i]!)) };
  }

  private rejected(channel: OwnChannel, err: unknown): never {
    this.log.warn(`${channel} check failed: ${String(err)}`);
    if (err instanceof ChannelError && err.retryable)
      throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: `${NAMES[channel]} didn't answer. Try again in a minute.` });
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `${NAMES[channel]} didn't accept this token. Check it and try again.` });
  }

  /** Checks the token with the provider: the bot's name, or nothing to check (Twilio: the test text checks it). */
  private async check(d: ChannelConnectInput): Promise<ChannelConfig> {
    try {
      if (d.channel === "telegram") return { ...d, username: (await telegramBotInfo(this.fetch, d.botToken)).username };
      if (d.channel === "viber") return { ...d, ...(await viberBotInfo(this.fetch, d.authToken)) };
      return d;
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
        message: `${NAMES[d.channel]} accepted the token but couldn't reach this server (${err instanceof Error ? err.message : "no answer"}). Try again.`,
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

  /** POST /channels/sms/test: one text through the salon's Twilio account, to check the keys and the number. */
  async testSms(a: TenantAuth, to: string) {
    const { acct, salon } = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => ({
        acct: await this.account(tx, a.tenantId, "sms"),
        salon: (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true } })).name,
      }),
      { userId: a.userId },
    );
    if (acct?.cfg.channel !== "sms") throw new ConflictException({ code: "NOT_CONNECTED", message: "Connect Twilio first" });
    try {
      const r = await twilioSendSms(this.fetch, acct.cfg, { to, body: `${salon}: this test shows texts to your clients will come from this number.` });
      return { sent: true, providerId: r.providerId };
    } catch (err) {
      const message = err instanceof ChannelError ? err.message : "Twilio didn't answer";
      throw new BadRequestException({ code: "CHANNEL_SEND_FAILED", message: `The text wasn't sent: ${message}`, fields: { to: [`The text wasn't sent: ${message}`] } });
    }
  }

  /* ---------------- webhooks: only genuine calls get in ---------------- */

  /** POST /hooks/telegram/:tenantId: the secret Telegram sends back must be this salon's. */
  async telegramHook(tenantId: string, secretHeader: string | undefined) {
    if (!UUID.test(tenantId) || !verifyTelegramWebhook(this.telegramKey, tenantId, secretHeader)) throw new UnauthorizedException();
    // Messages from clients reach the Inbox (next step); until then they are acknowledged and dropped.
    return { ok: true };
  }

  /** POST /hooks/viber/:tenantId: signed with the salon's bot token, over the exact bytes received. */
  async viberHook(tenantId: string, raw: Buffer | undefined, signature: string | undefined) {
    if (!UUID.test(tenantId) || !raw) throw new UnauthorizedException();
    const acct = await withTenant(this.prisma, tenantId, (tx) => this.account(tx, tenantId, "viber"));
    if (acct?.cfg.channel !== "viber" || !verifyViberSignature(acct.cfg.authToken, raw, signature)) throw new UnauthorizedException();
    return { ok: true };
  }
}
