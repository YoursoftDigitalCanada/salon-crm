import { z } from "zod";

/**
 * The Inbox (PLAN.md §2J "unified two-way client conversations … with assign/close/snooze, quick replies", review log
 * #49): what clients send to the salon's number or bots, and the team's replies. WhatsApp joined in Phase 11 (review
 * log #59); email replies reach the salon's own mailbox.
 */
export const INBOX_CHANNELS = ["sms", "whatsapp", "telegram", "viber"] as const;
export type InboxChannel = (typeof INBOX_CHANNELS)[number];
/**
 * Where the team can start a conversation from a client's profile. Not WhatsApp: outside the 24 hours after a client
 * last wrote, WhatsApp takes only approved templates, so a WhatsApp conversation starts when the client writes.
 */
export const INBOX_START_CHANNELS = ["sms", "telegram", "viber"] as const;
/** WhatsApp's customer service window: free replies only within 24 hours of the client's last message (Meta's rule). */
export const WA_REPLY_WINDOW_MS = 24 * 3_600_000;
export const CONVERSATION_STATUSES = ["open", "snoozed", "closed"] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/** A reply: what one text can carry before the provider splits it many times (10 SMS parts), and Telegram's 4096. */
export const INBOX_REPLY_MAX = 1600;
export const QUICK_REPLY_LIMITS = { title: 60, body: 1000 } as const;
/** Snoozed for at most 30 days. */
export const SNOOZE_MAX_DAYS = 30;

/**
 * A client's whole message, read as a keyword (CASL s.11: a way out that is simple and quick): case, spaces, accents and
 * punctuation aside, after NFKC (full-width and other look-alike letters count as the plain ones). On WhatsApp,
 * Telegram and Viber only clear opt-out words count (Phase 17 review item 3): STOP, STOPALL, UNSUBSCRIBE and the French
 * ARRÊT, ARRÊTER and DÉSABONNER; "Cancel" there is a client wanting to cancel a booking, for the bot or the team. A text
 * message also takes Twilio's own list (CANCEL, END, QUIT), which a Twilio number answers itself. "YES" is left out, a
 * client says it to confirm a booking. START, UNSTOP and the French RECOMMENCER opt back in.
 */
export const STOP_WORDS = ["STOP", "STOPALL", "UNSUBSCRIBE", "ARRET", "ARRETER", "DESABONNER"] as const;
/** Twilio's opt-out words that only a text message reads as STOP. */
export const SMS_STOP_WORDS = ["CANCEL", "END", "QUIT"] as const;
export const START_WORDS = ["START", "UNSTOP", "RECOMMENCER"] as const;
/** The French keywords, so the answer to one can be in French. */
export const FRENCH_KEYWORDS = ["ARRET", "ARRETER", "DESABONNER", "RECOMMENCER"] as const;

/** The message as a keyword would be compared: NFKC, no accents, letters only, upper case. */
export function keywordWord(text: string): string {
  return text
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z]/g, "")
    .toUpperCase();
}

/** STOP or START, on this channel (default: a chat channel, where Twilio's CANCEL/END/QUIT aren't opt-outs). */
export function keywordOf(text: string, channel: InboxChannel | "chat" = "chat"): "stop" | "start" | null {
  // Telegram's "/start" (with or without a link's code) is what opening a bot sends, not a consent to marketing.
  if (/^\s*\/start(?:@\w+)?(?:\s|$)/i.test(text)) return null;
  const w = keywordWord(text);
  if ((STOP_WORDS as readonly string[]).includes(w)) return "stop";
  if (channel === "sms" && (SMS_STOP_WORDS as readonly string[]).includes(w)) return "stop";
  if ((START_WORDS as readonly string[]).includes(w)) return "start";
  return null;
}

/** GET /inbox */
export const inboxListQuerySchema = z.object({
  status: z.enum([...CONVERSATION_STATUSES, "all"]).default("open"),
  channel: z.enum(INBOX_CHANNELS).optional(),
  assigned: z.enum(["me", "unassigned", "any"]).default("any"),
  q: z.string().trim().max(100).optional(),
  /** The last conversation's lastMessageAt and id of the page before ("2026-12-08T10:00:00.000Z_<uuid>"). */
  cursor: z.string().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type InboxListQuery = z.infer<typeof inboxListQuerySchema>;

/** GET /inbox/:id/messages: older ones, before a message's id. */
export const inboxMessagesQuerySchema = z.object({
  before: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type InboxMessagesQuery = z.infer<typeof inboxMessagesQuerySchema>;

/** POST /inbox/:id/messages */
export const inboxReplySchema = z.object({
  body: z.string().trim().min(1, "Write a reply").max(INBOX_REPLY_MAX, `At most ${INBOX_REPLY_MAX} characters`),
});
export type InboxReply = z.infer<typeof inboxReplySchema>;

/** PATCH /inbox/:id: one change at a time (open, close, snooze, assign, link to a client, pause or resume the bot). */
export const conversationUpdateSchema = z
  .object({
    status: z.enum(["open", "closed"]).optional(),
    snoozedUntil: z.string().datetime({ offset: true, message: "Pick a date and time" }).optional(),
    assigneeUserId: z.string().uuid().nullable().optional(),
    clientId: z.string().uuid().nullable().optional(),
    /** WhatsApp with AI replies on (review log #62): hand the chat to the team (the bot stays quiet), or back to the bot. */
    bot: z.enum(["pause", "resume"]).optional(),
  })
  .refine((d) => Object.values(d).filter((v) => v !== undefined).length === 1, { message: "Change one thing at a time" });
export type ConversationUpdate = z.infer<typeof conversationUpdateSchema>;

/** POST /inbox: the conversation with a client on a channel, started from their profile (found if it exists). */
export const conversationStartSchema = z.object({
  clientId: z.string().uuid(),
  channel: z.enum(INBOX_START_CHANNELS),
});
export type ConversationStart = z.infer<typeof conversationStartSchema>;

/** POST/PUT /inbox/quick-replies */
export const quickReplySaveSchema = z.object({
  title: z.string().trim().min(1, "Give it a name").max(QUICK_REPLY_LIMITS.title, `At most ${QUICK_REPLY_LIMITS.title} characters`),
  body: z.string().trim().min(1, "Write the reply").max(QUICK_REPLY_LIMITS.body, `At most ${QUICK_REPLY_LIMITS.body} characters`),
});
export type QuickReplySave = z.infer<typeof quickReplySaveSchema>;
