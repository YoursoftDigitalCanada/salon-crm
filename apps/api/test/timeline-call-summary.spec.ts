// Phase 13: a call on the client's timeline carries its post-call summary (voice.post_call), when there is one.
import { call, type Harness, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;

describe("client timeline: calls with their summary", () => {
  it("shows the summary, outcome and next action of a summarized call, and none for a call without one", async () => {
    const o = await register(h);
    const token = o.token;
    const t = o.body.tenant.id as string;
    const clientId = (await call(h, "POST", "/clients", { token, body: { firstName: "Neha" } })).body.id as string;
    const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const insert = "INSERT INTO calls (tenant_id, client_id, direction, from_e164, to_e164, provider, status, duration_s, started_at) VALUES ($1,$2,'outbound','+918000000000','+919800000001','twilio','completed',60,$3) RETURNING id";
    const summarized = (await q(insert, [t, clientId, at(-2)]))[0].id;
    await q(insert, [t, clientId, at(-1)]);
    await q("INSERT INTO call_summaries (tenant_id, call_id, summary, outcome, next_action, follow_up_required) VALUES ($1,$2,'Moved the haircut to Friday.','rescheduled','Send the new time',true)", [t, summarized]);
    const r = await call(h, "GET", `/clients/${clientId}/timeline?types=call`, { token });
    expect(r.status).toBe(200);
    const calls = (r.body.data as Array<{ type: string; [k: string]: unknown }>).filter((e) => e.type === "call");
    expect(calls).toEqual([
      expect.objectContaining({ direction: "outbound", summary: null, outcome: null }),
      expect.objectContaining({ direction: "outbound", durationS: 60, summary: "Moved the haircut to Friday.", outcome: "rescheduled", nextAction: "Send the new time" }),
    ]);
  });
});
