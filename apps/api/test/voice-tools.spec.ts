// The phone receptionist's tools, run in the API for the voice service (PLAN.md review log #75): only with the shared
// internal token, only for a call the AI is on, and always as that salon and that caller (from the call row, never
// from the request). The booking tools are the WhatsApp bot's own, so a booking made on a call is a real booking,
// marked as from the phone receptionist, for the caller's number. Each run is kept against the call.
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

const TOKEN = "voice-internal-token-for-tests-0123456789";
const DAY = nextWeekday(2);

let h: Harness;
beforeAll(async () => {
  h = await openHarness({ VOICE_INTERNAL_TOKEN: TOKEN });
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+1416${String(Date.now() % 10_000_000).padStart(7, "0").slice(0, 5)}${String(++n % 100).padStart(2, "0")}`;

async function aCall(s: Salon, from: string, status = "in_progress") {
  const [row] = await q(
    `INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, started_at) VALUES ($1, 'inbound', $2, '+15145550100', 'twilio', $3, now()) RETURNING id`,
    [s.tenantId, from, status],
  );
  return row.id as string;
}
type Out = { success: boolean; message: string; data?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- tool data
const tool = (s: Salon, callId: string, name: string, args: Record<string, unknown> = {}, token = TOKEN) =>
  call(h, "POST", "/internal/voice/tools", { origin: null, headers: { authorization: `Bearer ${token}` }, body: { tenantId: s.tenantId, callId, tool: name, args } });
const run = async (s: Salon, callId: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await tool(s, callId, name, args);
  expect([name, r.status]).toEqual([name, 200]);
  return r.body as Out;
};

describe("call tools for the voice service", () => {
  it("knows a returning caller, books them a real visit from the phone, lists and cancels it", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Priya", lastName: "Shah", phone: mobile } })).status).toBe(201);
    const callId = await aCall(s, mobile);

    expect((await run(s, callId, "find_client")).data).toEqual({ client: { first_name: "Priya", last_name: "Shah", visits: 0, last_visit: null, last_services: null, last_staff: null, upcoming_bookings: 0 } });
    const services = await run(s, callId, "list_services");
    expect(services.data.services).toEqual(expect.arrayContaining([expect.objectContaining({ id: s.svc.cut, name: "Cut", minutes: 30 })]));
    const times = await run(s, callId, "check_availability", { service_ids: [s.svc.cut], staff_id: s.staff[0], date: DAY });
    expect(times.success).toBe(true);
    const eleven = (times.data.times as { starts_at: string }[]).find((t) => t.starts_at === at(DAY, "11:00"));
    expect(eleven).toBeDefined();

    const booked = await run(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: eleven!.starts_at });
    expect(booked).toMatchObject({ success: true, data: { ref: expect.any(String), services: "Cut", staff: "Asha", manage_link: expect.stringContaining("/manage/") } });
    const [appt] = await q("SELECT a.source, c.first_name, c.phone_e164 FROM appointments a JOIN clients c ON c.id = a.client_id WHERE a.tenant_id = $1 AND a.ref_code = $2", [s.tenantId, booked.data.ref]);
    // The caller's own client record (not a new one), and marked as booked by the phone receptionist.
    expect(appt).toEqual({ source: "voice", first_name: "Priya", phone_e164: mobile });

    expect((await run(s, callId, "find_client")).data.client.upcoming_bookings).toBe(1);
    const mine = await run(s, callId, "my_appointments");
    expect(mine.data.bookings.map((b: { ref: string }) => b.ref)).toEqual([booked.data.ref]);
    expect(await run(s, callId, "cancel_appointment", { ref: booked.data.ref })).toMatchObject({ success: true });
    expect((await q("SELECT status FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, booked.data.ref]))[0].status).toBe("cancelled");

    // Every run is kept against the call.
    expect((await q("SELECT tool, status FROM tool_executions WHERE tenant_id = $1 AND call_id = $2 ORDER BY created_at", [s.tenantId, callId])).map((r) => `${r.tool}:${r.status}`)).toEqual([
      "find_client:completed",
      "list_services:completed",
      "check_availability:completed",
      "book_appointment:completed",
      "find_client:completed",
      "my_appointments:completed",
      "cancel_appointment:completed",
    ]);
  });

  it("a new caller is booked under the name they give, on their own number; a hidden number can't book", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const callId = await aCall(s, mobile);
    expect((await run(s, callId, "find_client")).data).toEqual({ client: null });
    const booked = await run(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[1], starts_at: at(DAY, "12:00"), name: "Neha Rao" });
    expect(booked.success).toBe(true);
    expect(await q("SELECT first_name, last_name FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [s.tenantId, mobile])).toEqual([{ first_name: "Neha", last_name: "Rao" }]);

    const hidden = await aCall(s, "anonymous");
    expect((await run(s, hidden, "find_client")).data).toEqual({ client: null });
    expect((await run(s, hidden, "list_services")).success).toBe(true);
    const refused = await run(s, hidden, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[1], starts_at: at(DAY, "13:00"), name: "X" });
    expect(refused).toMatchObject({ success: false, message: expect.stringContaining("hidden") });
  });

  it("runs only for a call the AI is on, in the salon it belongs to", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const ringing = await aCall(s, phone(), "ringing");
    const ended = await aCall(s, phone(), "completed");
    const theirs = await aCall(other, phone());
    for (const id of [ringing, ended]) expect((await tool(s, id, "list_services")).status).toBe(404);
    // Another salon's call, named under this salon: not found (RLS), so nothing of either salon is touched.
    expect((await tool(s, theirs, "list_services")).status).toBe(404);
    // And this salon's services can't be booked on another salon's call.
    const mine = await run(other, theirs, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "14:00"), name: "X" });
    expect(mine).toMatchObject({ success: false, message: expect.stringContaining("Unknown service") });
  });

  it("needs the internal token, a well-formed request, and a tool that exists", async () => {
    const s = await salonIn(h);
    const callId = await aCall(s, phone());
    expect((await tool(s, callId, "list_services", {}, "wrong-token-wrong-token-wrong-token-00")).status).toBe(401);
    expect((await call(h, "POST", "/internal/voice/tools", { origin: null, body: { tenantId: s.tenantId, callId, tool: "list_services", args: {} } })).status).toBe(401);
    expect((await call(h, "POST", "/internal/voice/tools", { origin: null, headers: { authorization: `Bearer ${TOKEN}` }, body: { tenantId: "nope", callId, tool: "list_services" } })).status).toBe(400);
    expect(await run(s, callId, "delete_everything")).toMatchObject({ success: false });
    expect(await run(s, callId, "check_availability", { service_ids: ["not-a-uuid"], staff_id: "any", date: DAY })).toMatchObject({ success: false });
  });

  it("says the tools not wired up yet can't be used, and the AI can still end the call", async () => {
    const s = await salonIn(h);
    const callId = await aCall(s, phone());
    expect(await run(s, callId, "take_message", { message: "Call me back", callback: true })).toMatchObject({ success: false, message: expect.stringContaining("isn't available on calls yet") });
    expect((await run(s, callId, "end_call", { reason: "done" })).success).toBe(true);
  });

  it("is refused outright when the API has no internal token set", async () => {
    const bare = await openHarness();
    try {
      const r = await bare.app.inject({ method: "POST", url: "/api/v1/internal/voice/tools", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, payload: JSON.stringify({ tenantId: "11111111-1111-4111-8111-111111111111", callId: "11111111-1111-4111-8111-111111111111", tool: "list_services" }) });
      expect(r.statusCode).toBe(404);
    } finally {
      await bare.close();
    }
  });
});
