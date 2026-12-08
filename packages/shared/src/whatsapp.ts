import { z } from "zod";
import { TEMPLATE_LOCALES } from "./channels";

/** Meta's ids (WABA, phone number): digits. */
const metaId = z.string().trim().regex(/^\d{5,32}$/, "Not a Meta id");

/**
 * What the salon's browser sends after Meta's Embedded Signup popup (PLAN.md review log #54): the exchangeable code
 * from the login callback (valid 5 minutes) and the new account's ids from the WA_EMBEDDED_SIGNUP message.
 */
export const waSignupSchema = z.object({
  code: z.string().trim().min(10, "Missing code").max(2048),
  wabaId: metaId,
  phoneNumberId: metaId,
});
export type WaSignupInput = z.infer<typeof waSignupSchema>;

export interface WaAccountView {
  /** Whether this server can connect WhatsApp at all (the platform's Meta app is set up, or the local stand-in). */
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
  } | null;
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
