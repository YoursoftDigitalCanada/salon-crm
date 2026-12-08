// Phase 13 review: one consent rule for an AI marketing call, used by the API at send time and by the dialler at dial
// time (coordinator point 1), and which calls are promotional (review item 2 orders the dialler by it).
import { callConsentOf, callImpliedSince, expressConsentOnly, isPromotionalCall, NO_CALL_CONSENT, NO_EXPRESS_CALL_CONSENT } from "../src";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const base = { optInMarketing: false, marketingUnsubscribedAt: null, lastVisitAt: null };

describe("isPromotionalCall", () => {
  it("campaign, reactivation, rebook-due and birthday calls; a workflow's manual or lead follow-up call", () => {
    for (const reason of ["CAMPAIGN", "REACTIVATION", "REBOOK_DUE", "BIRTHDAY"]) expect([reason, isPromotionalCall({ reason, source: "manual" })]).toEqual([reason, true]);
    expect(isPromotionalCall({ reason: "MANUAL", source: "workflow" })).toBe(true);
    expect(isPromotionalCall({ reason: "LEAD_FOLLOW_UP", source: "workflow" })).toBe(true);
    expect(isPromotionalCall({ reason: "MANUAL", source: "manual" })).toBe(false);
    for (const reason of ["REMINDER", "FEEDBACK", "MISSED_CALL_CALLBACK", "NO_SHOW", "WAITLIST_OFFER"]) expect([reason, isPromotionalCall({ reason, source: "workflow" })]).toEqual([reason, false]);
  });
});

describe("callConsentOf", () => {
  it("express opt-in: yes everywhere", () => {
    for (const country of ["CA", "IN", null]) expect(callConsentOf({ ...base, optInMarketing: true }, NOW, country)).toEqual({ ok: true, basis: "express" });
  });

  it("a visit in the last two years: yes in India and elsewhere, no in Canada (express consent only)", () => {
    const visited = { ...base, lastVisitAt: new Date(NOW - 30 * 86_400_000) };
    expect(callConsentOf(visited, NOW, "IN")).toEqual({ ok: true, basis: "implied" });
    expect(callConsentOf(visited, NOW, null)).toEqual({ ok: true, basis: "implied" });
    expect(callConsentOf(visited, NOW, "CA")).toEqual({ ok: false, reason: NO_EXPRESS_CALL_CONSENT });
    expect(callConsentOf(visited, NOW, "ca")).toEqual({ ok: false, reason: NO_EXPRESS_CALL_CONSENT });
  });

  it("a visit before the two years, or none: no", () => {
    const since = callImpliedSince(NOW);
    expect(callConsentOf({ ...base, lastVisitAt: since }, NOW, "IN").ok).toBe(true);
    expect(callConsentOf({ ...base, lastVisitAt: new Date(since.getTime() - 1) }, NOW, "IN")).toEqual({ ok: false, reason: NO_CALL_CONSENT });
    expect(callConsentOf(base, NOW, "IN")).toEqual({ ok: false, reason: NO_CALL_CONSENT });
  });

  it("an unsubscribe wins over a visit", () => {
    expect(callConsentOf({ ...base, marketingUnsubscribedAt: new Date(NOW - 1000), lastVisitAt: new Date(NOW - 1000) }, NOW, "IN")).toEqual({ ok: false, reason: "The client unsubscribed" });
  });

  it("expressConsentOnly: Canada only", () => {
    expect([expressConsentOnly("CA"), expressConsentOnly("ca"), expressConsentOnly("IN"), expressConsentOnly("US")]).toEqual([true, true, false, false]);
  });
});
