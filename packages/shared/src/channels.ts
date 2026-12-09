import { z } from "zod";
import { e164Schema } from "./validation";

/**
 * Messaging channels a salon connects itself (PLAN.md §2I "Per-tenant credentials", §5.9 channel_accounts, Phase 10).
 * Email goes through the platform's sender; WhatsApp has its own setup (Phase 11).
 */
export const OWN_CHANNELS = ["telegram", "viber", "sms"] as const;
export type OwnChannel = (typeof OWN_CHANNELS)[number];

const token = (re: RegExp, hint: string) => z.string().trim().max(300).regex(re, hint);

/** Who sends a salon's texts: Twilio (Canada and most countries) or MSG91 (India, through a DLT-approved template). */
export const SMS_PROVIDERS = ["twilio", "msg91"] as const;
export type SmsProvider = (typeof SMS_PROVIDERS)[number];

const twilioFields = {
  /** Twilio Console → Account info. */
  accountSid: token(/^AC[0-9a-fA-F]{32}$/, "The Account SID starts with AC and has 34 characters"),
  authToken: token(/^[0-9a-fA-F]{32}$/, "The Auth Token has 32 letters and digits"),
  /** A Twilio number (E.164) or a Messaging Service SID. */
  from: token(/^(\+[1-9]\d{6,14}|MG[0-9a-fA-F]{32})$/, "A Twilio number in international format (+14165550100) or a Messaging Service SID (MG…)"),
};
const msg91Fields = {
  /** MSG91 panel → API → authkey. */
  authKey: token(/^[A-Za-z0-9]{10,100}$/, "Paste the authkey from MSG91: letters and digits"),
  /** The DLT-approved template (MSG91's template id) with one variable, ##var##, for the whole message. */
  templateId: token(/^[A-Za-z0-9]{6,64}$/, "Paste the template id from MSG91: letters and digits"),
};
const ALL_SMS = { ...twilioFields, ...msg91Fields };

export const channelConnectSchema = z
  .discriminatedUnion("channel", [
    z.object({
      channel: z.literal("telegram"),
      /** From @BotFather: the bot's id, a colon, then its secret (Telegram's "123456:ABC-DEF…"). */
      botToken: token(/^\d{5,}:[A-Za-z0-9_-]{20,}$/, "Paste the token @BotFather gave you: digits, a colon, then letters and digits"),
    }),
    z.object({
      channel: z.literal("viber"),
      /** From the Viber bot's admin panel. */
      authToken: token(/^[A-Za-z0-9-]{20,}$/, "Paste the bot's token from the Viber admin panel"),
    }),
    // One provider's fields, all of them (zod 3 can't nest a second discriminated union, so checked below).
    z.object({
      channel: z.literal("sms"),
      provider: z.enum(SMS_PROVIDERS),
      accountSid: twilioFields.accountSid.optional(),
      authToken: twilioFields.authToken.optional(),
      from: twilioFields.from.optional(),
      authKey: msg91Fields.authKey.optional(),
      templateId: msg91Fields.templateId.optional(),
    }),
  ])
  .superRefine((d, ctx) => {
    if (d.channel !== "sms") return;
    const need = Object.keys(d.provider === "twilio" ? twilioFields : msg91Fields) as (keyof typeof ALL_SMS)[];
    for (const k of need) if (!d[k]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "Required" });
    for (const k of Object.keys(ALL_SMS) as (keyof typeof ALL_SMS)[])
      if (!need.includes(k) && d[k] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: `Not used with ${d.provider === "twilio" ? "Twilio" : "MSG91"}` });
  });
export type ChannelConnectInput = z.infer<typeof channelConnectSchema>;

/**
 * PUT /channels/voice (Phase 18A): the salon's own Twilio account for AI phone calls, the same keys as for texts. Either
 * the SID and Auth Token, or `reuseSms` to use the Twilio account the salon's texts already go through (the API copies
 * its keys; the token never comes to the browser).
 */
export const voiceConnectSchema = z
  .object({
    reuseSms: z.literal(true).optional(),
    accountSid: twilioFields.accountSid.optional(),
    authToken: twilioFields.authToken.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.reuseSms) {
      for (const k of ["accountSid", "authToken"] as const)
        if (d[k] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "Not used with your texting account" });
      return;
    }
    for (const k of ["accountSid", "authToken"] as const) if (!d[k]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "Required" });
  });
export type VoiceConnectInput = z.infer<typeof voiceConnectSchema>;

/** POST /phone-numbers (Phase 18A): one of the salon's own Twilio numbers, and how it is answered (as PATCH takes it). */
export const PHONE_NUMBER_MODES = ["ai_always", "after_hours", "overflow", "no_answer", "forward_only"] as const;
export const phoneNumberAddSchema = z.object({
  e164: e164Schema,
  mode: z.enum(PHONE_NUMBER_MODES, { message: "Pick how calls are answered" }).optional(),
  forwardTo: z
    .union([e164Schema, z.literal("").transform(() => null)])
    .nullable()
    .optional(),
  agentId: z.string().uuid("Pick a receptionist").nullable().optional(),
});
export type PhoneNumberAdd = z.infer<typeof phoneNumberAddSchema>;

/** POST /channels/voice/test-call (Phase 18A): the AI receptionist rings this phone from one of the salon's own numbers. */
export const voiceTestCallSchema = z.object({
  to: e164Schema,
  numberId: z.string().uuid("Pick one of your numbers"),
});
export type VoiceTestCall = z.infer<typeof voiceTestCallSchema>;

/** POST /channels/sms/test: one text to this number. */
export const channelTestSchema = z.object({
  to: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +14165550100"),
});

/** The notification log (PLAN.md §2I "Notification log with status + retry"): what was sent to whom, and how it went. */
export const MESSAGE_CHANNELS = ["email", "sms", "telegram", "viber", "whatsapp"] as const;
export const LOG_STATUSES = ["queued", "sent", "delivered", "read", "failed"] as const;
export const messageLogQuerySchema = z.object({
  status: z.enum(LOG_STATUSES).optional(),
  channel: z.enum(MESSAGE_CHANNELS).optional(),
  q: z.string().trim().max(100).optional(),
  /** The `next` of the page before: older messages than this. */
  before: z.string().datetime().optional(),
});
export type MessageLogQuery = z.infer<typeof messageLogQuerySchema>;

/** Message templates (PLAN.md §2I "templates per event/channel/locale", review log #42). */
export const TEMPLATE_CHANNEL_LIST = ["email", "sms", "telegram", "viber"] as const;
export const TEMPLATE_LOCALES = ["en", "fr", "es", "pt", "it", "hi"] as const;
export const templateKindSchema = z.object({
  channel: z.enum(TEMPLATE_CHANNEL_LIST),
  locale: z.enum(TEMPLATE_LOCALES),
});
export type TemplateKind = z.infer<typeof templateKindSchema>;
export const templateSaveSchema = templateKindSchema.extend({
  /** Email only; ignored for the other channels. */
  subject: z.string().trim().max(200, "At most 200 characters").nullable().optional(),
  body: z.string().trim().min(1, "Write the message").max(1600, "At most 1600 characters"),
});
export type TemplateSave = z.infer<typeof templateSaveSchema>;
