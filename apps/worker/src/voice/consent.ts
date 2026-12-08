// May the AI call this client for a marketing reason (reactivation, rebook due, birthday, campaign)? Since the Phase 13
// review the rule itself is @salon/shared callConsentOf (the API reads the same one at a voice campaign's send). Copied from
// apps/api/src/modules/messaging/marketing-consent.service.ts (consentOf, impliedSince; CASL: express consent, else a
// paid visit in the last two years, and an unsubscribe ends implied consent). Changed: a call has no channel opt-in of
// its own (marketing_consents records marketing, email, sms and whatsapp only), so only the general marketing opt-in
// counts as express consent. Reminders, no-shows, waitlist offers, callbacks and other service calls need none.
import { callConsentOf, callImpliedSince, type CallConsent, type CallConsentFields, NO_EXPRESS_CALL_CONSENT } from "@salon/shared";

export type VoiceConsentFields = CallConsentFields;
export type VoiceConsent = CallConsent;
export const impliedSince = callImpliedSince;
/** Express consent only for a promotional call from a salon in Canada (Phase 13 review item 5). */
export const NO_EXPRESS_CONSENT = NO_EXPRESS_CALL_CONSENT;

/** The shared rule (@salon/shared callConsentOf), with Canada's express-only reading as an option. */
export function voiceConsentOf(c: VoiceConsentFields, now = Date.now(), opts: { expressOnly?: boolean } = {}): VoiceConsent {
  return callConsentOf(c, now, opts.expressOnly ? "CA" : null);
}
