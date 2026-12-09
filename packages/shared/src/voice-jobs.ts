/**
 * Phase 13: the jobs the voice service, the worker and the API hand each other (PLAN.md §9 voice.dial, voice.post_call,
 * voice.missed_call; review log #74). All carry `tenantId` (PLAN.md §4). Queues share Redis and QUEUE_PREFIX.
 */

/** The worker's queue: post-call pipeline, the dialler and the scans that queue calls. */
export const VOICE_QUEUE = "voice";
/** The API's queue: WhatsApp (or text) messages about calls, composed and logged by the API's messaging module. */
export const VOICE_MESSAGES_QUEUE = "voice-messages";

/** One finished turn of a call, from the realtime session's transcripts. */
export interface CallSegment {
  speaker: "caller" | "agent";
  text: string;
  /** From the call's answer. */
  startMs: number;
  endMs: number;
}

export type VoiceJob =
  | { kind: "post_call"; tenantId: string; callId: string; segments: CallSegment[] }
  | { kind: "dial" }
  | { kind: "staff_absence" }
  | { kind: "reminder_escalate" }
  | { kind: "waitlist_call" };

/**
 * A message about a call: `missed_call` ("sorry we missed you"), `call_voicemail` (we left a voicemail),
 * `call_follow_up` (after an AI call that needs a follow-up). Sent once per dedupe key.
 */
export const VOICE_MESSAGE_KINDS = ["missed_call", "call_voicemail", "call_follow_up"] as const;
export type VoiceMessageKind = (typeof VOICE_MESSAGE_KINDS)[number];
export interface VoiceMessageJob {
  tenantId: string;
  kind: VoiceMessageKind;
  /** The caller's or client's number (E.164). */
  phone: string;
  clientId: string | null;
  callId: string | null;
  dedupeKey: string;
}

/** Outbound reasons that invite a purchase (CASL-style marketing): consent and DND apply (review log #52, Phase 13). */
export const MARKETING_CALL_REASONS = ["REACTIVATION", "REBOOK_DUE", "BIRTHDAY", "CAMPAIGN"] as const;

/**
 * Promotional calls (review items 1 and 8): the marketing reasons, and a workflow's manual / lead follow-up call. Only
 * these need marketing consent and respect DND: TRAI's DND registry covers promotional calls (PLAN.md:160); a call
 * about the client's own booking, payment or package is transactional. (Moved here from the worker's dial.ts so the
 * API can tell a promotional call's voicemail message from a service one's.)
 */
export const PROMOTIONAL_WORKFLOW_CALL_REASONS = ["MANUAL", "LEAD_FOLLOW_UP"] as const;
export function isPromotionalCall(o: { reason: string; source: string }): boolean {
  if ((MARKETING_CALL_REASONS as readonly string[]).includes(o.reason)) return true;
  return o.source === "workflow" && (PROMOTIONAL_WORKFLOW_CALL_REASONS as readonly string[]).includes(o.reason);
}

/**
 * Coordinator's decision (Phase 13 review, the stricter reading while the CRTC Unsolicited Telecommunications Rules are
 * to be confirmed with the user): a salon in Canada makes promotional AI calls, and sends the marketing message after
 * one, only with the client's express consent; implied consent from a paid visit doesn't count. Other countries
 * (India: TRAI) are unchanged.
 */
export const expressConsentOnly = (country: string | null | undefined) => (country ?? "").toUpperCase() === "CA";

/** What a promotional call's consent reads on the client. */
export interface CallConsentFields {
  optInMarketing: boolean;
  marketingUnsubscribedAt: Date | null;
  lastVisitAt: Date | null;
}
export type CallConsent = { ok: true; basis: "express" | "implied" } | { ok: false; reason: string };
export const NO_EXPRESS_CALL_CONSENT = "No express consent to marketing calls (Canada: a past visit isn't enough)";
export const NO_CALL_CONSENT = "No consent to marketing: no opt-in, and no purchase in the last two years";

/** s.10(10)(a): a purchase counts from the start of the same day two years before (UTC). */
export function callImpliedSince(now: number): Date {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(d.getUTCFullYear() - 2);
  return d;
}

/**
 * The one rule for a promotional AI call's consent, read by the API when a voice campaign goes out and by voice.dial
 * when the call is dialled (Phase 13 review). CASL: express consent (a call has no opt-in of its own, so the general
 * marketing opt-in), else a paid visit in the last two years, ended by an unsubscribe. In Canada express consent only
 * (expressConsentOnly, the coordinator's stricter reading, to be confirmed with the user).
 */
export function callConsentOf(c: CallConsentFields, now: number, country: string | null | undefined): CallConsent {
  if (c.optInMarketing) return { ok: true, basis: "express" };
  if (c.marketingUnsubscribedAt) return { ok: false, reason: "The client unsubscribed" };
  if (expressConsentOnly(country)) return { ok: false, reason: NO_EXPRESS_CALL_CONSENT };
  if (c.lastVisitAt && c.lastVisitAt >= callImpliedSince(now)) return { ok: true, basis: "implied" };
  return { ok: false, reason: NO_CALL_CONSENT };
}

/** The voice service's Twilio callbacks for calls the AI places (signed by Twilio over the full URL with its query). */
export const OUTBOUND_TWIML_PATH = "/api/v1/twilio/outbound";
export const OUTBOUND_STATUS_PATH = "/api/v1/twilio/outbound-status";
/**
 * Phase 18A: the owner's test call (POST /channels/voice/test-call): the salon's AI receptionist rings the owner's own
 * phone from one of the salon's own Twilio numbers. Its TwiML and status callbacks, as the outbound ones.
 */
export const TEST_CALL_TWIML_PATH = "/api/v1/twilio/test-call";
export const TEST_CALL_STATUS_PATH = "/api/v1/twilio/test-call-status";
export const outboundCallbackUrl =(publicBaseUrl: string, path: string, tenantId: string, callId: string) => `${publicBaseUrl.replace(/\/$/, "")}${path}?tenant=${tenantId}&call=${callId}`;

/** A busy or unanswered call is tried again this much later (PLAN.md §9 voice.dial: "busy/no answer → +2h, max 3"). */
export const OUTBOUND_RETRY_AFTER_MS = 2 * 3_600_000;
