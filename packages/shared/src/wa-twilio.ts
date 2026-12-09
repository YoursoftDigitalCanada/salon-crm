import { z } from "zod";
import { twilioFields } from "./channels";

/**
 * WhatsApp through the salon's own Twilio account (Phase 18E): Settings → Channels → WhatsApp, provider "Twilio".
 * A salon sends WhatsApp through Meta (its own number, Embedded Signup) or through Twilio, never both.
 */
export const WA_PROVIDERS = ["meta", "twilio"] as const;
export type WaProvider = (typeof WA_PROVIDERS)[number];

/** A Content template's SID (Twilio Console → Content Template Builder): HX and 32 hex digits. */
export const twilioContentSid = z.string().trim().regex(/^HX[0-9a-fA-F]{32}$/, "The Content SID starts with HX and has 34 characters");

/**
 * PUT /whatsapp/twilio: the account's keys (or, with `reuseSms`, the keys of the salon's Twilio account for texts,
 * which stay on the server) and the WhatsApp sender: a number enabled for WhatsApp in Twilio, or a Messaging Service.
 */
export const waTwilioConnectSchema = z
  .object({
    reuseSms: z.boolean().default(false),
    accountSid: twilioFields.accountSid.optional(),
    authToken: twilioFields.authToken.optional(),
    from: twilioFields.from,
  })
  .superRefine((d, ctx) => {
    for (const k of ["accountSid", "authToken"] as const) {
      if (!d.reuseSms && !d[k]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "Required" });
      if (d.reuseSms && d[k] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "Not used when the texts' Twilio account is reused" });
    }
  });
export type WaTwilioConnectInput = z.infer<typeof waTwilioConnectSchema>;

/** One event's Content template: its SID and the salon's word behind each of its variables, {{1}} first. */
export const waTwilioContentItemSchema = z.object({
  contentSid: twilioContentSid,
  variables: z.array(z.string().trim().regex(/^[a-z_]{1,40}$/, "Pick one of the event's words")).max(10, "At most 10 variables"),
});
export type WaTwilioContentItem = z.infer<typeof waTwilioContentItemSchema>;

/** PUT /whatsapp/twilio/content: every event's template (an event left out has none; its messages go another way). */
export const waTwilioContentSchema = z.object({
  content: z.record(z.string().regex(/^[a-z0-9_]{1,40}$/), waTwilioContentItemSchema).refine((m) => Object.keys(m).length <= 60, "Too many events"),
});
export type WaTwilioContentInput = z.infer<typeof waTwilioContentSchema>;

/** POST /whatsapp/twilio/test: one WhatsApp message to this number. */
export const waTwilioTestSchema = z.object({
  to: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +14165550100"),
});

/** GET /whatsapp/twilio */
export interface WaTwilioView {
  /** CHANNELS_MODE=fake: nothing leaves this server. */
  fake: boolean;
  connected: boolean;
  /** The account, shortened (AC…1234); never the auth token. */
  account: string | null;
  /** The WhatsApp sender: an E.164 number or a Messaging Service SID. */
  from: string | null;
  connectedAt: string | null;
  /** Where Twilio posts incoming WhatsApp messages and status callbacks: set on the sender in Twilio. */
  inboundUrl: string;
  /** The salon's texts go through a Twilio account whose keys can be reused here. */
  smsTwilio: boolean;
  /** The salon's WhatsApp goes through Meta now: Twilio can't be connected until that is disconnected. */
  metaConnected: boolean;
  /** Each event's Content template. */
  content: Record<string, WaTwilioContentItem>;
  /** The events a template can be set for, with the words each may use. */
  events: { event: string; audience: "client" | "team"; words: string[] }[];
}
