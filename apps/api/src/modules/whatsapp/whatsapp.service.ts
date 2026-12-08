// A salon's own WhatsApp number, connected through Meta's Embedded Signup (Phase 11; PLAN.md §2I, review log #54).
// The page opens Meta's popup with the platform's app and configuration; the salon creates or picks its WhatsApp
// Business account and number there. The page sends us the code and ids it got back; we exchange the code for the
// salon's business token, subscribe our app to the account's webhooks, register the number (with a new 6-digit
// two-step PIN) and read its display number. The token and PIN are kept encrypted, never shown or audited.
// Meta's webhooks come to one URL for every salon; the salon is found by the number's id (`wa_accounts`).
import { randomInt } from "node:crypto";
import { waDailyLimit } from "@salon/domain";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { ChannelError } from "@salon/channels";
import { type PrismaClient, tenantByWaPhoneId, tenantsByWabaId, withTenant } from "@salon/db";
import type { WaAccountView, WaSignupInput } from "@salon/shared";
import {
  GRAPH_VERSION,
  type MetaApp,
  waExchangeCode,
  waNewPin,
  waNumberHealth,
  type WaQualityEvent,
  waParseWebhook,
  waPhoneNumbers,
  waRegisterNumber,
  waSubscribeApp,
  waVerifyChallenge,
  waVerifySignature,
  type WaIncoming,
  type WaStatus,
  type WaTemplateEvent,
  waDownloadMedia,
} from "@salon/whatsapp";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { ChannelsService } from "../channels/channels.service";
import { FAKE_WA, type FakeWaSignup } from "../channels/fake";

/** What `access_token_enc` holds, encrypted: the business token and the number's two-step PIN. */
export interface WaSecrets {
  token: string;
  pin: string;
}

/** The stand-in's Meta app (CHANNELS_MODE=fake): no account needed. */
const FAKE_APP = { appId: "100000000000001", appSecret: "fake-meta-app-secret-for-tests", configId: "200000000000002", verifyToken: "fake-whatsapp-verify-token" };

/** A limit as a number of people a day; null: no limit. */
const limitOf = (tier: string | null) => (Number.isFinite(waDailyLimit(tier)) ? waDailyLimit(tier) : null);

@Injectable()
export class WhatsAppService {
  private readonly log = new Logger("WhatsApp");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly channels: ChannelsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  /** The platform's Meta app, or null when it isn't set up (then WhatsApp can't be connected). */
  get app(): (MetaApp & { configId: string; verifyToken: string }) | null {
    if (this.channels.fake) return FAKE_APP;
    const { META_APP_ID: appId, META_APP_SECRET: appSecret, META_ES_CONFIG_ID: configId, WHATSAPP_VERIFY_TOKEN: verifyToken } = this.env;
    return appId && appSecret && configId && verifyToken ? { appId, appSecret, configId, verifyToken } : null;
  }

  /** GET /whatsapp/account */
  async view(a: TenantAuth): Promise<WaAccountView> {
    const app = this.app;
    const row = await withTenant(this.prisma, a.tenantId, (tx) => tx.waAccount.findFirst({ where: { tenantId: a.tenantId, status: "connected", deletedAt: null } }), {
      userId: a.userId,
    });
    return {
      available: Boolean(app),
      fake: this.channels.fake,
      signup: app ? { appId: app.appId, configId: app.configId, graphVersion: GRAPH_VERSION } : null,
      account: row
        ? {
            wabaId: row.wabaId,
            phoneNumberId: row.phoneNumberId,
            displayNumber: row.displayNumber,
            qualityRating: row.qualityRating,
            messagingLimit: row.messagingTier,
            dailyLimit: limitOf(row.messagingTier),
            connectedAt: row.updatedAt.toISOString(),
          }
        : null,
    };
  }

  private refused(step: string, err: unknown): never {
    this.log.warn(`signup ${step} failed: ${String(err)}`);
    if (err instanceof ChannelError && err.retryable)
      throw new BadRequestException({ code: "CHANNEL_UNREACHABLE", message: "WhatsApp didn't answer. Try connecting again in a minute." });
    // The code lives 5 minutes and works once: Meta says so with error 100.
    if (step === "exchange" && err instanceof ChannelError && err.code === "100")
      throw new BadRequestException({ code: "WA_SIGNUP_EXPIRED", message: "The WhatsApp sign-up has expired. Connect again." });
    const why = err instanceof Error ? err.message : "no answer";
    throw new BadRequestException({ code: "CHANNEL_REJECTED", message: `WhatsApp didn't accept the connection: ${why}` });
  }

  /** POST /whatsapp/embedded-signup */
  async connect(a: TenantAuth, d: WaSignupInput): Promise<WaAccountView> {
    const app = this.app;
    if (!app) throw new BadRequestException({ code: "WA_NOT_SET_UP", message: "WhatsApp isn't set up on this server yet." });
    const f = this.channels.fetch;
    let token: string;
    try {
      token = await waExchangeCode(f, app, d.code);
    } catch (err) {
      this.refused("exchange", err);
    }
    const pin = waNewPin();
    let number;
    try {
      await waSubscribeApp(f, token, d.wabaId);
      number = (await waPhoneNumbers(f, token, d.wabaId)).find((n) => n.id === d.phoneNumberId);
      if (!number) throw new BadRequestException({ code: "WA_NUMBER_NOT_FOUND", message: "That WhatsApp number isn't in the account you connected. Connect again." });
      await waRegisterNumber(f, token, d.phoneNumberId, pin);
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      this.refused("setup", err);
    }
    const secrets = encrypt(this.env.ENCRYPTION_KEY, JSON.stringify({ token, pin } satisfies WaSecrets));
    try {
      await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          const now = new Date();
          // One WhatsApp number per salon: any other one is let go (kept, soft-deleted, so its messages still name it).
          await tx.waAccount.updateMany({
            where: { tenantId: a.tenantId, deletedAt: null, NOT: { phoneNumberId: d.phoneNumberId } },
            data: { status: "disconnected", accessTokenEnc: null, deletedAt: now },
          });
          // A number id is Meta's, unique everywhere: reconnecting the same number brings its row back.
          const data = {
            wabaId: d.wabaId,
            displayNumber: number.displayPhoneNumber,
            accessTokenEnc: secrets,
            qualityRating: number.qualityRating,
            status: "connected",
            connectedVia: "embedded_signup" as const,
            deletedAt: null,
          };
          const same = await tx.waAccount.findFirst({ where: { tenantId: a.tenantId, phoneNumberId: d.phoneNumberId } });
          if (same) await tx.waAccount.update({ where: { id: same.id }, data });
          else await tx.waAccount.create({ data: { tenantId: a.tenantId, phoneNumberId: d.phoneNumberId, ...data } });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "whatsapp.connect",
            entity: "wa_account",
            ip: a.ip,
            // Never the token or PIN.
            diff: { wabaId: d.wabaId, phoneNumberId: d.phoneNumberId, number: number.displayPhoneNumber },
          });
        },
        { userId: a.userId },
      );
    } catch (err) {
      // phone_number_id is unique across salons: another salon has (or had) this number.
      if ((err as { code?: string }).code === "P2002" || /wa_accounts_phone_number_id_key/.test(String(err)))
        throw new ConflictException({ code: "WA_NUMBER_TAKEN", message: "This WhatsApp number is connected to another salon on this platform." });
      throw err;
    }
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    // Its quality and messaging limit, as Meta has them now (review log #70); not answering: read again later.
    await this.health(a.tenantId);
    return this.view(a);
  }

  /** DELETE /whatsapp/account: the keys are dropped; the number stays registered with Meta (the salon can come back). */
  async disconnect(a: TenantAuth): Promise<WaAccountView> {
    const n = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const { count } = await tx.waAccount.updateMany({
          where: { tenantId: a.tenantId, deletedAt: null },
          data: { status: "disconnected", accessTokenEnc: null, deletedAt: new Date() },
        });
        if (count) await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "whatsapp.disconnect", entity: "wa_account", ip: a.ip, diff: {} });
        return count;
      },
      { userId: a.userId },
    );
    if (!n) throw new NotFoundException({ code: "NOT_FOUND", message: "WhatsApp isn't connected" });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /**
   * The number's quality rating and the messaging limit, read from Meta and kept (review log #70): before a WhatsApp
   * campaign goes out, and on "Check with Meta". Meta not answering: what was kept last.
   */
  async health(tenantId: string): Promise<{ qualityRating: string | null; messagingLimit: string | null; dailyLimit: number | null } | null> {
    const acct = await this.account(tenantId);
    if (!acct) return null;
    try {
      const h = await waNumberHealth(this.channels.fetch, acct.accessToken, acct.phoneNumberId);
      await withTenant(this.prisma, tenantId, (tx) =>
        tx.waAccount.update({ where: { id: acct.id }, data: { qualityRating: h.qualityRating, ...(h.messagingLimit ? { messagingTier: h.messagingLimit } : {}) } }),
      );
    } catch (err) {
      this.log.warn(`WhatsApp health not read for ${tenantId}: ${String(err)}`);
    }
    const row = await withTenant(this.prisma, tenantId, (tx) => tx.waAccount.findUniqueOrThrow({ where: { id: acct.id }, select: { qualityRating: true, messagingTier: true } }));
    return { qualityRating: row.qualityRating, messagingLimit: row.messagingTier, dailyLimit: limitOf(row.messagingTier) };
  }

  /** POST /whatsapp/account/check: read the number's quality and limit from Meta now. */
  async check(a: TenantAuth): Promise<WaAccountView> {
    await this.health(a.tenantId);
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    return this.view(a);
  }

  /** Meta's phone_number_quality_update webhook: the portfolio's new limit, for every salon on that account. */
  async onQuality(e: WaQualityEvent) {
    let n = 0;
    for (const tenantId of await tenantsByWabaId(this.prisma, e.wabaId)) {
      const r = await withTenant(this.prisma, tenantId, (tx) => tx.waAccount.updateMany({ where: { tenantId, wabaId: e.wabaId, deletedAt: null }, data: { messagingTier: e.limit } }));
      if (r.count) this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
      n += r.count;
    }
    return n;
  }

  /** The salon's connected number with its keys, for sending (Phase 11 messages). */
  async account(tenantId: string) {
    const row = await withTenant(this.prisma, tenantId, (tx) => tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null } }));
    if (!row?.accessTokenEnc) return null;
    const s = JSON.parse(decrypt(this.env.ENCRYPTION_KEY, row.accessTokenEnc)) as WaSecrets;
    return { id: row.id, wabaId: row.wabaId, phoneNumberId: row.phoneNumberId, displayNumber: row.displayNumber, accessToken: s.token };
  }

  /** A file a client sent the salon's number (a voice note, review log #63): its bytes and type, at most 16 MB. */
  async downloadMedia(tenantId: string, mediaId: string) {
    const acct = await this.account(tenantId);
    if (!acct) throw new Error("WhatsApp isn't connected");
    return waDownloadMedia(this.channels.fetchBytes, acct.accessToken, mediaId, { phoneNumberId: acct.phoneNumberId });
  }

  /** The salon whose number this is (the stand-in's Flow player). */
  tenantOfNumber(phoneNumberId: string) {
    return tenantByWaPhoneId(this.prisma, phoneNumberId);
  }

  /* ---------------- Meta's webhook: one URL for every salon ---------------- */

  /** GET /hooks/whatsapp: Meta's handshake when the app's webhook is set. */
  challenge(query: Record<string, unknown>): string {
    const app = this.app;
    const c = app ? waVerifyChallenge(query, app.verifyToken) : null;
    if (c === null) throw new UnauthorizedException();
    return c;
  }

  /**
   * POST /hooks/whatsapp: signed with the app secret over the exact bytes. Each message or status is routed to the salon
   * whose number it is for; one for a number no salon has (any more) is dropped. Returns what was routed, by salon.
   */
  async hook(raw: Buffer | undefined, signature: string | undefined, body: unknown) {
    const app = this.app;
    if (!app || !raw || !waVerifySignature(app.appSecret, raw, signature)) throw new UnauthorizedException();
    const routed: Array<{ tenantId: string; item: WaIncoming | WaStatus }> = [];
    const templates: WaTemplateEvent[] = [];
    const quality: WaQualityEvent[] = [];
    const tenants = new Map<string, string | null>();
    for (const item of waParseWebhook(body)) {
      if (item.kind === "template") {
        templates.push(item);
        continue;
      }
      if (item.kind === "quality") {
        quality.push(item);
        continue;
      }
      if (!tenants.has(item.phoneNumberId)) tenants.set(item.phoneNumberId, await tenantByWaPhoneId(this.prisma, item.phoneNumberId));
      const tenantId = tenants.get(item.phoneNumberId);
      if (tenantId) routed.push({ tenantId, item });
    }
    return { routed, templates, quality };
  }

  /* ---------------- the local stand-in's popup (CHANNELS_MODE=fake) ---------------- */

  /** POST /dev/whatsapp/signup: what Meta's popup would hand back, for a new test number. */
  async devSignup(displayNumber?: string, verifiedName?: string) {
    const n = randomInt(100_000_000, 999_999_999);
    const s: FakeWaSignup = {
      code: `AQBfake${randomInt(1e9, 9e9)}${randomInt(1e9, 9e9)}`,
      wabaId: `10${n}`,
      phoneNumberId: `20${n}`,
      displayNumber: displayNumber ?? `+1 555-${String(n).slice(0, 3)}-${String(n).slice(3, 7)}`,
      verifiedName: verifiedName ?? "Test salon",
    };
    await this.redis.set(FAKE_WA + s.code, JSON.stringify(s), "EX", 300);
    return s;
  }
}
