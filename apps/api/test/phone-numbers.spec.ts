// The salon's phone numbers, API side (Phase 13; modules/phone-numbers): the list, and per number how calls are
// answered (mode), the salon's line calls are put through to (forward_to, E.164, needed by overflow, no_answer and
// forward_only) and which receptionist answers. Owners and managers only; every change is audited; another salon's
// numbers and receptionists are not found.
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
/** A number nobody else has (phone_numbers.e164 is unique across salons). */
const uniqueNumber = () => `+1416${String(process.pid % 1000).padStart(3, "0")}${String(Date.now() % 10_000).padStart(4, "0")}${++n}`.slice(0, 15);

async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId]))[0].id as string;
  const e164 = uniqueNumber();
  const numberId = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, mode) VALUES ($1, 'twilio', $2, $3, 'ai_always') RETURNING id", [tenantId, e164, agentId]))[0].id as string;
  return { ...o, tenantId, agentId, numberId, e164 };
}

describe("phone numbers", () => {
  it("lists the salon's numbers with how they're answered and by whom", async () => {
    const s = await salon();
    const gone = uniqueNumber();
    await q("INSERT INTO phone_numbers (tenant_id, provider, e164, deleted_at) VALUES ($1, 'exotel', $2, now())", [s.tenantId, gone]);
    const r = await call(h, "GET", "/phone-numbers", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([
      { id: s.numberId, e164: s.e164, provider: "twilio", mode: "ai_always", forwardTo: null, status: "active", monthlyCost: "0.00", createdAt: expect.any(String), agent: { id: s.agentId, name: "Maya" } },
    ]);
  });

  it("changes the mode, the salon's line and the receptionist, and audits it", async () => {
    const s = await salon();
    const other = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Arjun', 'live') RETURNING id", [s.tenantId]))[0].id as string;
    const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "no_answer", forwardTo: "+14165550123", agentId: other } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ mode: "no_answer", forwardTo: "+14165550123", agent: { id: other, name: "Arjun" } });
    expect(await q("SELECT mode, forward_to, agent_id FROM phone_numbers WHERE id = $1", [s.numberId])).toEqual([{ mode: "no_answer", forward_to: "+14165550123", agent_id: other }]);
    const [audit] = await q("SELECT entity_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'phone_number.update'", [s.tenantId]);
    expect(audit).toEqual({
      entity_id: s.numberId,
      diff: { before: { mode: "ai_always", forwardTo: null, agentId: s.agentId }, after: { mode: "no_answer", forwardTo: "+14165550123", agentId: other } },
    });

    // Back to the AI answering every call: the salon's line may stay or be cleared, but the AI needs a receptionist.
    const noOne = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "ai_always", forwardTo: "", agentId: null } });
    expect(noOne.status).toBe(400);
    expect(noOne.body.error.fields).toEqual({ agentId: ["Pick a receptionist to answer calls"] });
    const back = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "ai_always", forwardTo: "", agentId: s.agentId } });
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ mode: "ai_always", forwardTo: null, agent: { id: s.agentId, name: "Maya" } });
    // A number that only forwards needs none.
    const fwd = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "forward_only", forwardTo: "+14165550123", agentId: null } });
    expect(fwd.status).toBe(200);
    expect(fwd.body).toMatchObject({ mode: "forward_only", agent: null });
  });

  it("needs the salon's line for overflow, no answer and forward only, in E.164, and not the number itself", async () => {
    const s = await salon();
    for (const mode of ["overflow", "no_answer", "forward_only"]) {
      const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode } });
      expect([mode, r.status, Object.keys(r.body.error.fields ?? {})]).toEqual([mode, 400, ["forwardTo"]]);
    }
    // after_hours keeps ringing nobody but the AI when closed: no line needed.
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "after_hours" } })).status).toBe(200);

    const bad = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "overflow", forwardTo: "416-555-0123" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.forwardTo).toBeDefined();
    const loop = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "overflow", forwardTo: s.e164 } });
    expect(loop.status).toBe(400);
    expect(loop.body.error.fields.forwardTo).toEqual(["Calls can't be put through to this same number"]);

    // A number with a line keeps it when only the mode changes; clearing it then is refused.
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "overflow", forwardTo: "+14165550123" } })).status).toBe(200);
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "forward_only" } })).status).toBe(200);
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { forwardTo: null } })).status).toBe(400);

    for (const body of [{}, { mode: "sometimes" }, { agentId: "nope" }]) {
      expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body })).status).toBe(400);
    }
    expect(await q("SELECT mode, forward_to FROM phone_numbers WHERE id = $1", [s.numberId])).toEqual([{ mode: "forward_only", forward_to: "+14165550123" }]);
  });

  it("needs a receptionist for every mode the AI answers, worked out from what the number will have", async () => {
    const s = await salon();
    const bare = uniqueNumber();
    const id = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, mode, forward_to) VALUES ($1, 'twilio', $2, 'forward_only', '+14165550123') RETURNING id", [s.tenantId, bare]))[0].id as string;
    for (const mode of ["ai_always", "after_hours", "overflow", "no_answer"]) {
      const r = await call(h, "PATCH", `/phone-numbers/${id}`, { token: s.token, body: { mode } });
      expect([mode, r.status, r.body.error?.fields]).toEqual([mode, 400, { agentId: ["Pick a receptionist to answer calls"] }]);
    }
    // Taking the receptionist off a number the AI answers is refused too.
    const off = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { agentId: null } });
    expect(off.status).toBe(400);
    expect(off.body.error.fields).toEqual({ agentId: ["Pick a receptionist to answer calls"] });
    // With one, it saves; the number's current receptionist counts when the body doesn't name one.
    expect((await call(h, "PATCH", `/phone-numbers/${id}`, { token: s.token, body: { mode: "no_answer", agentId: s.agentId } })).status).toBe(200);
    expect((await call(h, "PATCH", `/phone-numbers/${id}`, { token: s.token, body: { mode: "overflow" } })).status).toBe(200);
    expect(await q("SELECT mode, agent_id FROM phone_numbers WHERE id = $1", [id])).toEqual([{ mode: "overflow", agent_id: s.agentId }]);
  });

  it("only a live receptionist answers: draft and paused ones are refused for the modes the AI answers", async () => {
    const s = await salon();
    for (const status of ["draft", "paused"]) {
      const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, $2, $3) RETURNING id", [s.tenantId, `A ${status}`, status]))[0].id as string;
      const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { agentId } });
      expect([status, r.status, r.body.error?.fields]).toEqual([status, 400, { agentId: ["Only a live receptionist can answer calls; set it live first"] }]);
      // On a number that only forwards, it may stay assigned.
      const fwd = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "forward_only", forwardTo: "+14165550123", agentId } });
      expect([status, fwd.status]).toEqual([status, 200]);
      // …but the number can't go back to the AI with it.
      const back = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "ai_always" } });
      expect([status, back.status, back.body.error?.fields]).toEqual([status, 400, { agentId: ["Only a live receptionist can answer calls; set it live first"] }]);
      expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "ai_always", agentId: s.agentId } })).status).toBe(200);
    }
  });

  it("never puts calls through to one of the salon's own numbers (no A→B→A loops)", async () => {
    const s = await salon();
    const b = uniqueNumber();
    const bId = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3) RETURNING id", [s.tenantId, b, s.agentId]))[0].id as string;
    const ab = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "no_answer", forwardTo: b } });
    expect(ab.status).toBe(400);
    expect(ab.body.error.fields).toEqual({ forwardTo: ["Calls can't be put through to another of the salon's own numbers"] });
    const ba = await call(h, "PATCH", `/phone-numbers/${bId}`, { token: s.token, body: { mode: "overflow", forwardTo: s.e164 } });
    expect(ba.status).toBe(400);
    // A number the salon removed, or another salon's, is just a phone line.
    const gone = uniqueNumber();
    await q("INSERT INTO phone_numbers (tenant_id, provider, e164, deleted_at) VALUES ($1, 'twilio', $2, now())", [s.tenantId, gone]);
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "no_answer", forwardTo: gone } })).status).toBe(200);
    const outsider = await salon();
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "no_answer", forwardTo: outsider.e164 } })).status).toBe(200);
  });

  it("only picks the salon's own receptionists that still exist", async () => {
    const s = await salon();
    const outsider = await salon();
    const gone = (await q("INSERT INTO agents (tenant_id, name, deleted_at) VALUES ($1, 'Old', now()) RETURNING id", [s.tenantId]))[0].id as string;
    for (const agentId of [outsider.agentId, gone]) {
      const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { agentId } });
      expect(r.status).toBe(400);
      expect(r.body.error.fields.agentId).toEqual(["Receptionist not found"]);
    }
  });

  it("is for owners and managers: the front desk and staff are refused", async () => {
    const s = await salon();
    const manager = await joinAs(h, s.token, "manager");
    expect((await call(h, "GET", "/phone-numbers", { token: manager.token })).status).toBe(200);
    expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: manager.token, body: { mode: "after_hours" } })).status).toBe(200);
    for (const role of ["receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      expect([role, (await call(h, "GET", "/phone-numbers", { token: m.token })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: m.token, body: { mode: "ai_always" } })).status]).toEqual([role, 403]);
    }
    expect((await call(h, "GET", "/phone-numbers")).status).toBe(401);
  });

  it("another salon gets 404 for the salon's numbers, and never sees them listed", async () => {
    const s = await salon();
    const outsider = await salon();
    await expectIsolated(h, outsider.token, [{ method: "PATCH", url: `/phone-numbers/${s.numberId}`, body: { mode: "after_hours" } }]);
    const list = await call(h, "GET", "/phone-numbers", { token: outsider.token });
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([outsider.numberId]);
    expect(await q("SELECT mode FROM phone_numbers WHERE id = $1", [s.numberId])).toEqual([{ mode: "ai_always" }]);
  });
});
