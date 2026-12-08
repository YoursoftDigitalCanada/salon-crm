// The AI Agent page, API side (Phase 13; modules/agents): read one receptionist in full, add, change and remove them
// (a soft delete, refused while a number the AI answers uses it; numbers that only forward are left without one). The fields follow ai-agent-platform's agent DTO and
// the voice service's reads (agent-schema.ts). Owners and managers only; every change is audited; another salon's
// receptionists are not found.
import { AGENT_TOOLS } from "../src/modules/agents/agent-schema";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { ...o, tenantId };
}
const full = {
  name: "Maya",
  voice: "nova",
  language: "hi",
  greeting: "Namaste, Glow Salon!",
  persona: "You are Maya, the warm receptionist of Glow Salon. Keep answers short.",
  transferNumber: "+919800000002",
  afterHoursMode: "take_message",
  enabledTools: ["book_appointment", "check_availability", "book_appointment"],
  vadConfig: { mode: "server_vad", threshold: 0.6, silenceDurationMs: 700 },
  reminderCallAfterHours: 4,
  status: "live",
};

describe("AI receptionists", () => {
  it("adds one with the defaults, reads it, and the Settings list shows it", async () => {
    const s = await salon();
    const r = await call(h, "POST", "/agents", { token: s.token, body: { name: "  Maya  " } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "Maya", kind: "receptionist", voice: "alloy", language: "en", status: "draft", greeting: null, persona: null, transferNumber: null, afterHoursMode: null, enabledTools: [], vadConfig: {}, reminderCallAfterHours: null });
    const one = await call(h, "GET", `/agents/${r.body.id}`, { token: s.token });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: r.body.id, name: "Maya", phoneNumbers: [] });
    expect((await call(h, "GET", "/agents", { token: s.token })).body.data).toEqual([{ id: r.body.id, name: "Maya", language: "en", status: "draft" }]);
    expect(await q("SELECT action, entity_id FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'agent.%'", [s.tenantId])).toEqual([{ action: "agent.create", entity_id: r.body.id }]);
  });

  it("saves every field the page edits (tools once each) and changes them", async () => {
    const s = await salon();
    const r = await call(h, "POST", "/agents", { token: s.token, body: full });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ ...full, enabledTools: ["book_appointment", "check_availability"] });

    const p = await call(h, "PATCH", `/agents/${r.body.id}`, { token: s.token, body: { greeting: "", transferNumber: "", vadConfig: { mode: "semantic_vad", eagerness: "low" }, status: "paused" } });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ name: "Maya", greeting: null, transferNumber: null, vadConfig: { mode: "semantic_vad", eagerness: "low" }, status: "paused" });
    const [row] = await q("SELECT greeting, transfer_number, vad_config, status FROM agents WHERE id = $1", [r.body.id]);
    expect(row).toEqual({ greeting: null, transfer_number: null, vad_config: { mode: "semantic_vad", eagerness: "low" }, status: "paused" });
    const [audit] = await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'agent.update'", [s.tenantId]);
    expect(audit.diff.changed.sort()).toEqual(["greeting", "status", "transferNumber", "vadConfig"]);
  });

  it("offers every tool a call has, the knowledge search included", () => {
    expect(AGENT_TOOLS).toEqual(expect.arrayContaining(["book_appointment", "cancel_appointment", "transfer_call", "take_message", "end_call", "search_knowledge"]));
    expect(AGENT_TOOLS).not.toContain("talk_to_human");
  });

  it("refuses what the voice service can't use", async () => {
    const s = await salon();
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ name: "" }, "name"],
      [{ name: "x".repeat(101) }, "name"],
      [{ name: "M", voice: "robot" }, "voice"],
      [{ name: "M", language: "de" }, "language"],
      [{ name: "M", persona: "Too short" }, "persona"],
      [{ name: "M", greeting: "x".repeat(501) }, "greeting"],
      [{ name: "M", transferNumber: "98000 00002" }, "transferNumber"],
      [{ name: "M", afterHoursMode: "sleep" }, "afterHoursMode"],
      [{ name: "M", enabledTools: ["launch_rockets"] }, "enabledTools.0"],
      [{ name: "M", vadConfig: { mode: "server_vad", threshold: 2 } }, "vadConfig"],
      [{ name: "M", vadConfig: { mode: "loud" } }, "vadConfig"],
      [{ name: "M", status: "sleeping" }, "status"],
      [{ name: "M", reminderCallAfterHours: 0 }, "reminderCallAfterHours"],
      [{ name: "M", reminderCallAfterHours: 1.5 }, "reminderCallAfterHours"],
    ];
    for (const [body, field] of bad) {
      const r = await call(h, "POST", "/agents", { token: s.token, body });
      expect([field, r.status, Object.keys(r.body.error?.fields ?? {}).some((k) => k.startsWith(field))]).toEqual([field, 400, true]);
    }
    const a = await call(h, "POST", "/agents", { token: s.token, body: { name: "Maya" } });
    expect((await call(h, "PATCH", `/agents/${a.body.id}`, { token: s.token, body: {} })).status).toBe(400);
    expect(await q("SELECT count(*)::int AS n FROM agents WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 1 }]);
  });

  it("removes one: refused while a number the AI answers uses it; then soft deleted, gone from the list, its forwarding numbers left without a receptionist", async () => {
    const s = await salon();
    const a = await call(h, "POST", "/agents", { token: s.token, body: { name: "Maya" } });
    const e164 = `+1647${String(Date.now()).slice(-7)}`;
    const [num] = await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3) RETURNING id", [s.tenantId, e164, a.body.id]);
    expect((await call(h, "GET", `/agents/${a.body.id}`, { token: s.token })).body.phoneNumbers).toEqual([{ id: num.id, e164, mode: "ai_always" }]);

    // Every mode but forward_only has the AI answer: removing the receptionist is refused, naming the numbers.
    for (const mode of ["ai_always", "after_hours", "overflow", "no_answer"]) {
      await q("UPDATE phone_numbers SET mode = $2, forward_to = '+14165550123' WHERE id = $1", [num.id, mode]);
      const busy = await call(h, "DELETE", `/agents/${a.body.id}`, { token: s.token });
      expect([mode, busy.status, busy.body.error?.code, busy.body.error?.details]).toEqual([mode, 409, "AGENT_IN_USE", { numbers: [e164] }]);
      expect(busy.body.error.message).toContain(e164);
    }
    expect(await q("SELECT deleted_at FROM agents WHERE id = $1", [a.body.id])).toEqual([{ deleted_at: null }]);
    expect(await q("SELECT agent_id, mode FROM phone_numbers WHERE id = $1", [num.id])).toEqual([{ agent_id: a.body.id, mode: "no_answer" }]);
    expect(await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'agent.delete'", [s.tenantId])).toEqual([{ n: 0 }]);

    // Once the number only forwards, it goes.
    await q("UPDATE phone_numbers SET mode = 'forward_only' WHERE id = $1", [num.id]);
    const d = await call(h, "DELETE", `/agents/${a.body.id}`, { token: s.token });
    expect(d.status).toBe(204);
    const [row] = await q("SELECT deleted_at FROM agents WHERE id = $1", [a.body.id]);
    expect(row.deleted_at).toBeInstanceOf(Date);
    expect(await q("SELECT agent_id, mode FROM phone_numbers WHERE id = $1", [num.id])).toEqual([{ agent_id: null, mode: "forward_only" }]);
    expect((await call(h, "GET", "/agents", { token: s.token })).body.data).toEqual([]);
    expect((await call(h, "GET", `/agents/${a.body.id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "PATCH", `/agents/${a.body.id}`, { token: s.token, body: { name: "Back" } })).status).toBe(404);
    expect((await call(h, "DELETE", `/agents/${a.body.id}`, { token: s.token })).status).toBe(404);
    expect(await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'agent.delete'", [s.tenantId])).toEqual([{ diff: { name: "Maya", numbersFreed: 1 } }]);
  });

  it("won't pause or draft a receptionist a number the AI answers relies on; a forward-only number doesn't count", async () => {
    const s = await salon();
    const a = await call(h, "POST", "/agents", { token: s.token, body: { name: "Maya", status: "live" } });
    const e164 = `+1648${String(Date.now()).slice(-7)}`;
    const [num] = await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, mode, forward_to) VALUES ($1, 'twilio', $2, $3, 'after_hours', '+14165550123') RETURNING id", [s.tenantId, e164, a.body.id]);
    for (const status of ["paused", "draft"]) {
      const r = await call(h, "PATCH", `/agents/${a.body.id}`, { token: s.token, body: { status } });
      expect([status, r.status, r.body.error?.code, r.body.error?.details]).toEqual([status, 409, "AGENT_IN_USE", { numbers: [e164] }]);
    }
    expect(await q("SELECT status FROM agents WHERE id = $1", [a.body.id])).toEqual([{ status: "live" }]);
    // Other changes still save; staying live is fine.
    expect((await call(h, "PATCH", `/agents/${a.body.id}`, { token: s.token, body: { greeting: "Hello!", status: "live" } })).status).toBe(200);
    await q("UPDATE phone_numbers SET mode = 'forward_only' WHERE id = $1", [num.id]);
    expect((await call(h, "PATCH", `/agents/${a.body.id}`, { token: s.token, body: { status: "paused" } })).status).toBe(200);
  });

  it("removing one leaves numbers the salon already removed alone, and doesn't count them", async () => {
    const s = await salon();
    const a = await call(h, "POST", "/agents", { token: s.token, body: { name: "Maya" } });
    const live = `+1649${String(Date.now()).slice(-7)}`;
    const gone = `+1650${String(Date.now()).slice(-7)}`;
    const [l] = await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, mode, forward_to) VALUES ($1, 'twilio', $2, $3, 'forward_only', '+14165550123') RETURNING id", [s.tenantId, live, a.body.id]);
    const [g] = await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, deleted_at) VALUES ($1, 'twilio', $2, $3, now()) RETURNING id", [s.tenantId, gone, a.body.id]);
    expect((await call(h, "DELETE", `/agents/${a.body.id}`, { token: s.token })).status).toBe(204);
    expect(await q("SELECT agent_id FROM phone_numbers WHERE id = $1", [l.id])).toEqual([{ agent_id: null }]);
    expect(await q("SELECT agent_id FROM phone_numbers WHERE id = $1", [g.id])).toEqual([{ agent_id: a.body.id }]);
    expect(await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'agent.delete'", [s.tenantId])).toEqual([{ diff: { name: "Maya", numbersFreed: 1 } }]);
  });

  it("is for owners and managers: the front desk and staff are refused", async () => {
    const s = await salon();
    const a = await call(h, "POST", "/agents", { token: s.token, body: { name: "Maya" } });
    const manager = await joinAs(h, s.token, "manager");
    expect((await call(h, "GET", `/agents/${a.body.id}`, { token: manager.token })).status).toBe(200);
    expect((await call(h, "PATCH", `/agents/${a.body.id}`, { token: manager.token, body: { status: "live" } })).status).toBe(200);
    for (const role of ["receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      expect([role, (await call(h, "POST", "/agents", { token: m.token, body: { name: "X" } })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "GET", `/agents/${a.body.id}`, { token: m.token })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "PATCH", `/agents/${a.body.id}`, { token: m.token, body: { name: "X" } })).status]).toEqual([role, 403]);
      expect([role, (await call(h, "DELETE", `/agents/${a.body.id}`, { token: m.token })).status]).toEqual([role, 403]);
    }
    expect((await call(h, "POST", "/agents", { body: { name: "X" } })).status).toBe(401);
  });

  it("another salon gets 404 for every receptionist id, and changes nothing", async () => {
    const s = await salon();
    const outsider = await salon();
    const a = await call(h, "POST", "/agents", { token: s.token, body: { name: "Maya" } });
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/agents/${a.body.id}` },
      { method: "PATCH", url: `/agents/${a.body.id}`, body: { name: "Mine now" } },
      { method: "DELETE", url: `/agents/${a.body.id}` },
    ]);
    expect(await q("SELECT name, deleted_at FROM agents WHERE id = $1", [a.body.id])).toEqual([{ name: "Maya", deleted_at: null }]);
  });
});
