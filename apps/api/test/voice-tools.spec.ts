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

  it("texts the caller one of the salon's own links, once per call, and says why when it can't", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const callId = await aCall(s, mobile);
    const log = () => q("SELECT event, channel, recipient, body FROM notification_log WHERE tenant_id = $1 AND event = 'call_link' ORDER BY created_at", [s.tenantId]);

    expect(await run(s, callId, "send_whatsapp", { kind: "booking_link" })).toMatchObject({ success: true, data: { channel: "sms" } });
    // Asked twice on the same call: sent once.
    expect((await run(s, callId, "send_whatsapp", { kind: "booking_link" })).success).toBe(true);
    const [slug] = await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]);
    expect(await log()).toEqual([{ event: "call_link", channel: "sms", recipient: mobile, body: expect.stringContaining(`booking page you asked for on the phone: ${h.env.BOOKING_URL}/${slug.slug}`) }]);

    // A booking's own links: only the caller's, only what it has.
    expect(await run(s, callId, "send_whatsapp", { kind: "manage_link" })).toMatchObject({ success: false, message: expect.stringContaining("booking reference") });
    expect(await run(s, callId, "send_whatsapp", { kind: "manage_link", ref: "NOPE12" })).toMatchObject({ success: false, message: expect.stringContaining("no upcoming booking") });
    const booked = await run(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "10:00"), name: "Lee" });
    expect(await run(s, callId, "send_whatsapp", { kind: "manage_link", ref: booked.data.ref })).toMatchObject({ success: true });
    expect((await log()).at(-1)!.body).toContain(`/manage/${booked.data.ref}`);
    expect(await run(s, callId, "send_whatsapp", { kind: "deposit_link", ref: booked.data.ref })).toMatchObject({ success: false, message: expect.stringContaining("no deposit") });

    const hidden = await aCall(s, "anonymous");
    expect(await run(s, hidden, "send_whatsapp", { kind: "location" })).toMatchObject({ success: false, message: expect.stringContaining("hidden") });
    expect((await log()).length).toBe(2);
  });

  it("sends the link on WhatsApp to a client who said yes to it, with the salon's approved template", async () => {
    const s = await salonIn(h);
    const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
    expect((await call(h, "POST", "/whatsapp/templates/call_link/submit?locale=en", { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: "call_link_v1", language: "en", event: "APPROVED" } })).status).toBe(200);
    const mobile = phone();
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Zoe", phone: mobile, optInWhatsapp: true } })).status).toBe(201);
    const callId = await aCall(s, mobile);
    expect(await run(s, callId, "send_whatsapp", { kind: "booking_link" })).toMatchObject({ success: true, data: { channel: "whatsapp" } });
    const [row] = await q("SELECT channel, recipient, payload->>'template' AS template FROM notification_log WHERE tenant_id = $1 AND event = 'call_link'", [s.tenantId]);
    expect(row).toEqual({ channel: "whatsapp", recipient: mobile, template: "call_link_v1" });
  });

  it("puts the caller through to the salon's transfer number only while the branch is open", async () => {
    const s = await salonIn(h);
    const callId = await aCall(s, phone());
    expect(await run(s, callId, "transfer_call", { reason: "wants a person" })).toMatchObject({ success: false, message: expect.stringContaining("no transfer number") });
    const [agent] = await q("INSERT INTO agents (tenant_id, name, transfer_number) VALUES ($1, 'Desk', '+14165550000') RETURNING id", [s.tenantId]);
    await q("UPDATE calls SET agent_id = $1 WHERE id = $2", [agent.id, callId]);
    await q("UPDATE business_hours SET is_closed = false, open_time = '00:00', close_time = '23:59', break_start = NULL, break_end = NULL WHERE tenant_id = $1", [s.tenantId]);
    expect(await run(s, callId, "transfer_call", { reason: "wants a person" })).toMatchObject({ success: true, message: expect.stringContaining("Transferring") });
    await q("UPDATE business_hours SET is_closed = true WHERE tenant_id = $1", [s.tenantId]);
    expect(await run(s, callId, "transfer_call", { reason: "wants a person" })).toMatchObject({ success: false, message: expect.stringContaining("right now") });
    expect((await run(s, callId, "end_call", { reason: "done" })).success).toBe(true);
  });

  it("moves the caller's booking to a free time by the booking page's rules, and says when a time is taken", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const callId = await aCall(s, mobile);
    const booked = await run(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "10:00"), name: "Ravi K" });
    expect(booked.success).toBe(true);
    // Someone else has Asha at 15:00.
    const other = await aCall(s, phone());
    expect((await run(s, other, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "15:00"), name: "Other" })).success).toBe(true);

    expect(await run(s, callId, "reschedule_appointment", { ref: booked.data.ref, starts_at: at(DAY, "15:00") })).toMatchObject({ success: false });
    const moved = await run(s, callId, "reschedule_appointment", { ref: booked.data.ref, starts_at: at(DAY, "16:00") });
    expect(moved).toMatchObject({ success: true, data: { manage_link: expect.stringContaining("/manage/") } });
    const [row] = await q("SELECT starts_at FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, booked.data.ref]);
    expect(new Date(row.starts_at).toISOString()).toBe(at(DAY, "16:00"));
    // Another caller can't move it.
    expect(await run(s, other, "reschedule_appointment", { ref: booked.data.ref, starts_at: at(DAY, "17:00") })).toMatchObject({ success: false });
    // Inside the salon's change window (4 hours by default): too late on the phone too.
    const soon = await q("UPDATE appointments SET starts_at = now() + interval '2 hours', ends_at = now() + interval '150 minutes' WHERE tenant_id = $1 AND ref_code = $2 RETURNING id", [s.tenantId, booked.data.ref]);
    expect(soon).toHaveLength(1);
    await q("UPDATE appointment_items SET starts_at = now() + interval '2 hours', ends_at = now() + interval '150 minutes' WHERE appointment_id = $1", [soon[0].id]);
    expect(await run(s, callId, "reschedule_appointment", { ref: booked.data.ref, starts_at: at(DAY, "17:00") })).toMatchObject({ success: false, message: expect.stringMatching(/late|window|call/i) });
  });

  it("confirms the caller is coming once, in the audit log", async () => {
    const s = await salonIn(h);
    const callId = await aCall(s, phone());
    const booked = await run(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[1], starts_at: at(DAY, "10:30"), name: "Mira" });
    const first = await run(s, callId, "confirm_appointment", { ref: booked.data.ref });
    const again = await run(s, callId, "confirm_appointment", { ref: booked.data.ref });
    expect([first.success, again.success]).toEqual([true, true]);
    expect(first.message).not.toBe(again.message);
    expect(await q("SELECT diff->>'via' AS via FROM audit_logs WHERE tenant_id = $1 AND action = 'appointment.client_confirmed'", [s.tenantId])).toEqual([{ via: "voice" }]);
    expect(await run(s, callId, "confirm_appointment", { ref: "NOPE99" })).toMatchObject({ success: false });
  });

  it("puts the caller on the waitlist for the day and time of day they want", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const callId = await aCall(s, mobile);
    // A new caller must give a name.
    expect(await run(s, callId, "add_to_waitlist", { service_ids: [s.svc.cut], staff_id: "any", date: DAY })).toMatchObject({ success: false, message: expect.stringContaining("name") });
    const r = await run(s, callId, "add_to_waitlist", { service_ids: [s.svc.cut, s.svc.colour], staff_id: s.staff[0], date: DAY, earliest: "09:00", latest: "11:30", name: "Asha Patel" });
    expect(r.success).toBe(true);
    const [w] = await q("SELECT w.date_from::text AS from, w.date_to::text AS to, w.time_pref, w.notes, w.staff_id, c.first_name, c.phone_e164 FROM waitlist w JOIN clients c ON c.id = w.client_id WHERE w.tenant_id = $1", [s.tenantId]);
    expect(w).toMatchObject({ from: DAY, to: DAY, time_pref: "morning", staff_id: s.staff[0], first_name: "Asha", phone_e164: mobile });
    expect(w.notes).toContain("Between 09:00 and 11:30");
    expect(w.notes).toContain("Also: Colour");
  });

  it("saves feedback on the caller's last visit as a review; an unhappy one is a task for the manager", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    const callId = await aCall(s, mobile);
    // No visit yet: nothing to rate.
    expect(await run(s, callId, "record_feedback", { rating: 5 })).toMatchObject({ success: false });
    const booked = await run(s, callId, "book_appointment", { service_ids: [s.svc.cut], staff_id: s.staff[0], starts_at: at(DAY, "11:00"), name: "Kiran" });
    await q("UPDATE appointments SET status = 'completed' WHERE tenant_id = $1 AND ref_code = $2", [s.tenantId, booked.data.ref]);
    const fb = await run(s, callId, "record_feedback", { rating: 2, comment: "Waited 30 minutes" });
    expect(fb).toMatchObject({ success: true, data: { follow_up: true } });
    expect(await q("SELECT rating, comment, source, is_public FROM reviews WHERE tenant_id = $1", [s.tenantId])).toEqual([{ rating: 2, comment: "Waited 30 minutes", source: "voice", is_public: false }]);
    expect((await q("SELECT title, priority FROM tasks WHERE tenant_id = $1", [s.tenantId]))[0]).toMatchObject({ title: expect.stringContaining("2★"), priority: "high" });
    expect(await run(s, callId, "record_feedback", { rating: 5 })).toMatchObject({ success: false, message: expect.stringContaining("already") });
  });

  it("takes a message for the team as a task with the caller's number", async () => {
    const s = await salonIn(h);
    const mobile = phone();
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Dev", phone: mobile } })).status).toBe(201);
    const callId = await aCall(s, mobile);
    expect((await run(s, callId, "take_message", { message: "Is parking free on Sundays?", callback: true })).success).toBe(true);
    const hidden = await aCall(s, "anonymous");
    expect((await run(s, hidden, "take_message", { message: "Thanks for the great cut", callback: false, name: "Sam" })).success).toBe(true);
    const tasks = await q("SELECT t.title, t.description, t.priority, c.first_name FROM tasks t LEFT JOIN clients c ON c.id = t.client_id WHERE t.tenant_id = $1 ORDER BY t.created_at", [s.tenantId]);
    expect(tasks).toEqual([
      { title: "Dev: please call back (phone receptionist)", description: `Is parking free on Sundays?\nCaller: ${mobile}`, priority: "high", first_name: "Dev" },
      { title: "Sam: message (phone receptionist)", description: "Thanks for the great cut\nCaller ID hidden", priority: "normal", first_name: null },
    ]);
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
