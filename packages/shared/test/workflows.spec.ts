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
});
