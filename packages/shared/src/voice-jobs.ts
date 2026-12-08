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

/** The voice service's Twilio callbacks for calls the AI places (signed by Twilio over the full URL with its query). */
export const OUTBOUND_TWIML_PATH = "/api/v1/twilio/outbound";
export const OUTBOUND_STATUS_PATH = "/api/v1/twilio/outbound-status";
export const outboundCallbackUrl = (publicBaseUrl: string, path: string, tenantId: string, callId: string) => `${publicBaseUrl.replace(/\/$/, "")}${path}?tenant=${tenantId}&call=${callId}`;

/** A busy or unanswered call is tried again this much later (PLAN.md §9 voice.dial: "busy/no answer → +2h, max 3"). */
export const OUTBOUND_RETRY_AFTER_MS = 2 * 3_600_000;
