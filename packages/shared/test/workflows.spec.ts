import { callReasonAllowed, callReasonToOutbound, WORKFLOW_CALL_REASONS, WORKFLOW_PRESETS, WORKFLOW_TRIGGERS, workflowSaveSchema } from "../src/workflows";

const base = { name: "Birthday", triggerType: "client.birthday", steps: [{ type: "send_message", event: "birthday" }] };
const paths = (body: unknown) => {
  const r = workflowSaveSchema.safeParse(body);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};

describe("workflow rules", () => {
  it("takes a sound workflow, filling the defaults", () => {
    expect(workflowSaveSchema.parse(base)).toEqual({ ...base, triggerConfig: {}, conditions: [], isActive: false });
    expect(workflowSaveSchema.parse({ ...base, steps: [{ type: "create_task", title: " Call " }] }).steps).toEqual([{ type: "create_task", title: "Call", dueInHours: null }]);
  });
  it("refuses what can't run", () => {
    expect(paths({ ...base, steps: [{ type: "send_message", event: "thank_you" }] })).toEqual(["steps.0.event"]);
    expect(paths({ ...base, triggerType: "client.no_visit" })).toEqual(["triggerConfig.days"]);
    expect(paths({ ...base, triggerType: "client.no_visit", triggerConfig: { days: 731 } })).toEqual(["triggerConfig.days"]);
    expect(paths({ ...base, steps: [...base.steps, { type: "wait", hours: 1 }] })).toEqual(["steps.1"]);
    expect(paths({ ...base, steps: [{ type: "wait", hours: 0 }, ...base.steps] })).toEqual(["steps.0.hours"]);
    expect(paths({ ...base, steps: Array(9).fill(base.steps[0]) })).toEqual(["steps"]);
    expect(paths({ ...base, conditions: [{ type: "has_tag", tagId: "nope" }] })).toEqual(["conditions.0.tagId"]);
    expect(paths({ ...base, triggerType: "lead.created" })).toEqual(["triggerType"]);
  });
  it("the ready-made workflows are valid ones", () => {
    for (const p of Object.values(WORKFLOW_PRESETS)) expect(paths({ name: "x", ...p })).toEqual([]);
  });
  it("WhatsApp and AI call steps: a known message or reason; thank-you and feedback only after a visit", () => {
    const base = { name: "x", triggerType: "appointment.completed" as const };
    expect(workflowSaveSchema.safeParse({ ...base, steps: [{ type: "send_whatsapp", event: "thank_you" }, { type: "ai_call", reason: "feedback" }] }).success).toBe(true);
    expect(workflowSaveSchema.safeParse({ ...base, steps: [{ type: "ai_call", reason: "upsell" }] }).success).toBe(false);
    expect(workflowSaveSchema.safeParse({ ...base, steps: [{ type: "send_whatsapp", event: "new_booking" }] }).success).toBe(false);
    const late = workflowSaveSchema.safeParse({ ...base, triggerType: "client.no_visit", triggerConfig: { days: 30 }, steps: [{ type: "ai_call", reason: "feedback" }, { type: "ai_call", reason: "reactivation" }] });
    expect(late.success ? [] : late.error.issues.map((i) => [i.path.join("."), i.message])).toEqual([["steps.0.reason", "A feedback call can only follow a finished visit"]]);
  });
});

describe("AI call reasons (Phase 13)", () => {
  it("has all fourteen outbound reasons, each mapping to its outbound_calls reason", () => {
    expect(WORKFLOW_CALL_REASONS).toHaveLength(14);
    expect(WORKFLOW_CALL_REASONS.map(callReasonToOutbound)).toEqual([
      "REACTIVATION",
      "FEEDBACK",
      "REBOOK_DUE",
      "REMINDER",
      "NO_SHOW",
      "WAITLIST_OFFER",
      "LEAD_FOLLOW_UP",
      "MISSED_CALL_CALLBACK",
      "STAFF_ABSENCE_RESCHEDULE",
      "PAYMENT_DUE",
      "PACKAGE_EXPIRY",
      "BIRTHDAY",
      "CAMPAIGN",
      "MANUAL",
    ]);
  });
  it("lets each reason follow only the triggers that name what it is about", () => {
    const ok = (reason: (typeof WORKFLOW_CALL_REASONS)[number], triggerType: string, days?: number) =>
      workflowSaveSchema.safeParse({ name: "x", triggerType, triggerConfig: days ? { days } : {}, steps: [{ type: "ai_call", reason }] }).success;
    expect(ok("birthday", "client.birthday")).toBe(true);
    expect(ok("birthday", "appointment.completed")).toBe(false);
    expect(ok("package_expiry", "client.package_expiring", 7)).toBe(true);
    expect(ok("package_expiry", "client.membership_ending", 7)).toBe(true);
    expect(ok("package_expiry", "client.birthday")).toBe(false);
    expect(ok("rebook_due", "client.rebook_due")).toBe(true);
    expect(ok("payment_due", "appointment.completed")).toBe(true);
    expect(ok("payment_due", "client.birthday")).toBe(false);
    for (const t of ["appointment.completed", "client.birthday"]) for (const r of ["manual", "campaign", "lead_follow_up"] as const) expect(ok(r, t)).toBe(true);
    for (const r of ["reminder", "waitlist_offer", "missed_call_callback", "staff_absence_reschedule", "no_show"] as const)
      for (const t of ["appointment.completed", "client.birthday"]) expect([r, t, ok(r, t)]).toEqual([r, t, false]);
    expect(callReasonAllowed("feedback", "appointment.completed")).toBe(true);
  });
  it("appointment.no_show is a trigger, and a no-show call follows only it (Phase 13)", () => {
    expect(WORKFLOW_TRIGGERS).toContain("appointment.no_show");
    const ok = (reason: (typeof WORKFLOW_CALL_REASONS)[number], triggerType: string) => workflowSaveSchema.safeParse({ name: "x", triggerType, triggerConfig: {}, steps: [{ type: "ai_call", reason }] });
    expect(ok("no_show", "appointment.no_show").success).toBe(true);
    for (const r of ["manual", "campaign", "lead_follow_up"] as const) expect([r, ok(r, "appointment.no_show").success]).toEqual([r, true]);
    for (const r of ["feedback", "payment_due", "birthday", "reminder"] as const) expect([r, ok(r, "appointment.no_show").success]).toEqual([r, false]);
    for (const t of WORKFLOW_TRIGGERS.filter((t) => t !== "appointment.no_show")) expect([t, callReasonAllowed("no_show", t)]).toEqual([t, false]);
    const bad = ok("no_show", "appointment.completed");
    expect(bad.success ? null : bad.error.issues.map((i) => i.message)).toEqual(["A no-show call can only follow a missed visit"]);
    // A thank-you still follows only a finished visit.
    expect(workflowSaveSchema.safeParse({ name: "x", triggerType: "appointment.no_show", triggerConfig: {}, steps: [{ type: "send_message", event: "thank_you" }] }).success).toBe(false);
  });
});
