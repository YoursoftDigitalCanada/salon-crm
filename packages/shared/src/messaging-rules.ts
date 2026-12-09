import { z } from "zod";

/*
 * Phase 18F: Settings → Messaging rules. The salon owner's controls over the messages that go to clients by themselves
 * (reminders, confirmations, waitlist offers, review requests, workflows, campaigns, call follow-ups):
 *   - automatedOn: the main switch. Off: none of them goes out, on any channel; each is kept in the message log as not
 *     sent, with the reason. What is never held (by the switch, the hours or the limits): RULES_EXEMPT_EVENTS, and every
 *     message to the salon's own team.
 *   - smsHours: when texts may go, per day of the week (0 Sunday … 6 Saturday, as business_hours), in the salon's time
 *     zone (the branch's for a message about a visit). A time may run past midnight (22:00–02:00).
 *   - smsCaps: at most this many automated texts a day for the salon, and a day / a week (Monday to Sunday) for one
 *     client; null is no limit. Over a limit a text is not sent (logged with the reason).
 *   - daySchedule: per day of the week, which channels automated client messages use: email or not, and the chat
 *     channels in order (the first one the client can be reached on and the salon has connected).
 */

/** "HH:MM", 00:00 to 23:59. */
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
/** An end: "HH:MM", or 24:00 for the end of the day ("00:00" is read the same). */
const clockEnd = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/, "Use HH:MM");

export const smsHoursRangeSchema = z.object({ from: clock, to: clockEnd });
export type SmsHoursRange = z.infer<typeof smsHoursRangeSchema>;

/** The chat channels a day's order may name. Telegram and Viber are the client's own choice (see clientChannels). */
export const RULE_CHAT_CHANNELS = ["whatsapp", "sms"] as const;
export type RuleChatChannel = (typeof RULE_CHAT_CHANNELS)[number];

const cap = z
  .number({ invalid_type_error: "A whole number" })
  .int("A whole number")
  .min(0, "0 or more")
  .max(100_000, "At most 100000")
  .nullable();

export const daySchemeSchema = z.object({
  email: z.boolean(),
  chat: z.array(z.enum(RULE_CHAT_CHANNELS)).max(RULE_CHAT_CHANNELS.length),
});
export type DayScheme = z.infer<typeof daySchemeSchema>;

const WEEK = 7;
const DAY_MIN = 1440;
const WEEK_MIN = WEEK * DAY_MIN;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * A day's times as minutes of the week [start, end), Sunday 00:00 = 0. An end at or before the start runs into the next
 * day (22:00–02:00), an end of 00:00 or 24:00 is midnight. Null for an empty time (start = end).
 */
export function weekInterval(weekday: number, r: SmsHoursRange): { start: number; end: number } | null {
  const from = minutesOf(r.from);
  const to = r.to === "24:00" || r.to === "00:00" ? DAY_MIN : minutesOf(r.to);
  if (to === from) return null;
  const start = weekday * DAY_MIN + from;
  return { start, end: start + (to > from ? to - from : to + DAY_MIN - from) };
}

/** Every time of the week, split at the week's end (Saturday night into Sunday) so each lies inside [0, WEEK_MIN). */
export function weekIntervals(days: readonly (readonly SmsHoursRange[])[]): { start: number; end: number; day: number; index: number }[] {
  const out: { start: number; end: number; day: number; index: number }[] = [];
  days.forEach((ranges, day) =>
    ranges.forEach((r, index) => {
      const w = weekInterval(day, r);
      if (!w) return;
      if (w.end <= WEEK_MIN) out.push({ ...w, day, index });
      else out.push({ start: w.start, end: WEEK_MIN, day, index }, { start: 0, end: w.end - WEEK_MIN, day, index });
    }),
  );
  return out;
}

/** Is this minute of the week inside one of the times? */
export const inWeekIntervals = (days: readonly (readonly SmsHoursRange[])[], minuteOfWeek: number) =>
  weekIntervals(days).some((w) => minuteOfWeek >= w.start && minuteOfWeek < w.end);

export const messagingRulesSchema = z
  .object({
    automatedOn: z.boolean(),
    smsHours: z.object({
      enabled: z.boolean(),
      days: z.array(z.array(smsHoursRangeSchema).max(4, "At most 4 times a day")).length(WEEK),
    }),
    smsCaps: z.object({ perDay: cap, perClientDay: cap, perClientWeek: cap }),
    daySchedule: z.object({ enabled: z.boolean(), days: z.array(daySchemeSchema).length(WEEK) }),
  })
  .superRefine((d, ctx) => {
    d.smsHours.days.forEach((ranges, day) =>
      ranges.forEach((r, i) => {
        if (!weekInterval(day, r)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smsHours", "days", day, i, "to"], message: "The end must differ from the start" });
      }),
    );
    // Overlaps, including a time that runs past midnight into the next day's (and Saturday night into Sunday).
    const all = weekIntervals(d.smsHours.days).sort((a, b) => a.start - b.start);
    const flagged = new Set<string>();
    let reach: { end: number; day: number; index: number } | null = null;
    for (const b of all) {
      if (reach && b.start < reach.end && !(reach.day === b.day && reach.index === b.index)) {
        const key = `${b.day}.${b.index}`;
        if (!flagged.has(key)) {
          flagged.add(key);
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smsHours", "days", b.day, b.index, "from"], message: "Overlaps another time" });
        }
      }
      if (!reach || b.end > reach.end) reach = { end: b.end, day: b.day, index: b.index };
    }
    if (d.smsHours.enabled && !weekIntervals(d.smsHours.days).length)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smsHours", "days"], message: "Add at least one time, or turn sending hours off" });
    const c = d.smsCaps;
    if (c.perClientDay !== null && c.perClientWeek !== null && c.perClientDay > c.perClientWeek)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["smsCaps", "perClientDay"], message: "Can't be more than the weekly limit" });
    d.daySchedule.days.forEach((s, day) => {
      if (new Set(s.chat).size !== s.chat.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["daySchedule", "days", day, "chat"], message: "A channel is named twice" });
    });
  });
export type MessagingRules = z.infer<typeof messagingRulesSchema>;

const nine = [{ from: "09:00", to: "20:00" }];
/** Nothing held: everything goes as before Phase 18F until the owner changes it. */
export const MESSAGING_RULES_DEFAULTS: MessagingRules = {
  automatedOn: true,
  smsHours: { enabled: false, days: [[], nine, nine, nine, nine, nine, nine] },
  smsCaps: { perDay: null, perClientDay: null, perClientWeek: null },
  daySchedule: { enabled: false, days: Array.from({ length: WEEK }, () => ({ email: true, chat: ["whatsapp", "sms"] as RuleChatChannel[] })) },
};

/** GET /messaging/rules: the rules, and the one text sender the salon has (Settings → Channels), if any. */
export type MessagingRulesView = MessagingRules & {
  smsSender: { provider: "twilio" | "msg91"; hint: string | null } | null;
  timezone: string;
};

/**
 * Never held by the switch, the SMS hours or the limits: what the client asked for or is answering (a receipt for their
 * own payment, a link asked for on the phone, the WhatsApp bot's and the team's replies, a payment link the desk sends),
 * and the channel test. Messages to the salon's own team are never held either.
 */
export const RULES_EXEMPT_EVENTS = ["payment_receipt", "call_link", "inbox_reply", "payment_link", "channel_test", "whatsapp_reply"] as const;
/** A text outside the SMS hours that is still sent now: it is only of use now (the visit within the hour, a held time). */
export const RULES_URGENT_EVENTS = ["reminder_1h", "running_late", "waitlist_offer"] as const;
/** A change to a visit: when the next allowed time is at or after the visit, sent now (the client must know first). */
export const RULES_VISIT_CHANGE_EVENTS = ["booking_confirmed", "booking_rescheduled", "booking_cancelled"] as const;
