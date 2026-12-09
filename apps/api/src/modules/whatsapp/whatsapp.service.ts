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
//
// Phase 18C, a salon's own Meta app: instead of Embedded Signup, the owner pastes its own app's id and secret, a System
// User token and the account and number ids (POST /whatsapp/own-app; works without the platform's Meta app). The token
// is checked with debug_token (valid, issued to that app, both WhatsApp permissions), the number must be readable and
// in that account, the salon's app is subscribed to the account, and the number is registered only when the owner
// gives a PIN (a number the owner already sends from is registered: registering again needs its existing two-step
// PIN, which only the owner knows; there is no documented field we rely on to tell). Its webhooks come to the salon's
// own URL (/hooks/whatsapp/salon/:tenantId), answered with the salon's verify token and checked with its app secret,
// and only events for that salon's number and account are taken. The platform hook leaves such a salon's events alone
// (they belong to its own app's hook: one door per salon). Flows and template sample uploads use the salon's app.
// Coexistence (the app's chats copy) is an Embedded Signup feature and is not offered with an own app.
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { waDailyLimit } from "@salon/domain";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { ChannelError, isTwilioMediaUrl, type TwilioBytesFetch, twilioDownloadMedia } from "@salon/channels";
import { type PrismaClient, tenantByWaPhoneId, tenantsByWabaId, type Tx, waRouteByPhoneId, waRoutesByWabaId, withTenant } from "@salon/db";
import type { WaAccountView, WaAppSync, WaConnectedVia, WaOwnAppInput, WaProvider, WaSignupInput } from "@salon/shared";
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
  WA_OWN_APP_FIELDS,
  WA_REQUIRED_SCOPES,
  waDebugToken,
  waPhoneNumber,
  type WaWebhookItem,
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

/** What `own_app_enc` holds, encrypted (Phase 18C): the salon's own Meta app secret and its webhook verify token. */
export interface OwnAppSecrets {
  appSecret: string;
  verifyToken: string;
}

/** Where a webhook came in: the platform's one URL, or one salon's own app's URL (Phase 18C). */
type HookScope = { kind: "platform" } | { kind: "salon"; tenantId: string; wabaId: string; phoneNumberId: string };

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

const taken = () => new ConflictException({ code: "WA_NUMBER_TAKEN", message: "This WhatsApp number is connected to another salon on this platform." });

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
            connectedVia: row.connectedVia as WaConnectedVia,
            // The verify token is shown: the owner pastes it in Meta's dashboard. The app secret and token never are.
            ownApp:
              row.connectedVia === "own_app" && row.appId && row.ownAppEnc
                ? { appId: row.appId, callbackUrl: this.salonHookUrl(a.tenantId), verifyToken: this.ownSecrets(row.ownAppEnc).verifyToken, fields: [...WA_OWN_APP_FIELDS] }
                : null,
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
    await this.store(a, {
      wabaId: d.wabaId,
      phoneNumberId: number.id,
      displayNumber: number.displayPhoneNumber,
      qualityRating: number.qualityRating,
      secrets: { token, pin },
      connectedVia: "embedded_signup",
      coexistence,
      ownApp: null,
    });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    // Its quality and messaging limit, as Meta has them now (review log #70); not answering: read again later.
    await this.health(a.tenantId);
    // The app's contacts, then its chats (review log #73); a refusal is kept and can be asked again within 24 hours.
    if (coexistence) await this.appSync(a.tenantId);
    return this.view(a);
  }

  /**
   * Keeps the salon's connected number (one per salon): any other number of the salon is let go (kept, soft-deleted, so
   * its messages still name it); the same number again brings its row back. Replaces whatever method connected before.
   * Another salon that has (or had) the number: WA_NUMBER_TAKEN, without saying which.
   */
  private async store(
    a: TenantAuth,
    d: {
      wabaId: string;
      phoneNumberId: string;
      displayNumber: string;
      qualityRating: string | null;
      secrets: WaSecrets;
      connectedVia: "embedded_signup" | "own_app";
      coexistence: boolean;
      ownApp: { appId: string; secrets: OwnAppSecrets } | null;
    },
  ) {
    const { phoneNumberId } = d;
    const accessTokenEnc = encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(d.secrets));
    const ownAppEnc = d.ownApp ? encrypt(this.env.ENCRYPTION_KEY, JSON.stringify(d.ownApp.secrets)) : null;
    try {
      await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          // Phase 18E: checked again under the salon's provider lock (a Twilio connect may have landed meanwhile).
          await this.refuseOtherProvider(tx, a.tenantId, "meta");
          const now = new Date();
          await tx.waAccount.updateMany({
            where: { tenantId: a.tenantId, deletedAt: null, NOT: { phoneNumberId } },
            data: { status: "disconnected", accessTokenEnc: null, ownAppEnc: null, deletedAt: now },
          });
          // A number id is Meta's, unique everywhere: reconnecting the same number brings its row back.
          const data = {
            wabaId: d.wabaId,
            displayNumber: d.displayNumber,
            accessTokenEnc,
            qualityRating: d.qualityRating,
            status: "connected",
            connectedVia: d.connectedVia,
            coexistence: d.coexistence,
            appId: d.ownApp?.appId ?? null,
            ownAppEnc,
            // A new connection: a new 24 hours to copy from the app, and no old disconnection to show.
            appSync: (d.coexistence ? { connectedAt: now.toISOString() } : {}) as object,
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
            // Never the token, PIN, app secret or verify token.
            diff: {
              wabaId: d.wabaId,
              phoneNumberId,
              number: d.displayNumber,
              ...(d.coexistence ? { coexistence: true } : {}),
              ...(d.ownApp ? { via: "own_app", appId: d.ownApp.appId } : {}),
            },
          });
        },
        { userId: a.userId },
      );
    } catch (err) {
      // phone_number_id is unique across salons: another salon has (or had) this number.
      if ((err as { code?: string }).code === "P2002" || /wa_accounts_phone_number_id_key/.test(String(err))) throw taken();
      throw err;
    }
  }

  /** The reasons an own-app connection is refused, by Meta's error and the step it came at (Phase 18C). */
  private ownRefused(step: "app" | "number" | "waba" | "subscribe" | "register", err: unknown): never {
    if (err instanceof BadRequestException || err instanceof ConflictException) throw err;
    // Meta's words only (never the token or secret: they are not in its answers).
    this.log.warn(`own-app connect ${step} failed: ${err instanceof ChannelError ? `${err.code ?? "-"} ${err.message}` : String(err)}`);
    const code = err instanceof ChannelError ? err.code : undefined;
    const bad = (c: string, message: string, field?: string) => new BadRequestException({ code: c, message, ...(field ? { fields: { [field]: [message] } } : {}) });
    if (err instanceof ChannelError && err.retryable) throw bad("CHANNEL_UNREACHABLE", "WhatsApp didn't answer. Try connecting again in a minute.");
    // debug_token is called with <app id>|<app secret>: Meta refusing it means the two don't go together.
    if (step === "app" && (code === "190" || code === "101" || code === "100" || code === "102"))
      throw bad("WA_APP_SECRET_INVALID", "Meta didn't accept this App ID and App secret together. Copy both again from App settings, Basic.", "appSecret");
    if (code === "190") throw bad("WA_TOKEN_INVALID", "This access token isn't valid any more (expired or revoked). Make a new System User token.", "accessToken");
    if (code === "10" || (code !== undefined && /^2\d\d$/.test(code)))
      throw bad(
        "WA_SCOPES_MISSING",
        `This access token is missing a permission. Give the System User the ${WA_REQUIRED_SCOPES.join(" and ")} permissions on this WhatsApp account, then make a new token.`,
        "accessToken",
      );
    if (step === "number" && code === "100") throw bad("WA_NUMBER_NOT_FOUND", "This access token can't read a phone number with that ID. Check the phone number ID in WhatsApp Manager.", "phoneNumberId");
    if (step === "waba" && code === "100") throw bad("WA_WABA_NOT_FOUND", "This access token can't read a WhatsApp Business Account with that ID. Check the ID, and that the System User has this account.", "wabaId");
    const why = err instanceof Error ? err.message : "no answer";
    throw bad("CHANNEL_REJECTED", `WhatsApp didn't accept the connection: ${why}`);
  }

  /**
   * POST /whatsapp/own-app (Phase 18C): the salon's own Meta app, System User token and ids. Works without the
   * platform's Meta app. Checks, in order: the number isn't another salon's; debug_token (the secret goes with the app
   * id, the token is valid, issued to that app, with both WhatsApp permissions); the token reads the number, and the
   * number is in that account; then subscribes the salon's app to the account and, only with a PIN, registers the
   * number. Nothing is kept unless all of it passed.
   */
  async connectOwnApp(a: TenantAuth, d: WaOwnAppInput): Promise<WaAccountView> {
    const f = this.channels.fetch;
    // Phase 18E: one WhatsApp provider per salon; while Twilio sends its WhatsApp, nothing is asked of Meta. Checked
    // again under the provider lock when the connection is kept (store).
    await withTenant(this.prisma, a.tenantId, (tx) => this.refuseOtherProvider(tx, a.tenantId, "meta"), { userId: a.userId });
    // Before anything at Meta: a number another salon has is refused, without saying which.
    const holder = await waRouteByPhoneId(this.prisma, d.phoneNumberId);
    if (holder && holder.tenantId !== a.tenantId) throw taken();
    const app = { appId: d.appId, appSecret: d.appSecret };
    try {
      const c = await waDebugToken(f, app, d.accessToken);
      const message = "This access token isn't valid any more (expired or revoked). Make a new System User token.";
      if (!c.isValid) throw new BadRequestException({ code: "WA_TOKEN_INVALID", message, fields: { accessToken: [message] } });
      if (c.appId !== d.appId) {
        const m = "This access token was made for another Meta app. Make the System User token for the app whose ID you entered.";
        throw new BadRequestException({ code: "WA_TOKEN_WRONG_APP", message: m, fields: { accessToken: [m] } });
      }
      const missing = WA_REQUIRED_SCOPES.filter((s) => !c.scopes.includes(s));
      if (missing.length) {
        const m = `This access token is missing the ${missing.join(" and ")} permission. Add it to the System User's token and paste the new token.`;
        throw new BadRequestException({ code: "WA_SCOPES_MISSING", message: m, fields: { accessToken: [m] } });
      }
    } catch (err) {
      this.ownRefused("app", err);
    }
    let number;
    try {
      await waPhoneNumber(f, d.accessToken, d.phoneNumberId);
    } catch (err) {
      this.ownRefused("number", err);
    }
    try {
      number = (await waPhoneNumbers(f, d.accessToken, d.wabaId)).find((n) => n.id === d.phoneNumberId);
    } catch (err) {
      this.ownRefused("waba", err);
    }
    if (!number) {
      const m = "That phone number isn't in this WhatsApp Business Account. Check both IDs in WhatsApp Manager.";
      throw new BadRequestException({ code: "WA_NUMBER_NOT_IN_WABA", message: m, fields: { phoneNumberId: [m] } });
    }
    try {
      await waSubscribeApp(f, d.accessToken, d.wabaId);
    } catch (err) {
      this.ownRefused("subscribe", err);
    }
    try {
      if (d.pin) await waRegisterNumber(f, d.accessToken, number.id, d.pin);
    } catch (err) {
      this.ownRefused("register", err);
    }
    // The salon's verify token stays the same while it stays on its own app (the owner pasted it in Meta already).
    const before = await withTenant(this.prisma, a.tenantId, (tx) =>
      tx.waAccount.findFirst({ where: { tenantId: a.tenantId, deletedAt: null, connectedVia: "own_app", ownAppEnc: { not: null } }, select: { ownAppEnc: true } }),
    );
    const verifyToken = before?.ownAppEnc ? this.ownSecrets(before.ownAppEnc).verifyToken : randomBytes(24).toString("base64url");
    await this.store(a, {
      wabaId: d.wabaId,
      phoneNumberId: number.id,
      displayNumber: number.displayPhoneNumber,
      qualityRating: number.qualityRating,
      secrets: { token: d.accessToken, pin: d.pin ?? "" },
      connectedVia: "own_app",
      coexistence: false,
      ownApp: { appId: d.appId, secrets: { appSecret: d.appSecret, verifyToken } },
    });
    this.realtime.toTenant(a.tenantId, "settings.changed", { area: "channels" });
    await this.health(a.tenantId);
    return this.view(a);
  }

  private ownSecrets(enc: string): OwnAppSecrets {
    return JSON.parse(decrypt(this.env.ENCRYPTION_KEY, enc)) as OwnAppSecrets;
  }

  /** The salon's own webhook URL, to paste in its Meta app (Phase 18C). */
  salonHookUrl(tenantId: string) {
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/hooks/whatsapp/salon/${tenantId}`;
  }

  /**
   * The Meta app the salon's number is connected through: its own (Phase 18C) or the platform's. Null when neither
   * (not connected, or Embedded Signup without the platform's app any more). Flow signatures and template uploads.
   */
  async appOf(tenantId: string): Promise<(MetaApp & { own: boolean }) | null> {
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) return null;
    const row = await withTenant(this.prisma, tenantId, (tx) =>
      tx.waAccount.findFirst({ where: { tenantId, status: "connected", deletedAt: null }, select: { connectedVia: true, appId: true, ownAppEnc: true } }),
    );
    if (row?.connectedVia === "own_app") return row.appId && row.ownAppEnc ? { appId: row.appId, appSecret: this.ownSecrets(row.ownAppEnc).appSecret, own: true } : null;
    const app = this.app;
    return app ? { appId: app.appId, appSecret: app.appSecret, own: false } : null;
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
  async onAccount(e: WaAccountEvent & { tenants?: string[] }) {
    if (!APP_OFFBOARD.has(e.event)) return 0;
    let n = 0;
    for (const tenantId of e.tenants ?? (await tenantsByWabaId(this.prisma, e.wabaId))) {
      const r = await withTenant(this.prisma, tenantId, async (tx) => {
        const { count } = await tx.waAccount.updateMany({
          where: { tenantId, wabaId: e.wabaId, deletedAt: null },
          // "-": ended in the app, Meta gave no reason.
          data: { status: "disconnected", accessTokenEnc: null, ownAppEnc: null, deletedAt: new Date(), disconnectReason: (e.reason ?? "-").slice(0, 100) },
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
          data: { status: "disconnected", accessTokenEnc: null, ownAppEnc: null, deletedAt: new Date() },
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
  async onQuality(e: WaQualityEvent & { tenants?: string[] }) {
    let n = 0;
    for (const tenantId of e.tenants ?? (await tenantsByWabaId(this.prisma, e.wabaId))) {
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
    // Twilio waits for any live Meta number, however it was connected (Embedded Signup or the salon's own app) and
    // whatever its state: the row is let go only by a disconnect.
    const meta = want === "twilio" && !c ? await tx.waAccount.findFirst({ where: { tenantId, deletedAt: null }, select: { id: true } }) : null;
    if ((c && c.provider !== want) || meta)
      throw new ConflictException({
        code: "WA_PROVIDER_ACTIVE",
        message: c?.provider === "twilio" ? "WhatsApp goes through Twilio now. Disconnect Twilio first to connect a number through Meta." : "WhatsApp goes through Meta now. Disconnect that number first to send WhatsApp through Twilio.",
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
   * A salon connected with its own Meta app (Phase 18C) is left out: its events come through its own app's hook, so
   * one signed by the platform's app for its number or account (the platform app may still be subscribed to an account
   * the salon later connected with its own app) is acknowledged and dropped, never handled twice.
   */
  async hook(raw: Buffer | undefined, signature: string | undefined, body: unknown) {
    const app = this.app;
    if (!app || !raw || !waVerifySignature(app.appSecret, raw, signature)) throw new UnauthorizedException();
    return this.route(waParseWebhook(body), { kind: "platform" });
  }

  /* ---------------- a salon's own Meta app's webhook (Phase 18C) ---------------- */

  /** The salon's live own-app connection with its app secret and verify token; null for anything else. */
  private async ownHookAccount(tenantId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) return null;
    const row = await withTenant(this.prisma, tenantId, async (tx) => {
      // A deleted salon (waiting for its purge) stays quiet, as the platform hook's lookups do.
      const t = await tx.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { id: true } });
      if (!t) return null;
      return tx.waAccount.findFirst({
        where: { tenantId, status: "connected", deletedAt: null, connectedVia: "own_app", ownAppEnc: { not: null }, accessTokenEnc: { not: null } },
        select: { wabaId: true, phoneNumberId: true, ownAppEnc: true },
      });
    });
    if (!row?.ownAppEnc) return null;
    return { wabaId: row.wabaId, phoneNumberId: row.phoneNumberId, ...this.ownSecrets(row.ownAppEnc) };
  }

  /**
   * GET /hooks/whatsapp/salon/:tenantId: the handshake when the salon sets its own app's webhook, answered only with
   * that salon's verify token. A salon not (or no longer) on its own app: refused as a wrong token is.
   */
  async salonChallenge(tenantId: string, query: Record<string, unknown>): Promise<string> {
    const acct = await this.ownHookAccount(tenantId);
    const c = acct ? waVerifyChallenge(query, acct.verifyToken) : null;
    if (c === null) throw new UnauthorizedException();
    return c;
  }

  /**
   * POST /hooks/whatsapp/salon/:tenantId: signed with that salon's own app secret. Only events for that salon's number
   * (messages, statuses, preferences) or its account (templates, quality, account changes) are taken; anything else in
   * the body (another salon's number or account) is dropped, so a salon's app can never speak for another salon.
   */
  async salonHook(tenantId: string, raw: Buffer | undefined, signature: string | undefined, body: unknown) {
    if (!raw || !signature) throw new UnauthorizedException();
    const acct = await this.ownHookAccount(tenantId);
    if (!acct || !waVerifySignature(acct.appSecret, raw, signature)) throw new UnauthorizedException();
    return this.route(waParseWebhook(body), { kind: "salon", tenantId, wabaId: acct.wabaId, phoneNumberId: acct.phoneNumberId });
  }

  /** Each item to the salon(s) it is for, as the door it came through allows. */
  private async route(items: WaWebhookItem[], scope: HookScope) {
    const routed: Array<{ tenantId: string; item: WaIncoming | WaStatus }> = [];
    const templates: Array<WaTemplateEvent & { tenants: string[] }> = [];
    const quality: Array<WaQualityEvent & { tenants: string[] }> = [];
    // Coexistence (review log #73): the app's messages, chats and contacts by number; account changes by account.
    const fromApp: Array<{ tenantId: string; item: WaEcho | WaHistory | WaContactSync }> = [];
    const accounts: Array<WaAccountEvent & { tenants: string[] }> = [];
    const preferences: Array<{ tenantId: string; item: WaPreferenceEvent }> = [];
    const numbers = new Map<string, string | null>();
    const wabas = new Map<string, string[]>();
    const byNumber = async (id: string) => {
      if (scope.kind === "salon") return id === scope.phoneNumberId ? scope.tenantId : null;
      if (!numbers.has(id)) {
        const r = await waRouteByPhoneId(this.prisma, id);
        numbers.set(id, r && r.connectedVia !== "own_app" ? r.tenantId : null);
      }
      return numbers.get(id) ?? null;
    };
    const byWaba = async (id: string) => {
      if (scope.kind === "salon") return id === scope.wabaId ? [scope.tenantId] : [];
      if (!wabas.has(id)) wabas.set(id, (await waRoutesByWabaId(this.prisma, id)).filter((r) => r.connectedVia !== "own_app").map((r) => r.tenantId));
      return wabas.get(id)!;
    };
    for (const item of items) {
      if (item.kind === "template" || item.kind === "quality" || item.kind === "account") {
        const tenants = await byWaba(item.wabaId);
        if (!tenants.length) continue;
        if (item.kind === "template") templates.push({ ...item, tenants });
        else if (item.kind === "quality") quality.push({ ...item, tenants });
        else accounts.push({ ...item, tenants });
        continue;
      }
      const tenantId = await byNumber(item.phoneNumberId);
      if (!tenantId) continue;
      if (item.kind === "echo" || item.kind === "history" || item.kind === "contacts") fromApp.push({ tenantId, item });
      // The user's own "stop / resume marketing messages" in WhatsApp (Phase 17).
      else if (item.kind === "preference") preferences.push({ tenantId, item });
      else routed.push({ tenantId, item });
    }
    return { routed, templates, quality, fromApp, accounts, preferences };
  }

  /**
   * The stand-in (CHANNELS_MODE=fake) delivering a Meta webhook about an account: signed by the app the account's salon
   * connected through and sent through that app's hook, as Meta would.
   */
  async devDeliver(wabaId: string, payload: string) {
    const own = (await waRoutesByWabaId(this.prisma, wabaId)).find((r) => r.connectedVia === "own_app");
    const app = own ? await this.appOf(own.tenantId) : this.app;
    if (!app) throw new UnauthorizedException();
    const sig = `sha256=${createHmac("sha256", app.appSecret).update(payload).digest("hex")}`;
    return own ? this.salonHook(own.tenantId, Buffer.from(payload), sig, JSON.parse(payload)) : this.hook(Buffer.from(payload), sig, JSON.parse(payload));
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

  /**
   * POST /dev/whatsapp/own-app (Phase 18C): a salon's own Meta app as the stand-in knows it: an app id and secret, a
   * System User token issued to it (with `scopes`, both WhatsApp permissions by default) and an account with one number.
   * Test values only, made up here; the stand-in's Graph answers for them as Meta would.
   */
  async devOwnApp(o: { displayNumber?: string; verifiedName?: string; scopes?: string[] } = {}) {
    const n = randomInt(100_000_000, 999_999_999);
    const appId = `30${n}${randomInt(1000, 9999)}`;
    const appSecret = randomBytes(16).toString("hex");
    const accessToken = `EAAfakeOwn${randomBytes(18).toString("hex")}`;
    const s: FakeWaSignup = {
      code: "",
      wabaId: `40${n}`,
      phoneNumberId: `50${n}`,
      displayNumber: o.displayNumber ?? `+1 555-${String(n).slice(0, 3)}-${String(n).slice(3, 7)}`,
      verifiedName: o.verifiedName ?? "Test salon",
      appId,
      ...(o.scopes ? { scopes: o.scopes } : {}),
    };
    await this.redis.multi().set(`${FAKE_WA}app:${appId}`, appSecret, "EX", 86_400).set(`${FAKE_WA}token:${accessToken}`, JSON.stringify(s), "EX", 86_400).exec();
    return { appId, appSecret, accessToken, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, displayNumber: s.displayNumber };
  }
}
