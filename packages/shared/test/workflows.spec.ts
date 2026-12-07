import { WORKFLOW_PRESETS, workflowSaveSchema } from "../src/workflows";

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
