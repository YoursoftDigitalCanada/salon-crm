import { z } from "zod";

/**
 * Workflows (PLAN.md §2I "Workflow builder: trigger → conditions → actions … on/off, run log", review log #45): when
 * something happens to a client, do a few steps for them. Kept to what a salon needs and what we can run safely.
 */
/**
 * `client.rebook_due` (review log #66): a visit had a service with a rebooking interval (Catalog → service → "Remind to
 * rebook after"), and that many days have passed with nothing booked since.
 */
/** `appointment.no_show` (Phase 13): a booking was marked as a no-show; one run per booking. */
export const WORKFLOW_TRIGGERS = ["appointment.completed", "appointment.no_show", "client.birthday", "client.no_visit", "client.rebook_due", "client.package_expiring", "client.membership_ending"] as const;
/**
 * `client.package_expiring` / `client.membership_ending` (review log #67): N days before a client's package (with
 * sessions left) or membership period ends; N is the trigger's `days`.
 */
export const BEFORE_END_TRIGGERS = ["client.package_expiring", "client.membership_ending"] as const;
/** "N days before it ends": from 1 to 60. */
export const BEFORE_END_DAYS = { min: 1, max: 60 } as const;
export type WorkflowTrigger = (typeof WORKFLOW_TRIGGERS)[number];

/** The messages a workflow can send: its own events (booking messages go out by themselves). */
export const WORKFLOW_MESSAGES = ["thank_you", "reactivation", "birthday", "rebook_due", "package_expiring", "membership_ending"] as const;
/** Messages that name what their trigger found, so only that trigger can send them. */
export const MESSAGE_TRIGGER: Partial<Record<WorkflowMessage, { trigger: WorkflowTrigger; message: string }>> = {
  thank_you: { trigger: "appointment.completed", message: "A thank-you can only follow a finished visit" },
  rebook_due: { trigger: "client.rebook_due", message: "A rebooking reminder can only follow a service being due again" },
  package_expiring: { trigger: "client.package_expiring", message: "This reminder can only follow a package running out" },
  membership_ending: { trigger: "client.membership_ending", message: "This reminder can only follow a membership ending" },
};
export type WorkflowMessage = (typeof WORKFLOW_MESSAGES)[number];

/**
 * Why an AI call step calls: the voice agent's outbound reasons (PLAN.md §5 `outbound_calls.reason`), all fourteen
 * (Phase 13). The call is queued in `outbound_calls`; voice.dial places it (calling hours, DND, consent, retries).
 */
export const WORKFLOW_CALL_REASONS = [
  "reactivation",
  "feedback",
  "rebook_due",
  "reminder",
  "no_show",
  "waitlist_offer",
  "lead_follow_up",
  "missed_call_callback",
  "staff_absence_reschedule",
  "payment_due",
  "package_expiry",
  "birthday",
  "campaign",
  "manual",
] as const;
export type WorkflowCallReason = (typeof WORKFLOW_CALL_REASONS)[number];

/** The outbound_calls.reason a workflow's call reason queues. */
export const callReasonToOutbound = (r: WorkflowCallReason) => r.toUpperCase() as Uppercase<WorkflowCallReason>;

/**
 * Which triggers a call reason may follow (review log #52's rule for feedback, Phase 13 for the rest): a reason that is
 * about something (a visit, a no-show, a service due again, a birthday, a package or membership ending, an absence of
 * visits) only after the trigger that found it, so the AI can name it. `null`: any trigger (a general follow-up, a
 * campaign call, a plain call). `[]`: never from a workflow, because the system queues those calls itself: a
 * reminder call when a WhatsApp reminder goes unanswered (wa.reminder.escalate), a waitlist offer from the waitlist
 * one client at a time (review log #68), a missed-call callback when the salon misses a call, a reschedule call when a
 * stylist's time off covers bookings (voice.staff_absence).
 */
export const CALL_REASON_TRIGGERS: Record<WorkflowCallReason, { triggers: readonly WorkflowTrigger[] | null; message: string }> = {
  feedback: { triggers: ["appointment.completed"], message: "A feedback call can only follow a finished visit" },
  payment_due: { triggers: ["appointment.completed"], message: "A payment call can only follow a finished visit" },
  no_show: { triggers: ["appointment.no_show"], message: "A no-show call can only follow a missed visit" },
  rebook_due: { triggers: ["client.rebook_due"], message: "A rebooking call can only follow a service being due again" },
  reactivation: { triggers: ["client.no_visit"], message: "A we-miss-you call can only follow no visit for a while" },
  birthday: { triggers: ["client.birthday"], message: "A birthday call can only follow a birthday" },
  package_expiry: { triggers: ["client.package_expiring", "client.membership_ending"], message: "This call can only follow a package or membership ending" },
  lead_follow_up: { triggers: null, message: "" },
  campaign: { triggers: null, message: "" },
  manual: { triggers: null, message: "" },
  reminder: { triggers: [], message: "Reminder calls go out by themselves when a WhatsApp reminder isn't answered" },
  waitlist_offer: { triggers: [], message: "Waitlist offers go from the waitlist, one client at a time" },
  missed_call_callback: { triggers: [], message: "Missed calls are called back by themselves" },
  staff_absence_reschedule: { triggers: [], message: "Clients of an absent stylist are called by themselves" },
};

/** May a workflow with this trigger have a call for this reason? */
export const callReasonAllowed = (reason: WorkflowCallReason, trigger: WorkflowTrigger) => {
  const t = CALL_REASON_TRIGGERS[reason].triggers;
  return t === null || t.includes(trigger);
};

export const WORKFLOW_MAX_STEPS = 8;
export const WORKFLOW_MAX_CONDITIONS = 5;
/** "Not seen for N days": from a week to two years (implied consent to marketing lasts two years, CASL s.10(10)(a)). */
export const NO_VISIT_DAYS = { min: 7, max: 730 } as const;

const uuid = z.string().uuid("Choose one from the list");

export const workflowConditionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("has_tag"), tagId: uuid }),
  z.object({ type: z.literal("lacks_tag"), tagId: uuid }),
  z.object({ type: z.literal("min_visits"), count: z.number().int().min(1, "At least 1").max(1000, "At most 1000") }),
]);
export type WorkflowCondition = z.infer<typeof workflowConditionSchema>;

export const workflowStepSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("send_message"), event: z.enum(WORKFLOW_MESSAGES) }),
  /** The same message by WhatsApp only: the salon's approved template, to a client who opted in (review log #65). */
  z.object({ type: z.literal("send_whatsapp"), event: z.enum(WORKFLOW_MESSAGES) }),
  z.object({ type: z.literal("ai_call"), reason: z.enum(WORKFLOW_CALL_REASONS) }),
  z.object({ type: z.literal("wait"), hours: z.number().int().min(1, "At least an hour").max(720, "At most 30 days (720 hours)") }),
  z.object({ type: z.literal("add_tag"), tagId: uuid }),
  z.object({
    type: z.literal("create_task"),
    title: z.string().trim().min(1, "Write the task").max(200, "At most 200 characters"),
    dueInHours: z.number().int().min(0).max(720).nullable().default(null),
  }),
]);
export type WorkflowStep = z.infer<typeof workflowStepSchema>;

/** PUT /workflows/:id and POST /workflows: the whole workflow. */
export const workflowSaveSchema = z
  .object({
    name: z.string().trim().min(1, "Give it a name").max(120, "At most 120 characters"),
    triggerType: z.enum(WORKFLOW_TRIGGERS),
    triggerConfig: z.object({ days: z.number().int().optional() }).default({}),
    conditions: z.array(workflowConditionSchema).max(WORKFLOW_MAX_CONDITIONS, `At most ${WORKFLOW_MAX_CONDITIONS} conditions`).default([]),
    steps: z.array(workflowStepSchema).min(1, "Add at least one step").max(WORKFLOW_MAX_STEPS, `At most ${WORKFLOW_MAX_STEPS} steps`),
    isActive: z.boolean().default(false),
  })
  .superRefine((w, ctx) => {
    const d = w.triggerConfig.days;
    if (w.triggerType === "client.no_visit" && (d === undefined || d < NO_VISIT_DAYS.min || d > NO_VISIT_DAYS.max))
      ctx.addIssue({ code: "custom", path: ["triggerConfig", "days"], message: `How many days: ${NO_VISIT_DAYS.min} to ${NO_VISIT_DAYS.max}` });
    if ((BEFORE_END_TRIGGERS as readonly string[]).includes(w.triggerType) && (d === undefined || d < BEFORE_END_DAYS.min || d > BEFORE_END_DAYS.max))
      ctx.addIssue({ code: "custom", path: ["triggerConfig", "days"], message: `How many days before: ${BEFORE_END_DAYS.min} to ${BEFORE_END_DAYS.max}` });
    w.steps.forEach((s, i) => {
      // A thank-you talks about the visit: only a finished visit has one.
      // A thank-you talks about the visit, a rebooking reminder names the service, the package and membership reminders
      // name what ends: only their own trigger knows it.
      const own = (s.type === "send_message" || s.type === "send_whatsapp") ? MESSAGE_TRIGGER[s.event] : undefined;
      if (own && w.triggerType !== own.trigger) ctx.addIssue({ code: "custom", path: ["steps", i, "event"], message: own.message });
      if (s.type === "ai_call" && !callReasonAllowed(s.reason, w.triggerType))
        ctx.addIssue({ code: "custom", path: ["steps", i, "reason"], message: CALL_REASON_TRIGGERS[s.reason].message });
    });
    if (w.steps.at(-1)?.type === "wait") ctx.addIssue({ code: "custom", path: ["steps", w.steps.length - 1], message: "A wait needs a step after it" });
  });
export type WorkflowSave = z.infer<typeof workflowSaveSchema>;

/** PATCH /workflows/:id/active */
export const workflowActiveSchema = z.object({ isActive: z.boolean() });

/** GET /workflows/:id/runs */
export const workflowRunsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type WorkflowRunsQuery = z.infer<typeof workflowRunsQuerySchema>;

/** The ready-made workflows every salon gets, switched off until the salon turns them on. */
export const WORKFLOW_PRESETS = {
  thank_you: { triggerType: "appointment.completed", triggerConfig: {}, steps: [{ type: "send_message", event: "thank_you" }] },
  birthday: { triggerType: "client.birthday", triggerConfig: {}, steps: [{ type: "send_message", event: "birthday" }] },
  // PLAN.md acceptance #9: "the 60-day reactivation workflow".
  reactivation: { triggerType: "client.no_visit", triggerConfig: { days: 60 }, steps: [{ type: "send_message", event: "reactivation" }] },
  // PLAN.md §2I "Rebooking nudges" (review log #66).
  rebook: { triggerType: "client.rebook_due", triggerConfig: {}, steps: [{ type: "send_message", event: "rebook_due" }] },
  // PLAN.md §2I "package expiry, membership renewal" (review log #67): a week before.
  package_expiring: { triggerType: "client.package_expiring", triggerConfig: { days: 7 }, steps: [{ type: "send_message", event: "package_expiring" }] },
  membership_ending: { triggerType: "client.membership_ending", triggerConfig: { days: 7 }, steps: [{ type: "send_message", event: "membership_ending" }] },
} as const satisfies Record<string, { triggerType: WorkflowTrigger; triggerConfig: { days?: number }; steps: WorkflowStep[] }>;
export type WorkflowPreset = keyof typeof WORKFLOW_PRESETS;
