// A salon's own WhatsApp number, connected through Meta's Embedded Signup (Phase 11; PLAN.md §2I, review log #54).
// The page opens Meta's popup with the platform's app and configuration; the salon creates or picks its WhatsApp
// Business account and number there. The page sends us the code and ids it got back; we exchange the code for the
// salon's business token, subscribe our app to the account's webhooks, register the number (with a new 6-digit
// two-step PIN) and read its display number. The token and PIN are kept encrypted, never shown or audited.
// Meta's webhooks come to one URL for every salon; the salon is found by the number's id (`wa_accounts`).
//
// Coexistence (review log #73): a salon that uses the WhatsApp Business app on its number connects that same number
// (Meta's popup with featureType "whatsapp_business_app_onboarding"). The number is already registered, so it isn't
// registered again (no PIN); the salon keeps using the app. We then ask Meta, once each and within 24 hours, to copy
// the app's contacts and then its chats (smb_app_data); they come by webhook. The salon can only disconnect such a
// number in the app: Meta then sends account_update PARTNER_REMOVED, and the number is let go here as on "Disconnect".
import { randomInt } from "node:crypto";
import { waDailyLimit } from "@salon/domain";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { ChannelError, isTwilioMediaUrl, type TwilioBytesFetch, twilioDownloadMedia } from "@salon/channels";
import { type PrismaClient, tenantByWaPhoneId, tenantsByWabaId, type Tx, withTenant } from "@salon/db";
import type { WaAccountView, WaAppSync, WaProvider, WaSignupInput } from "@salon/shared";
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
  type WaAccountEvent,
  type WaPreferenceEvent,
  type WaEcho,
  type WaHistory,
  type WaContactSync,
  waSyncAppData,
} from "@salon/whatsapp";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { decrypt, encrypt } from "../../common/crypto";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { ChannelsService, type WaTwilioConfig } from "../channels/channels.service";
import { FAKE_WA, type FakeWaSignup } from "../channels/fake";
import { lockWaProvider, waConnection } from "./wa-provider";

/** What `access_token_enc` holds, encrypted: the business token and the number's two-step PIN. */
export interface WaSecrets {
  token: string;
  pin: string;
}

/** The stand-in's Meta app (CHANNELS_MODE=fake): no account needed. */
const FAKE_APP = { appId: "100000000000001", appSecret: "fake-meta-app-secret-for-tests", configId: "200000000000002", verifyToken: "fake-whatsapp-verify-token" };

/** Meta takes the requests to copy the app's contacts and chats within 24 hours of connecting (review log #73). */
const APP_SYNC_MS = 24 * 60 * 60_000;
/** account_update events that end the connection from the WhatsApp Business app. */
const APP_OFFBOARD = new Set(["PARTNER_REMOVED", "ACCOUNT_OFFBOARDED"]);

/** What `wa_accounts.app_sync` holds. */
export interface AppSyncState {
  connectedAt?: string;
  contacts?: { requestId: string | null; at: string | null; error: string | null };
  history?: { requestId: string | null; at: string | null; error: string | null; progress?: number | null; declined?: boolean };
  copied?: { contacts?: number; messages?: number };
}

const step = (x?: { requestId: string | null; at: string | null; error: string | null }) => ({ requestId: x?.requestId ?? null, at: x?.at ?? null, error: x?.error ?? null });

/** The account view's copy from the app. */
export function appSyncView(raw: unknown, coexistence: boolean): WaAppSync | null {
  if (!coexistence) return null;
  const a = (raw ?? {}) as AppSyncState;
  const from = a.connectedAt ? new Date(a.connectedAt).getTime() : Date.now();
  return {
    contacts: step(a.contacts),
    history: { ...step(a.history), progress: a.history?.progress ?? null, declined: a.history?.declined ?? false },
    until: new Date(from + APP_SYNC_MS).toISOString(),
    copied: { contacts: a.copied?.contacts ?? 0, messages: a.copied?.messages ?? 0 },
  };
}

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
    const { row, ended } = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => ({
        row: await tx.waAccount.findFirst({ where: { tenantId: a.tenantId, status: "connected", deletedAt: null } }),
        // The last number the salon disconnected in the WhatsApp Business app, to say so (review log #73).
        ended: await tx.waAccount.findFirst({ where: { tenantId: a.tenantId, deletedAt: { not: null }, disconnectReason: { not: null } }, orderBy: { deletedAt: "desc" }, select: { deletedAt: true, disconnectReason: true } }),
      }),
      { userId: a.userId },
    );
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
            coexistence: row.coexistence,
            appSync: appSyncView(row.appSync, row.coexistence),
          }
        : null,
      appDisconnected: !row && ended?.deletedAt ? { at: ended.deletedAt.toISOString(), reason: ended.disconnectReason === "-" ? null : ended.disconnectReason } : null,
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
    // Phase 18E: one WhatsApp provider per salon; switching from Twilio is explicit (disconnect it first).
    await withTenant(this.prisma, a.tenantId, (tx) => this.refuseOtherProvider(tx, a.tenantId, "meta"), { userId: a.userId });
    const f = this.channels.fetch;
    let token: string;
    try {
      token = await waExchangeCode(f, app, d.code);
    } catch (err) {
      this.refused("exchange", err);
    }
    const coexistence = d.coexistence === true;
    // A number from the WhatsApp Business app is registered already, and keeps its own PIN (review log #73).
    const pin = coexistence ? "" : waNewPin();
    let number;
    try {
      await waSubscribeApp(f, token, d.wabaId);
      const numbers = await waPhoneNumbers(f, token, d.wabaId);
      // Meta's coexistence event names the account only: its number is the one in it.
      number = d.phoneNumberId ? numbers.find((n) => n.id === d.phoneNumberId) : numbers.length === 1 ? numbers[0] : undefined;
      if (!number) throw new BadRequestException({ code: "WA_NUMBER_NOT_FOUND", message: "That WhatsApp number isn't in the account you connected. Connect again." });
      if (!coexistence) await waRegisterNumber(f, token, number.id, pin);
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      this.refused("setup", err);
    }
    const phoneNumberId = number.id;
    const secrets = encrypt(this.env.ENCRYPTION_KEY, JSON.stringify({ token, pin } satisfies WaSecrets));
    try {
      await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          // Phase 18E: checked again under the salon's provider lock (a Twilio connect may have landed meanwhile).
          await this.refuseOtherProvider(tx, a.tenantId, "meta");
          const now = new Date();
          // One WhatsApp number per salon: any other one is let go (kept, soft-deleted, so its messages still name it).
          await tx.waAccount.updateMany({
            where: { tenantId: a.tenantId, deletedAt: null, NOT: { phoneNumberId } },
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
            coexistence,
            // A new connection: a new 24 hours to copy from the app, and no old disconnection to show.
            appSync: (coexistence ? { connectedAt: now.toISOString() } : {}) as object,
            disconnectReason: null,
            deletedAt: null,
          };
          const same = await tx.waAccount.findFirst({ where: { tenantId: a.tenantId, phoneNumberId } });
          if (same) await tx.waAccount.update({ where: { id: same.id }, data });
          else await tx.waAccount.create({ data: { tenantId: a.tenantId, phoneNumberId, ...data } });
          await this.audit.write(tx, {
            tenantId: a.tenantId,
            userId: a.userId,
            action: "whatsapp.connect",
            entity: "wa_account",
            ip: a.ip,
            // Never the token or PIN.
            diff: { wabaId: d.wabaId, phoneNumberId, number: number.displayPhoneNumber, ...(coexistence ? { coexistence } : {}) },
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
    // The app's contacts, then its chats (review log #73); a refusal is kept and can be asked again within 24 hours.
    if (coexistence) await this.appSync(a.tenantId);
    return this.view(a);
  }

  /**
   * Asks Meta to copy the WhatsApp Business app's contacts, then its chats (smb_app_data), each once: a kind already
   * asked is not asked again. Past 24 hours from connecting Meta no longer takes it. Returns the copy's state.
   */
  async appSync(tenantId: string, now = Date.now()): Promise<WaAppSync | null> {
    const acct = await this.account(tenantId);
    const row = acct ? await withTenant(this.prisma, tenantId, (tx) => tx.waAccount.findUniqueOrThrow({ where: { id: acct.id }, select: { coexistence: true, appSync: true } })) : null;
    if (!acct || !row?.coexistence) throw new BadRequestException({ code: "WA_NOT_COEXISTENCE", message: "This WhatsApp number isn't shared with the WhatsApp Business app." });
    const state = (row.appSync ?? {}) as AppSyncState;
    const from = state.connectedAt ? new Date(state.connectedAt).getTime() : now;
    if (now - from > APP_SYNC_MS && !(state.contacts?.requestId && state.history?.requestId))
      throw new BadRequestException({ code: "WA_APP_SYNC_EXPIRED", message: "Chats and contacts can only be copied within 24 hours of connecting. Connect again from the WhatsApp Business app to copy them." });
    // Contacts first, as Meta asks; chats only once contacts were asked.
    for (const kind of ["contacts", "history"] as const) {
      if (state[kind]?.requestId) continue;
      try {
        const requestId = await waSyncAppData(this.channels.fetch, acct.accessToken, acct.phoneNumberId, kind === "contacts" ? "smb_app_state_sync" : "history");
        state[kind] = { ...state[kind], requestId, at: new Date(now).toISOString(), error: null };
      } catch (err) {
        this.log.warn(`WhatsApp app ${kind} copy not asked for ${tenantId}: ${String(err)}`);
        state[kind] = { ...state[kind], requestId: null, at: new Date(now).toISOString(), error: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
        break;
      }
    }
    await this.saveAppSync(tenantId, acct.id, () => state);
    return appSyncView(state, true);
  }

  /** Changes the account's copy state in one go (a webhook's chunk and a request may meet). */
  private async saveAppSync(tenantId: string, accountId: string, change: (s: AppSyncState) => AppSyncState) {
    await withTenant(this.prisma, tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ app_sync: AppSyncState }[]>`SELECT app_sync FROM wa_accounts WHERE id = ${accountId}::uuid FOR UPDATE`;
      const before = rows[0]?.app_sync ?? {};
      const after = change(structuredClone(before));
      // Keep what a webhook set meanwhile (progress, counts) when the change is a request's.
      const merged: AppSyncState = { ...before, ...after, history: after.history ? { ...before.history, ...after.history } : before.history, copied: { ...before.copied, ...after.copied } };
      await tx.waAccount.update({ where: { id: accountId }, data: { appSync: merged as object } });
    });
    this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
  }

  /** A chunk of the app's chats came, or the salon turned chat sharing off: how far the copy got. */
  async onHistoryProgress(tenantId: string, h: WaHistory, messages: number) {
    const acct = await this.account(tenantId);
    if (!acct) return;
    await this.saveAppSync(tenantId, acct.id, (s) => ({
      ...s,
      history: { requestId: s.history?.requestId ?? null, at: s.history?.at ?? null, error: s.history?.error ?? null, progress: h.declined ? (s.history?.progress ?? null) : (h.progress ?? s.history?.progress ?? null), declined: h.declined || (s.history?.declined ?? false) },
      copied: { ...s.copied, messages: (s.copied?.messages ?? 0) + messages },
    }));
  }

  /** Contacts the app's copy added as clients. */
  async onContactsCopied(tenantId: string, added: number) {
    const acct = await this.account(tenantId);
    if (!acct || !added) return;
    await this.saveAppSync(tenantId, acct.id, (s) => ({ ...s, copied: { ...s.copied, contacts: (s.copied?.contacts ?? 0) + added } }));
  }

  /**
   * Meta's account_update for an account (review log #73): the salon disconnected its number in the WhatsApp Business
   * app (PARTNER_REMOVED, with Meta's reason) or Meta offboarded it. The number is let go as on "Disconnect", with the
   * reason kept to show. Other events change nothing. Returns how many salons it ended.
   */
  async onAccount(e: WaAccountEvent) {
    if (!APP_OFFBOARD.has(e.event)) return 0;
    let n = 0;
    for (const tenantId of await tenantsByWabaId(this.prisma, e.wabaId)) {
      const r = await withTenant(this.prisma, tenantId, async (tx) => {
        const { count } = await tx.waAccount.updateMany({
          where: { tenantId, wabaId: e.wabaId, deletedAt: null },
          // "-": ended in the app, Meta gave no reason.
          data: { status: "disconnected", accessTokenEnc: null, deletedAt: new Date(), disconnectReason: (e.reason ?? "-").slice(0, 100) },
        });
        if (count) await this.audit.write(tx, { tenantId, userId: null, action: "whatsapp.disconnect", entity: "wa_account", diff: { source: "whatsapp_business_app", event: e.event, reason: e.reason } });
        return count;
      });
      if (r) this.realtime.toTenant(tenantId, "settings.changed", { area: "channels" });
      n += r;
    }
    return n;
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

  /* ---------------- Phase 18E: Meta or Twilio, through one helper ---------------- */

  /** Does the salon have WhatsApp, and through whom (wa-provider.ts waConnection). */
  connection(tenantId: string) {
    return withTenant(this.prisma, tenantId, (tx) => waConnection(tx, tenantId));
  }

  /**
   * One WhatsApp provider per salon (Phase 18E): connecting `want` is refused while the other is connected. Holds the
   * salon's provider lock for the rest of the transaction.
   */
  async refuseOtherProvider(tx: Tx, tenantId: string, want: WaProvider) {
    await lockWaProvider(tx, tenantId);
    const c = await waConnection(tx, tenantId);
    if (c && c.provider !== want)
      throw new ConflictException({
        code: "WA_PROVIDER_ACTIVE",
        message: c.provider === "twilio" ? "WhatsApp goes through Twilio now. Disconnect Twilio first to connect a number through Meta." : "WhatsApp goes through Meta now. Disconnect that number first to send WhatsApp through Twilio.",
      });
  }

  /**
   * The salon's WhatsApp sender with its keys, whichever the provider: Meta's number (as account()) or the Twilio
   * account and sender. Null: WhatsApp isn't connected.
   */
  async sender(tenantId: string): Promise<({ provider: "meta" } & NonNullable<Awaited<ReturnType<WhatsAppService["account"]>>>) | { provider: "twilio"; id: string; cfg: WaTwilioConfig } | null> {
    const c = await this.connection(tenantId);
    if (c?.provider === "meta") {
      const acct = await this.account(tenantId);
      return acct ? { provider: "meta", ...acct } : null;
    }
    if (c?.provider === "twilio") {
      const tw = await withTenant(this.prisma, tenantId, (tx) => this.channels.waTwilio(tx, tenantId));
      return tw ? { provider: "twilio", id: tw.id, cfg: tw.cfg } : null;
    }
    return null;
  }

  /** A file a client sent the salon's number (a voice note, review log #63): its bytes and type, at most 16 MB. */
  async downloadMedia(tenantId: string, mediaId: string) {
    // Phase 18E: through Twilio, the media id is the message's media URL, fetched with the account's keys (basic auth).
    if (isTwilioMediaUrl(mediaId)) {
      const tw = await withTenant(this.prisma, tenantId, (tx) => this.channels.waTwilio(tx, tenantId));
      if (!tw) throw new Error("WhatsApp through Twilio isn't connected");
      return twilioDownloadMedia(this.channels.fetchBytes as TwilioBytesFetch, tw.cfg, mediaId);
    }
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
    // Coexistence (review log #73): the app's messages, chats and contacts by number; account changes by account.
    const fromApp: Array<{ tenantId: string; item: WaEcho | WaHistory | WaContactSync }> = [];
    const accounts: WaAccountEvent[] = [];
    const preferences: Array<{ tenantId: string; item: WaPreferenceEvent }> = [];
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
      if (item.kind === "account") {
        accounts.push(item);
        continue;
      }
      if (!tenants.has(item.phoneNumberId)) tenants.set(item.phoneNumberId, await tenantByWaPhoneId(this.prisma, item.phoneNumberId));
      const tenantId = tenants.get(item.phoneNumberId);
      if (!tenantId) continue;
      if (item.kind === "echo" || item.kind === "history" || item.kind === "contacts") fromApp.push({ tenantId, item });
      // The user's own "stop / resume marketing messages" in WhatsApp (Phase 17).
      else if (item.kind === "preference") preferences.push({ tenantId, item });
      else routed.push({ tenantId, item });
    }
    return { routed, templates, quality, fromApp, accounts, preferences };
  }

  /* ---------------- the local stand-in's popup (CHANNELS_MODE=fake) ---------------- */

  /** POST /dev/whatsapp/signup: what Meta's popup would hand back, for a new test number. */
  async devSignup(displayNumber?: string, verifiedName?: string, coexistence?: boolean) {
    const n = randomInt(100_000_000, 999_999_999);
    const s: FakeWaSignup = {
      code: `AQBfake${randomInt(1e9, 9e9)}${randomInt(1e9, 9e9)}`,
      wabaId: `10${n}`,
      phoneNumberId: `20${n}`,
      displayNumber: displayNumber ?? `+1 555-${String(n).slice(0, 3)}-${String(n).slice(3, 7)}`,
      verifiedName: verifiedName ?? "Test salon",
      ...(coexistence ? { coexistence: true } : {}),
    };
    await this.redis.set(FAKE_WA + s.code, JSON.stringify(s), "EX", 300);
    return s;
  }
}
