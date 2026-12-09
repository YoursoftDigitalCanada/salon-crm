import { z } from "zod";

/**
 * Campaigns (PLAN.md §2I "Marketing campaigns: pick a segment → template → schedule → delivery/open stats", §9
 * campaign.send, review log #47): one message, written by the salon, to the clients of a segment (or every client), by
 * one channel, now or at a time it picks. Marketing: it goes only to clients who consent (CASL, review log #44). On
 * WhatsApp, only to clients who opted in to it, as an approved template, under Meta's daily limit (review log #70).
 * Phase 13 ("campaign dialer"): `voice`, an AI call to each client. Its body is the call's purpose and instructions for
 * the AI (no subject, no {{words}}: the AI knows whom it calls); the outbound dialer places the calls.
 */
export const CAMPAIGN_CHANNELS = ["email", "sms", "telegram", "viber", "whatsapp", "voice"] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

/** draft → scheduled (or straight to sending) → sending → sent. A scheduled one can go back to draft. */
export const CAMPAIGN_STATUSES = ["draft", "scheduled", "sending", "sent"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** The words a campaign may use: each client's own, and the salon's name. */
export const CAMPAIGN_WORDS = ["first_name", "client_name", "salon"] as const;

/** An email's subject; an email's text; a text message's (4 SMS parts before the salon's details and the way out). */
export const CAMPAIGN_LIMITS = { name: 120, subject: 150, email: 5000, text: 640, voice: 1000 } as const;
/** The most a campaign's body may hold on a channel. */
export const campaignBodyLimit = (channel: CampaignChannel) => (channel === "email" ? CAMPAIGN_LIMITS.email : channel === "voice" ? CAMPAIGN_LIMITS.voice : CAMPAIGN_LIMITS.text);
/** How far ahead one can be scheduled. */
export const CAMPAIGN_MAX_AHEAD_DAYS = 365;

const WORD = /\{\{\s*([a-z_]+)\s*\}\}/g;
/** The `{{words}}` a campaign's text uses that it can't fill (empty when it's fine), stray braces included. */
export function campaignUnknownWords(text: string): string[] {
  const allowed = new Set<string>(CAMPAIGN_WORDS);
  const bad = new Set<string>();
  for (const m of text.matchAll(WORD)) if (!allowed.has(m[1]!)) bad.add(m[1]!);
  const stray = text.replace(WORD, "");
  if (/\{\{|\}\}/.test(stray)) bad.add(stray.match(/\{\{[^}]*\}?\}?|\}\}/)![0]);
  return [...bad];
}

/** POST /campaigns and PUT /campaigns/:id: the whole campaign (a draft or a scheduled one). */
export const campaignSaveSchema = z
  .object({
    name: z.string().trim().min(1, "Give it a name").max(CAMPAIGN_LIMITS.name, `At most ${CAMPAIGN_LIMITS.name} characters`),
    /** null: every client. */
    segmentId: z.string().uuid("Choose one from the list").nullable().default(null),
    channel: z.enum(CAMPAIGN_CHANNELS),
    subject: z
      .string()
      .trim()
      .max(CAMPAIGN_LIMITS.subject, `At most ${CAMPAIGN_LIMITS.subject} characters`)
      // A mail header: no line breaks (Phase 18B).
      .regex(/^[^\r\n]*$/, "No line breaks")
      .nullable()
      .default(null)
      .transform((s) => s || null),
    body: z.string().trim().min(1, "Write the message"),
    /** The salon's template it started from, if any (its words are copied; changing the template later doesn't change it). */
    templateId: z.string().uuid().nullable().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.channel === "email" && !c.subject) ctx.addIssue({ code: "custom", path: ["subject"], message: "An email needs a subject" });
    const max = campaignBodyLimit(c.channel);
    if (c.body.length > max) ctx.addIssue({ code: "custom", path: ["body"], message: `At most ${max} characters` });
    if (c.channel === "voice") {
      if (/\{\{|\}\}/.test(c.body)) ctx.addIssue({ code: "custom", path: ["body"], message: "Write the call's purpose plainly, without {{words}}: the AI knows whom it is calling" });
      return;
    }
    for (const [field, text] of [["subject", c.subject ?? ""], ["body", c.body]] as const) {
      const bad = campaignUnknownWords(text);
      if (bad.length) ctx.addIssue({ code: "custom", path: [field], message: `Unknown words: ${bad.join(", ")}. Use ${CAMPAIGN_WORDS.map((w) => `{{${w}}}`).join(", ")}` });
    }
  })
  .transform((c) => ({ ...c, subject: c.channel === "email" ? c.subject : null, templateId: c.channel === "voice" ? null : c.templateId }));
export type CampaignSave = z.infer<typeof campaignSaveSchema>;

/** POST /campaigns/:id/send: now (at null), or at a time to come. */
export const campaignSendSchema = z.object({
  at: z.string().datetime({ offset: true, message: "Pick a date and time" }).nullable().default(null),
});
export type CampaignSend = z.infer<typeof campaignSendSchema>;

/** GET /campaigns/audience: how many a segment reaches by a channel, before it's sent. */
export const campaignAudienceQuerySchema = z.object({
  segmentId: z.string().uuid().optional(),
  channel: z.enum(CAMPAIGN_CHANNELS),
});
export type CampaignAudienceQuery = z.infer<typeof campaignAudienceQuerySchema>;

/** GET /campaigns/:id/recipients */
export const campaignRecipientsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type CampaignRecipientsQuery = z.infer<typeof campaignRecipientsQuerySchema>;
