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

export const twilioFields = {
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

/**
 * The salon's own email sender (Phase 18B): emails to its clients come from its own address, through its own SMTP server
 * or its own Resend account. Account emails (sign-in, invitations, billing) stay on the platform's sender.
 */
export const EMAIL_SENDER_PROVIDERS = ["smtp", "resend"] as const;
export type EmailSenderProvider = (typeof EMAIL_SENDER_PROVIDERS)[number];
/**
 * How the SMTP connection is protected: "tls" is TLS from the first byte (port 465), "starttls" upgrades a plain
 * connection and refuses to go on if the server can't (587). No plain-text option: the password would cross the
 * network in clear.
 */
export const SMTP_SECURITY = ["tls", "starttls"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY)[number];
/** The submission ports mail providers use (465/587, 25, and the 2xxx alternates of SES, SendGrid, Mailgun…). */
export const SMTP_PORTS = [25, 465, 587, 2465, 2525, 2587] as const;

/** No line breaks or other control characters: these values end up in mail headers. */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const oneLine = (max: number) => z.string().trim().min(1, "Required").max(max, `At most ${max} characters`).regex(NO_CONTROL, "No line breaks");
/** A public mail domain: dotted labels, no IP address, no local names. */
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LOCAL_TLD = /\.(?:local|localhost|internal|intranet|lan|home|corp|home\.arpa)$/;
const mailbox = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "At most 254 characters")
  .regex(NO_CONTROL, "No line breaks")
  .email("Enter an email address")
  .refine((e) => HOST.test(e.split("@")[1] ?? ""), "Use an address on a real domain (name@yoursalon.com)");
export const emailSenderFields = {
  /** The name clients see: no quotes, angle brackets or line breaks (they would change the From header). */
  fromName: oneLine(80).refine((s) => !/["<>\\]/.test(s), 'No quotes or < > in the name'),
  fromEmail: mailbox,
  /** Where clients' replies go, when not the From address. */
  replyTo: z.preprocess((v) => (typeof v === "string" && !v.trim() ? undefined : v), mailbox.optional()),
};
const smtpSender = z.object({
  provider: z.literal("smtp"),
  host: z
    .string()
    .trim()
    .toLowerCase()
    .regex(HOST, "The server's name, e.g. smtp.yourprovider.com")
    .refine((h) => !LOCAL_TLD.test(h), "The server's name, e.g. smtp.yourprovider.com"),
  port: z.coerce
    .number({ invalid_type_error: "A port number" })
    .int("A port number")
    .refine((p) => (SMTP_PORTS as readonly number[]).includes(p), `Use one of the mail ports: ${SMTP_PORTS.join(", ")}`),
  security: z.enum(SMTP_SECURITY),
  user: oneLine(254),
  password: z.string().min(1, "Required").max(500, "At most 500 characters").regex(NO_CONTROL, "No line breaks"),
  ...emailSenderFields,
});
const resendSender = z.object({
  provider: z.literal("resend"),
  /** Resend → API Keys: starts with re_. */
  apiKey: z.string().trim().regex(/^re_[A-Za-z0-9_]{8,200}$/, "Paste the API key from Resend: it starts with re_"),
  ...emailSenderFields,
});
/** PUT /channels/email */
export const emailSenderSchema = z.discriminatedUnion("provider", [smtpSender, resendSender]);
export type EmailSenderInput = z.infer<typeof emailSenderSchema>;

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
  subject: z.string().trim().max(200, "At most 200 characters").regex(/^[^\r\n]*$/, "No line breaks").nullable().optional(),
  body: z.string().trim().min(1, "Write the message").max(1600, "At most 1600 characters"),
});
export type TemplateSave = z.infer<typeof templateSaveSchema>;
