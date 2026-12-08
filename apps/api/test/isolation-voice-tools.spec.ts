// Phase 17 tenant-isolation suite, the phone receptionist's tools (POST /internal/voice/tools; SECURITY.md). The
// hardest case: the same caller (one phone number) is a client of salon B, with a booking there, and calls salon A. On
// A's call every tool, given B's real ids and B's booking reference, must neither read nor change anything of B; and a
// call id of one salon never runs under the other's salon id.
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { fingerprint, tenantTables } from "./isolation-support";
import { call, type Harness, openHarness } from "./support";

const TOKEN = "voice-internal-token-for-isolation-0123456789";
const DAY = nextWeekday(3);

let h: Harness;
beforeAll(async () => {
  // No background knowledge-base rebuild during the test (it would change B's rows by B's own setup).
  h = await openHarness({ VOICE_INTERNAL_TOKEN: TOKEN, KNOWLEDGE_SYNC_DELAY_MS: "600000" });
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const caller = `+1416${String(Date.now() % 10_000_000).padStart(7, "0")}`;

async function aCall(s: Salon, from: string) {
  const [row] = await q(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, started_at) VALUES ($1, 'inbound', $2, '+15145550100', 'twilio', 'in_progress', now()) RETURNING id`, [s.tenantId, from]);
  return row.id as string;
}
type Out = { success: boolean; message: string; data?: unknown };
const tool = (tenantId: string, callId: string, name: string, args: Record<string, unknown> = {}) =>
  call(h, "POST", "/internal/voice/tools", { origin: null, headers: { authorization: `Bearer ${TOKEN}` }, body: { tenantId, callId, tool: name, args } });

describe("voice tools: a call to salon A can't reach salon B", () => {
  let A: Salon;
  let B: Salon;
  let bRef: string;
  let bCall: string;
  let aCallId: string;

  beforeAll(async () => {
    A = await salonIn(h);
    B = await salonIn(h);
    // The caller is B's client, with a booking at B made on B's own call.
    bCall = await aCall(B, caller);
    const booked = (await tool(B.tenantId, bCall, "book_appointment", { service_ids: [B.svc.cut], staff_id: B.staff[0], starts_at: at(DAY, "11:00"), name: "Bea Only-at-B" })).body as Out & { data: { ref: string } };
    expect(booked.success).toBe(true);
    bRef = booked.data.ref;
    aCallId = await aCall(A, caller);
  });

  it("a call id runs only under its own salon: A's id with B's call, or B's id with A's call, is 404", async () => {
    expect((await tool(A.tenantId, bCall, "find_client")).status).toBe(404);
    expect((await tool(B.tenantId, aCallId, "find_client")).status).toBe(404);
    // A salon id field among the tool's arguments is refused, never used.
    expect(((await tool(A.tenantId, aCallId, "list_services", { tenant_id: B.tenantId })).body as Out).message).toMatch(/^Invalid tool input/);
  });

  it("every tool, given B's ids and B's booking reference, reads and changes nothing of B", async () => {
    const tables = await tenantTables(h.owner);
    const before = await fingerprint(h.owner, B.tenantId, tables);
    const bIds = [B.tenantId, ...Object.values(B.svc), ...B.staff];
    const bClient = (await q("SELECT id FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [B.tenantId, caller]))[0].id as string;
    const runs: Array<[string, Record<string, unknown>]> = [
      ["find_client", {}],
      ["my_appointments", {}],
      ["list_services", {}],
      ["salon_info", {}],
      ["check_availability", { service_ids: [B.svc.cut], staff_id: B.staff[0], date: DAY }],
      ["book_appointment", { service_ids: [B.svc.cut], staff_id: B.staff[0], starts_at: at(DAY, "12:00"), name: "Mallory" }],
      ["book_appointment", { service_ids: [A.svc.cut], staff_id: B.staff[0], starts_at: at(DAY, "12:00"), name: "Mallory" }],
      ["cancel_appointment", { ref: bRef }],
      ["confirm_appointment", { ref: bRef }],
      ["reschedule_appointment", { ref: bRef, starts_at: at(DAY, "15:00") }],
      ["add_to_waitlist", { service_ids: [B.svc.cut], staff_id: B.staff[0], date: DAY }],
      ["record_feedback", { rating: 1, comment: "about B", ref: bRef }],
      ["send_whatsapp", { kind: "manage_link", ref: bRef }],
      ["send_whatsapp", { kind: "deposit_link", ref: bRef }],
      ["search_knowledge", { query: "Bea Only-at-B" }],
    ];
    const leaks: string[] = [];
    for (const [name, args] of runs) {
      const r = await tool(A.tenantId, aCallId, name, args);
      expect([name, r.status]).toEqual([name, 200]);
      const text = JSON.stringify(r.body);
      for (const s of [bRef, bClient, "Only-at-B", ...bIds]) if (text.includes(s) && !JSON.stringify(args).includes(s)) leaks.push(`${name}: ${s}`);
      // Anything that names B's booking must have failed.
      if (/(cancel|confirm|reschedule)_appointment|send_whatsapp/.test(name) || (name === "book_appointment" && (args.staff_id === B.staff[0]))) expect([name, (r.body as Out).success]).toEqual([name, false]);
    }
    expect(leaks).toEqual([]);
    // The caller is a stranger at A: find_client knows nothing of them.
    expect(((await tool(A.tenantId, aCallId, "find_client")).body as Out & { data?: { client?: unknown } }).data?.client ?? null).toBeNull();
    expect(await fingerprint(h.owner, B.tenantId, tables)).toEqual(before);
    // B's booking is still booked; A has no booking for B's service or staff.
    expect((await q("SELECT status FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [B.tenantId, bRef]))[0].status).not.toBe("cancelled");
    expect(await q("SELECT a.id FROM appointments a JOIN appointment_items i ON i.appointment_id = a.id WHERE a.tenant_id = $1 AND (i.service_id = ANY($2::uuid[]) OR i.staff_id = ANY($3::uuid[]))", [A.tenantId, Object.values(B.svc), B.staff])).toEqual([]);
  });
});
