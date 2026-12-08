// May the AI call this client for a marketing reason (reactivation, rebook due, birthday, campaign)? Copied from
// apps/api/src/modules/messaging/marketing-consent.service.ts (consentOf, impliedSince; CASL: express consent, else a
// paid visit in the last two years, and an unsubscribe ends implied consent). Changed: a call has no channel opt-in of
// its own (marketing_consents records marketing, email, sms and whatsapp only), so only the general marketing opt-in
// counts as express consent. Reminders, no-shows, waitlist offers, callbacks and other service calls need none.
export interface VoiceConsentFields {
  optInMarketing: boolean;
  marketingUnsubscribedAt: Date | null;
  lastVisitAt: Date | null;
}

export type VoiceConsent = { ok: true; basis: "express" | "implied" } | { ok: false; reason: string };

/** s.10(10)(a): a purchase counts from the start of the same day two years before (UTC). */
export function impliedSince(now: number): Date {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(d.getUTCFullYear() - 2);
  return d;
}

export function voiceConsentOf(c: VoiceConsentFields, now = Date.now()): VoiceConsent {
  if (c.optInMarketing) return { ok: true, basis: "express" };
  if (c.marketingUnsubscribedAt) return { ok: false, reason: "The client unsubscribed" };
  if (c.lastVisitAt && c.lastVisitAt >= impliedSince(now)) return { ok: true, basis: "implied" };
  return { ok: false, reason: "No consent to marketing: no opt-in, and no purchase in the last two years" };
}
