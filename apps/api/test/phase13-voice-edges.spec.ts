// QA edge cases for Phase 13 workflow AI-call steps: a run executed again (after a crash, or twice at once) never
// queues a second call for the same step.
import { at, nextWeekday, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { WorkflowsService } from "../src/modules/messaging/workflows.service";

let h: Harness;
let wf: WorkflowsService;
beforeAll(async () => {
  h = await openHarness();
  wf = h.app.get(WorkflowsService);
});
afterAll(() => h.close());

const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9196${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;

describe("workflow AI call step re-executed", () => {
  it("re-running the same run (re-queued from step 0, then twice at once) queues the call once", async () => {
    const s = await salonIn(h);
    const made = await call(h, "POST", "/workflows", {
      token: s.token,
      body: { name: "Feedback call", triggerType: "appointment.completed", isActive: true, steps: [{ type: "ai_call", reason: "feedback" }, { type: "create_task", title: "Check feedback", dueInHours: null }] },
    });
    expect(made.status).toBe(201);
    const client = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Re", lastName: "Run", phone: phone() } });
    expect(client.status).toBe(201);
    const appt = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "11:00"), clientId: client.body.id } });
    expect(appt.status).toBe(201);
    expect((await call(h, "POST", `/appointments/${appt.body.id}/complete`, { token: s.token, body: {} })).status).toBeLessThan(300);

    const [run] = await q("SELECT id, status::text FROM workflow_runs WHERE tenant_id = $1 AND workflow_id = $2", [s.tenantId, made.body.id]);
    expect(run).toMatchObject({ status: "completed" });
    const calls = () => q("SELECT id, dedupe_key, workflow_run_id FROM outbound_calls WHERE tenant_id = $1 AND client_id = $2", [s.tenantId, client.body.id]);
    expect(await calls()).toHaveLength(1);

    // As if the step ran but the run's progress was lost (a crash): queued again from step 0.
    await q("UPDATE workflow_runs SET status = 'queued', current_step = 0, next_run_at = now() - interval '1 minute' WHERE id = $1", [run.id]);
    await wf.advance(s.tenantId, run.id);
    expect(await calls()).toHaveLength(1);
    const [again] = await q("SELECT status::text, log FROM workflow_runs WHERE id = $1", [run.id]);
    expect(again.status).toBe("completed");
    expect((again.log as Array<{ outcome: string }>).filter((l) => l.outcome === "call_queued")).toHaveLength(2);

    // Twice at once.
    await q("UPDATE workflow_runs SET status = 'queued', current_step = 0, next_run_at = now() - interval '1 minute' WHERE id = $1", [run.id]);
    await Promise.all([wf.advance(s.tenantId, run.id), wf.advance(s.tenantId, run.id)]);
    const rows = await calls();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dedupe_key: `wf:${run.id}:0:call`, workflow_run_id: run.id });
    // The task step is deduped too (review item 17, wf:<run>:<step>:task): one task however often the run is re-run.
    const tasks = await q("SELECT count(*)::int AS n FROM tasks WHERE tenant_id = $1 AND client_id = $2 AND title = 'Check feedback'", [s.tenantId, client.body.id]);
    expect(tasks[0].n).toBe(1);
  });
});
