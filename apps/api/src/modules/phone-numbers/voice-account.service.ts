// A salon's own Twilio account for AI phone calls (Phase 18A). Until now every call went through the platform's Twilio
// account (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN in the voice service and the worker); a salon can now connect its
// own in Settings → Channels and add its own Twilio numbers, and the platform's account stays the fallback for the
// numbers it holds. Kept as the other channels are (ChannelsService): a channel_accounts row, channel `voice`, its keys
// encrypted with ENCRYPTION_KEY (never shown again, never in the audit log or the logs). The keys are checked with
// Twilio when saved (its Account resource), and a number is checked to be in that account (IncomingPhoneNumbers) before
// it is added. CHANNELS_MODE=fake answers as Twilio does (channels/fake.ts).
//
// Decisions (Phase 18A): disconnecting the account, or replacing it with another Twilio account, is refused while the
// salon still has numbers it added from it (their calls could no longer be checked or answered): the owner removes
// them first. Replacing the keys of the same account (a new Auth Token) is allowed. A number is in one salon only
// (phone_numbers.e164 is unique across salons): one already connected elsewhere is refused without saying where.
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { ChannelError, type Fetch, TWILIO_AUTH_FAILED, twilioFetchAccount, twilioFindIncomingNumber, twilioStartCall } from "@salon/channels";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { outboundCallbackUrl, TEST_CALL_STATUS_PATH, TEST_CALL_TWIML_PATH, type VoiceConnectInput } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { fakeChannels } from "../channels/fake";

/** What is kept (encrypted) for the salon's calls: the account's keys. */
export interface VoiceConfig {
  channel: "voice";
  provider: "twilio";
  accountSid: string;
  authToken: string;
  /** The account's name in Twilio, for the settings page. */
  friendlyName: string | null;
}

const liveFetch: Fetch = (url, init) => fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });

/** An Account SID as the page shows it: enough to recognise, not the whole of it. */
export const maskSid = (sid: string) => `${sid.slice(0, 2)}…${sid.slice(-4)}`;

const fieldError = (field: string, message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { [field]: [message] } });

@Injectable()
export class VoiceAccountService {
  private readonly log = new Logger("VoiceAccount");
  /** How we reach Twilio: the real API, or the local stand-in (CHANNELS_MODE=fake). */
  readonly fetch: Fetch;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) redis: Redis,
    private readonly audit: AuditService,
  ) {
    this.fetch = env.CHANNELS_MODE === "fake" ? fakeChannels(redis) : liveFetch;
  }

  /** Where Twilio must send a call to one of the salon's numbers ("A call comes in", Webhook, HTTP POST): the voice service. */
  get webhookUrl(): string {
    return `${this.env.VOICE_PUBLIC_URL.replace(/\/$/, "")}/api/v1/twilio/incoming`;
  }

  /** The salon's connected account for calls, with its keys, or null. */
  async account(tx: Tx, tenantId: string): Promise<{ id: string; cfg: VoiceConfig; updatedAt: Date } | null> {
    const row = await tx.channelAccount.findFirst({ where: { tenantId, channel: "voice", status: "connected", deletedAt: null } });
    if (!row?.configEnc) return null;
    return { id: row.id, cfg: JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as VoiceConfig, updatedAt: row.updatedAt };
  }

  /** The keys of the Twilio account the salon's texts go through, if texts go through Twilio. */
  private async smsTwilio(tx: Tx, tenantId: string): Promise<{ accountSid: string; authToken: string } | null> {
    const row = await tx.channelAccount.findFirst({ where: { tenantId, channel: "sms", status: "connected", deletedAt: null } });
    if (!row?.configEnc) return null;
    const cfg = JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.configEnc)) as { provider?: string; accountSid?: string; authToken?: string };
    return cfg.provider === "twilio" && cfg.accountSid && cfg.authToken ? { accountSid: cfg.accountSid, authToken: cfg.authToken } : null;
  }

  /** The salon's numbers added from its own account (not deleted). */
  private ownNumbers(tx: Tx, tenantId: string) {
    return tx.phoneNumber.findMany({
      where: { tenantId, deletedAt: null, ownAccount: true },
      orderBy: { createdAt: "asc" },
      select: { id: true, e164: true, mode: true, status: true, createdAt: true, agent: { select: { id: true, name: true, deletedAt: true } } },
    });
  }

  /** GET /channels/voice: the account (never its token), whether the texting account can be used, and the salon's own numbers. */
  async state(a: TenantAuth) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const acct = await this.account(tx, a.tenantId);
        const sms = await this.smsTwilio(tx, a.tenantId);
        const numbers = await this.ownNumbers(tx, a.tenantId);
        // The test call rings the signed-in person: their profile phone, when it is a full international number.
        const phone = (await tx.user.findUnique({ where: { id: a.userId }, select: { phone: true } }))?.phone ?? null;
        return {
          fake: this.env.CHANNELS_MODE === "fake",
          connected: Boolean(acct),
          account: acct ? maskSid(acct.cfg.accountSid) : null,
          name: acct?.cfg.friendlyName ?? null,
          connectedAt: acct ? acct.updatedAt.toISOString() : null,
          /** Texts go through Twilio: its account can be used for calls too. */
          canReuseSms: Boolean(sms),
          /** The account for calls is the texting one. */
          sameAsSms: Boolean(acct && sms && sms.accountSid === acct.cfg.accountSid),
          webhookUrl: this.webhookUrl,
          /** The test call's default "to": the signed-in person's phone from their profile, if it is E.164. */
          myPhone: phone && /^\+[1-9]\d{6,14}$/.test(phone) ? phone : null,
          numbers: numbers.map((n) => ({ id: n.id, e164: n.e164, mode: n.mode, status: n.status, createdAt: n.createdAt.toISOString(), agent: n.agent && !n.agent.deletedAt ? { id: n.agent.id, name: n.agent.name } : null })),
        };
      },
      { userId: a.userId },
    );
  }

  /** Twilio's refusal as the settings page shows it. Never the keys. */
  private rejected(err: unknown, reuse: boolean): never {
    this.log.warn(`voice account check failed: ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof ChannelError && err.code === TWILIO_AUTH_FAILED) {
      const message = reuse
        ? "Twilio didn't accept your texting account's keys. Connect texts again, or paste the keys here."
        : "Twilio didn't accept these keys. Check the Account SID and Auth Token (Twilio Console → Account info) and try again.";
      throw reuse ? new BadRequestException({ code: "VALIDATION_ERROR", message }) : fieldError("authToken", message);
    }
    if (err instanceof ChannelError && err.retryable) throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: "Twilio didn't answer. Try again in a minute." });
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: "Twilio didn't accept this account. Check the keys and try again." });
  }

  /** PUT /channels/voice: check the keys with Twilio, then keep them. */
  async connect(a: TenantAuth, d: VoiceConnectInput) {
    const reuse = d.reuseSms === true;
    const keys = reuse ? await withTenant(this.prisma, a.tenantId, (tx) => this.smsTwilio(tx, a.tenantId), { userId: a.userId }) : { accountSid: d.accountSid!, authToken: d.authToken! };
    if (!keys) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Texts don't go through Twilio yet: connect Twilio for texts first, or paste the keys here." });
    let info: Awaited<ReturnType<typeof twilioFetchAccount>>;
    try {
      info = await twilioFetchAccount(this.fetch, keys);
    } catch (err) {
      this.rejected(err, reuse);
    }
    if (info.status !== "active")
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: `This Twilio account is ${info.status}: calls can't go through it. Reactivate it in Twilio, or use another account.` });
    const cfg: VoiceConfig = { channel: "voice", provider: "twilio", accountSid: keys.accountSid, authToken: keys.authToken, friendlyName: info.friendlyName };
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // One change at a time per salon (a number being added checks the account under the same lock).
        await this.lock(tx, a.tenantId);
        const before = await this.account(tx, a.tenantId);
        if (before && before.cfg.accountSid !== cfg.accountSid && (await this.ownNumbers(tx, a.tenantId)).length)
          throw new ConflictException({
            code: "VOICE_NUMBERS_IN_USE",
            message: "Your numbers are in the Twilio account connected now. Remove them first, then connect the other account.",
          });
        // The old account (if any) is kept, soft-deleted, without its keys.
        await tx.channelAccount.updateMany({ where: { tenantId: a.tenantId, channel: "voice", deletedAt: null }, data: { status: "disconnected", configEnc: null, deletedAt: new Date() } });
        await tx.channelAccount.create({ data: { tenantId: a.tenantId, channel: "voice", status: "connected", configEnc: encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(cfg)) } });
        // Never the keys.
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "channels.connect", entity: "channel_account", ip: a.ip, diff: { channel: "voice", account: maskSid(cfg.accountSid), reusedSms: reuse } });
      },
      { userId: a.userId },
    );
    return this.state(a);
  }

  /** DELETE /channels/voice. Refused while the salon has numbers from the account (see the decisions above). */
  async disconnect(a: TenantAuth) {
    await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.lock(tx, a.tenantId);
        if ((await this.ownNumbers(tx, a.tenantId)).length)
          throw new ConflictException({
            code: "VOICE_NUMBERS_IN_USE",
            message: "Remove your phone numbers first: calls to them come through this Twilio account and couldn't be answered without it.",
          });
        const { count } = await tx.channelAccount.updateMany({ where: { tenantId: a.tenantId, channel: "voice", deletedAt: null }, data: { status: "disconnected", configEnc: null, deletedAt: new Date() } });
        if (!count) throw new NotFoundException({ code: "NOT_FOUND", message: "Twilio isn't connected for calls" });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "channels.disconnect", entity: "channel_account", ip: a.ip, diff: { channel: "voice" } });
      },
      { userId: a.userId },
    );
    return this.state(a);
  }

  /** The salon's voice account settings and its numbers change one at a time (a transaction lock per salon). */
  async lock(tx: Tx, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`voice.account:${tenantId}`}, 0))`;
  }

  /**
   * For POST /phone-numbers, before its transaction (Twilio is asked outside any transaction): the salon's account, and
   * the number's sid in it. No account: refused (the number couldn't be checked or answered). Not in the account:
   * refused, saying so. The caller saves the number only if the account is still this one (accountSid).
   */
  async numberInAccount(a: TenantAuth, e164: string): Promise<{ accountSid: string; providerSid: string }> {
    const acct = await withTenant(this.prisma, a.tenantId, (tx) => this.account(tx, a.tenantId), { userId: a.userId });
    if (!acct)
      throw new BadRequestException({ code: "VOICE_NOT_CONNECTED", message: "Connect your Twilio account for calls first (Settings → Channels → Phone calls)." });
    let found: Awaited<ReturnType<typeof twilioFindIncomingNumber>>;
    try {
      found = await twilioFindIncomingNumber(this.fetch, acct.cfg, e164);
    } catch (err) {
      this.log.warn(`number check failed: ${err instanceof Error ? err.message : String(err)}`);
      if (err instanceof ChannelError && err.code === TWILIO_AUTH_FAILED)
        throw new BadRequestException({ code: "CHANNEL_REJECTED", message: "Twilio no longer accepts the account's keys. Connect the account again with its current Auth Token." });
      if (err instanceof ChannelError && err.retryable) throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: "Twilio didn't answer. Try again in a minute." });
      throw new BadRequestException({ code: "CHANNEL_REJECTED", message: "Twilio couldn't look up this number. Try again." });
    }
    if (!found) throw fieldError("e164", "This number isn't in your Twilio account. Buy or move it there first, or check the number.");
    return { accountSid: acct.cfg.accountSid, providerSid: found.sid };
  }

  /**
   * POST /channels/voice/test-call: the salon's AI receptionist rings the owner's phone from one of the salon's own
   * Twilio numbers, through the salon's own account. The least new code (Phase 18A decision): the API saves the call (an
   * outbound Twilio call with no outbound_calls row, which only this makes) and asks Twilio to place it
   * (twilioStartCall, as the worker's voice.dial does); Twilio then asks the voice service for the call's TwiML
   * (TEST_CALL_TWIML_PATH), which starts the AI on a media stream as for any call, and tells it how the call went
   * (TEST_CALL_STATUS_PATH). The worker's dialer isn't used: its rows are for clients, its calling hours and consent rules
   * are about clients. 3 per 10 minutes per salon, counted once the request is valid, before Twilio is asked. Audited.
   */
  async testCall(a: TenantAuth, d: { to: string; numberId: string }, rateLimit: () => Promise<void>) {
    const prep = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // The number first: another salon's is not found, whatever this salon has connected.
        const n = await tx.phoneNumber.findFirst({
          where: { tenantId: a.tenantId, id: d.numberId, deletedAt: null },
          select: { id: true, e164: true, ownAccount: true, status: true, provider: true, agent: { select: { id: true, status: true, deletedAt: true } } },
        });
        if (!n) throw new NotFoundException({ code: "NOT_FOUND", message: "Phone number not found" });
        const acct = await this.account(tx, a.tenantId);
        if (!acct) throw new BadRequestException({ code: "VOICE_NOT_CONNECTED", message: "Connect your Twilio account for calls first." });
        if (!n.ownAccount || n.provider !== "twilio") throw fieldError("numberId", "Test calls go out from one of the numbers you added from your own Twilio account");
        if (n.status !== "active") throw fieldError("numberId", "This number isn't active");
        if (!n.agent || n.agent.deletedAt || n.agent.status !== "live") throw fieldError("numberId", "This number has no live receptionist to answer: pick one on the AI → Numbers page");
        if ((await tx.phoneNumber.count({ where: { tenantId: a.tenantId, e164: d.to, deletedAt: null } })) > 0) throw fieldError("to", "Use your own phone, not one of the salon's numbers");
        return { acct: acct.cfg, from: n.e164, numberId: n.id, agentId: n.agent.id };
      },
      { userId: a.userId },
    );
    await rateLimit();
    const call = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const c = await tx.call.create({
          data: { tenantId: a.tenantId, agentId: prep.agentId, phoneNumberId: prep.numberId, ownAccount: true, direction: "outbound", fromE164: prep.from, toE164: d.to, provider: "twilio", status: "ringing", startedAt: new Date() },
          select: { id: true },
        });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "voice.test_call", entity: "call", entityId: c.id, ip: a.ip, diff: { from: prep.from, to: d.to } });
        return c;
      },
      { userId: a.userId },
    );
    const url = (path: string) => outboundCallbackUrl(this.env.VOICE_PUBLIC_URL, path, a.tenantId, call.id);
    try {
      const r = await twilioStartCall(this.fetch, prep.acct, { to: d.to, from: prep.from, url: url(TEST_CALL_TWIML_PATH), statusCallback: url(TEST_CALL_STATUS_PATH) });
      await withTenant(this.prisma, a.tenantId, (tx) => tx.call.updateMany({ where: { id: call.id, providerCallSid: null }, data: { providerCallSid: r.sid } }), { userId: a.userId });
      return { callId: call.id, from: prep.from, to: d.to, status: "calling" as const };
    } catch (err) {
      // Twilio's own words (its message and error code; never our keys).
      const why = err instanceof ChannelError ? err.message : "no answer from Twilio";
      this.log.warn(`test call ${call.id} not placed: ${why}`);
      await withTenant(this.prisma, a.tenantId, (tx) => tx.call.updateMany({ where: { id: call.id, status: "ringing" }, data: { status: "failed", endReason: `failed: ${why}`.slice(0, 200), endedAt: new Date() } }), { userId: a.userId });
      throw new BadRequestException({ code: err instanceof ChannelError && err.retryable ? "CHANNEL_UNREACHABLE" : "CHANNEL_REJECTED", message: `Twilio didn't place the call: ${why}` });
    }
  }

  /** Inside the save's transaction (after lock): the salon's account is still the one the number was found in. */
  async stillAccount(tx: Tx, tenantId: string, accountSid: string): Promise<void> {
    if ((await this.account(tx, tenantId))?.cfg.accountSid !== accountSid)
      throw new ConflictException({ code: "VOICE_ACCOUNT_CHANGED", message: "Your Twilio account for calls changed meanwhile. Try again." });
  }
}
