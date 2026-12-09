import { z } from "zod";
import { TEMPLATE_LOCALES } from "./channels";

/** Meta's ids (WABA, phone number): digits. */
const metaId = z.string().trim().regex(/^\d{5,32}$/, "Not a Meta id");

/**
 * What the salon's browser sends after Meta's Embedded Signup popup (PLAN.md review log #54): the exchangeable code
 * from the login callback (valid 5 minutes) and the new account's ids from the WA_EMBEDDED_SIGNUP message.
 * `coexistence` (review log #73): the salon connected the number it uses in the WhatsApp Business app (Meta's event
 * FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING, which gives the account's id; the number is read from the account).
 */
export const waSignupSchema = z
  .object({
    code: z.string().trim().min(10, "Missing code").max(2048),
    wabaId: metaId,
    phoneNumberId: metaId.optional(),
    coexistence: z.boolean().optional(),
  })
  .refine((d) => d.coexistence || d.phoneNumberId, { message: "Missing number", path: ["phoneNumberId"] });
export type WaSignupInput = z.infer<typeof waSignupSchema>;

/**
 * Phase 18C: connect with the salon's own Meta app instead of Embedded Signup. The owner pastes the app's id and secret
 * (App settings, Basic), a permanent System User token with whatsapp_business_messaging and
 * whatsapp_business_management (Business settings, System users), and the account and number ids (WhatsApp Manager,
 * or the app's WhatsApp API Setup). `pin`: only for a number not yet registered for the Cloud API; it is registered
 * with that 6-digit two-step verification PIN. The secret and token are never sent back.
 */
export const waOwnAppSchema = z.object({
  appId: z.string().trim().regex(/^\d{5,32}$/, "The App ID is the number at the top of your app in Meta's dashboard"),
  appSecret: z.string().trim().regex(/^[A-Za-z0-9]{16,128}$/, "Paste the App secret from App settings, Basic (letters and digits)"),
  accessToken: z
    .string()
    .trim()
    .min(20, "Paste the whole access token")
    .max(2048, "That's too long for an access token")
    .regex(/^[A-Za-z0-9._|-]+$/, "An access token has no spaces or symbols"),
  wabaId: z.string().trim().regex(/^\d{5,32}$/, "The WhatsApp Business Account ID is a number"),
  phoneNumberId: z.string().trim().regex(/^\d{5,32}$/, "The phone number ID is a number (not the phone number itself)"),
  pin: z.union([z.literal("").transform(() => undefined), z.string().trim().regex(/^\d{6}$/, "The PIN is 6 digits")]).optional(),
});
export type WaOwnAppInput = z.infer<typeof waOwnAppSchema>;

/** How a number was connected: Meta's Embedded Signup with the platform's app, or the salon's own Meta app. */
export type WaConnectedVia = "embedded_signup" | "own_app" | "manual" | "platform";

/** What the salon pastes into its own Meta app's webhook settings (never its secret or token). */
export interface WaOwnAppWebhook {
  appId: string;
  callbackUrl: string;
  verifyToken: string;
  fields: string[];
}

export interface WaAccountView {
  /**
   * Whether Embedded Signup can be used (the platform's Meta app is set up, or the local stand-in). Connecting with the
   * salon's own Meta app (POST /whatsapp/own-app) works either way.
   */
  available: boolean;
  fake: boolean;
  /** What the page needs to open Meta's popup. */
  signup: { appId: string; configId: string; graphVersion: string } | null;
  account: {
    wabaId: string;
    phoneNumberId: string;
    displayNumber: string;
    qualityRating: string | null;
    /** Meta's messaging limit (TIER_250 …), and it as people a day (null: no limit); review log #70. */
    messagingLimit: string | null;
    dailyLimit: number | null;
    connectedAt: string;
    /** The number is also used in the WhatsApp Business app (review log #73). */
    coexistence: boolean;
    /** The one-time copy of the app's contacts and chats; null when not coexistence. */
    appSync: WaAppSync | null;
    connectedVia: WaConnectedVia;
    /** Connected with the salon's own Meta app: its webhook settings to paste in Meta's dashboard. */
    ownApp: WaOwnAppWebhook | null;
  } | null;
  /** The salon disconnected the number in the WhatsApp Business app (Meta's reason, e.g. ACCOUNT_DISCONNECTED). */
  appDisconnected: { at: string; reason: string | null } | null;
}

/** One kind of copy from the WhatsApp Business app: asked of Meta (its request id), failed to ask, or not yet. */
export interface WaAppSyncStep {
  requestId: string | null;
  at: string | null;
  error: string | null;
}

export interface WaAppSync {
  contacts: WaAppSyncStep;
  history: WaAppSyncStep & { progress: number | null; declined: boolean };
  /** Meta takes the requests only within 24 hours of connecting. */
  until: string;
  /** Contacts and messages copied so far. */
  copied: { contacts: number; messages: number };
}

/** Automations → Templates → WhatsApp: which language (PLAN.md review log #55). */
export const waTemplateKindSchema = z.object({ locale: z.enum(TEMPLATE_LOCALES) });
export type WaTemplateKind = z.infer<typeof waTemplateKindSchema>;

/** The salon's WhatsApp text for one event and language, in its own words ({{client_name}}…). */
export const waTemplateSaveSchema = z.object({
  locale: z.enum(TEMPLATE_LOCALES),
  body: z.string().trim().min(1, "Write the message").max(1024, "WhatsApp allows at most 1024 characters"),
});
export type WaTemplateSave = z.infer<typeof waTemplateSaveSchema>;

/** Where a template stands: not sent to Meta yet (draft), in Meta's review, approved, rejected, or paused by Meta. */
export const WA_TEMPLATE_STATUSES = ["draft", "pending", "approved", "rejected", "paused"] as const;
export type WaTemplateStatus = (typeof WA_TEMPLATE_STATUSES)[number];

/** GET/POST /whatsapp/flows/booking: the salon's booking Flow (review log #60). */
export interface WaFlowView {
  /** none: not set up; draft: created but not published (Meta's checks, or business verification); published: in use. */
  status: "none" | "draft" | "published";
  flowId: string | null;
  /** What Meta found wrong, when it stayed a draft. */
  errors: string[];
  updatedAt: string | null;
}

/** GET/PUT /whatsapp/ai: AI replies on WhatsApp (review log #62), off until the salon turns them on. */
export interface WaAiView {
  /** Whether this server can run the bot (OpenAI is set up, or the local stand-in). */
  available: boolean;
  /** WhatsApp is connected: the bot needs a number to answer on. */
  connected: boolean;
  enabled: boolean;
}
export const waAiSaveSchema = z.object({ enabled: z.boolean() });
export type WaAiSave = z.infer<typeof waAiSaveSchema>;
