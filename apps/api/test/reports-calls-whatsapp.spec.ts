// Phase 15 (Dev B): GET /reports/calls and GET /reports/whatsapp. The right numbers on seeded rows (each definition of
// migration 20261210000500's views), the salon's days (Kolkata, and Toronto across both clock changes), another salon's
// rows never counted, who may read them (owners and managers; not the front desk or staff), the notifications module
// for WhatsApp, and the CSV / XLSX downloads.
import ExcelJS from "exceljs";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { WaInboundService } from "../src/modules/whatsapp/wa-inbound.service";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(async () => {
  await h.close();
});

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;

async function salon(timezone = "Asia/Kolkata") {
  const o = await register(h, { timezone });
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  const branchId = (await q("SELECT id FROM branches WHERE tenant_id = $1 LIMIT 1", [tenantId]))[0].id as string;
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId]))[0].id as string;
  return { ...o, tenantId, branchId, agentId };
}
type Salon = Awaited<ReturnType<typeof salon>>;

let seq = 0;
async function addCall(
  s: Salon,
  at: string,
  over: { direction?: string; status?: string; answeredBy?: string | null; answered?: boolean; durationS?: number | null; provider?: string; deleted?: boolean } = {},
) {
  const answeredAt = over.answered ? at : null;
  const [row] = await q(
    `INSERT INTO calls (tenant_id, agent_id, direction, from_e164, to_e164, provider, provider_call_sid, status, answered_by, answered_at, created_at, started_at, duration_s, deleted_at)
     VALUES ($1, $2, $3, '+919800000001', '+14165550100', $4, $5, $6, $7, $8, $9, $9, $10, $11) RETURNING id`,
    [
      s.tenantId,
      s.agentId,
      over.direction ?? "inbound",
      over.provider ?? "twilio",
      `CA-p15-${process.pid}-${++seq}`,
      over.status ?? "completed",
      over.answeredBy ?? null,
      answeredAt,
      at,
      over.durationS ?? null,
      over.deleted ? at : null,
    ],
  );
  return row.id as string;
}
const summary = (s: Salon, callId: string, sentiment: string | null, outcome: string | null) =>
  q("INSERT INTO call_summaries (tenant_id, call_id, summary, sentiment, outcome) VALUES ($1, $2, 'A call.', $3, $4)", [s.tenantId, callId, sentiment, outcome]);

async function appointment(s: Salon, status: string, source = "voice", createdAt?: string) {
  const ref = `P15${process.pid % 1000}${++seq}`;
  const [a] = await q(
    `INSERT INTO appointments (tenant_id, branch_id, ref_code, status, source, starts_at, ends_at, created_at)
     VALUES ($1, $2, $3, $4, $5, now() - interval '2 days', now() - interval '2 days' + interval '30 minutes', coalesce($6::timestamptz, now())) RETURNING id`,
    [s.tenantId, s.branchId, ref, status, source, createdAt ?? null],
  );
  return { id: a.id as string, ref };
}
/**
 * A sale paid in full for the appointment (total in major units): one service line of that total (no tax), and
 * optionally a refund on that line (`refundAt`: when it was given back; default now).
 */
async function paidSale(s: Salon, appointmentId: string, total: string, refund?: string, status = "paid", refundAt?: string) {
  const [sale] = await q(
    "INSERT INTO sales (tenant_id, branch_id, appointment_id, status, subtotal, total, paid_total, closed_at) VALUES ($1, $2, $3, $4, $5, $5, $5, now() - interval '1 day') RETURNING id",
    [s.tenantId, s.branchId, appointmentId, status, total],
  );
  const [line] = await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total) VALUES ($1, $2, 'service', 'Cut', $3, $3) RETURNING id", [s.tenantId, sale.id, total]);
  const [pay] = await q("INSERT INTO payments (tenant_id, sale_id, method, amount) VALUES ($1, $2, 'cash', $3) RETURNING id", [s.tenantId, sale.id, total]);
  if (refund)
    await q("INSERT INTO refunds (tenant_id, payment_id, sale_item_id, amount, created_at) VALUES ($1, $2, $3, $4, coalesce($5::timestamptz, now()))", [s.tenantId, pay.id, line.id, refund, refundAt ?? null]);
  return sale.id as string;
}
const booked = (s: Salon, where: { callId?: string; conversationId?: string }, ref: string, ok = true, status = "completed") =>
  q("INSERT INTO tool_executions (tenant_id, call_id, conversation_id, tool, input, output, status) VALUES ($1, $2, $3, 'book_appointment', '{}', $4, $5)", [
    s.tenantId,
    where.callId ?? null,
    where.conversationId ?? null,
    JSON.stringify({ success: ok, message: ok ? `Booked ${ref}` : "Taken", data: ok ? { ref } : null }),
    status,
  ]);

const get = (s: { token: string }, path: string) => call(h, "GET", path, { token: s.token });
/** A download: the status, headers, text and raw bytes. */
async function download(s: { token: string }, path: string) {
  const r = await h.app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${s.token}`, origin: "http://localhost:5173" } });
  return { status: r.statusCode, headers: r.headers, text: r.body, raw: r.rawPayload };
}

// 2026-11-10 in Kolkata (UTC+5:30) runs from 2026-11-09T18:30Z to 2026-11-10T18:30Z.
const D10 = "2026-11-10T05:00:00Z";
const D11 = "2026-11-11T05:00:00Z";

describe("GET /reports/calls", () => {
  it("counts volume, answers, misses, voicemail, talk time, AI bookings and their revenue, outcomes and sentiment", async () => {
    const s = await salon();
    const ai = await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 60 });
    await summary(s, ai, "positive", "booked");
    await addCall(s, D10, { answered: true, answeredBy: "salon", durationS: 30 }); // put through to the salon: no summary
    await addCall(s, D10, { status: "no_answer" }); // missed
    await addCall(s, D10, { status: "ringing" }); // not over yet: neither answered nor missed
    const out = await addCall(s, D11, { direction: "outbound", answered: true, answeredBy: "ai", durationS: 90 });
    await summary(s, out, "negative", "info");
    await addCall(s, D11, { direction: "outbound", status: "voicemail", answered: true, answeredBy: "machine", durationS: 12 });
    await addCall(s, D11, { direction: "outbound", status: "no_answer" });
    // Not counted: the dashboard's browser test call, a deleted call, a call the day before (23:30 local on the 9th).
    const test = await addCall(s, D10, { provider: "browser", answered: true, answeredBy: "ai", durationS: 40 });
    await addCall(s, D10, { deleted: true, answered: true, answeredBy: "ai", durationS: 50 });
    await addCall(s, "2026-11-09T18:00:00Z", { answered: true, answeredBy: "ai" });

    // The AI booked two visits on calls: one done and paid (500.00, 100.00 given back), one still to come.
    const done = await appointment(s, "completed");
    await paidSale(s, done.id, "500.00", "100.00");
    await booked(s, { callId: ai }, done.ref);
    const later = await appointment(s, "confirmed");
    await booked(s, { callId: out }, later.ref);
    // Not bookings: a failed tool run, a booking on the browser test call, a reference that isn't an appointment.
    await booked(s, { callId: ai }, "NOPE", false, "failed");
    const onTest = await appointment(s, "completed");
    await booked(s, { callId: test }, onTest.ref);
    await booked(s, { callId: ai }, "ZZZ999");
    // tool_executions.created_at is now: keep the bookings in the range.
    await q("UPDATE tool_executions SET created_at = $2 WHERE tenant_id = $1", [s.tenantId, D10]);

    // Another salon's calls on the same days never show.
    const other = await salon();
    const theirs = await addCall(other, D10, { answered: true, answeredBy: "ai", durationS: 999 });
    const theirAppt = await appointment(other, "completed");
    await paidSale(other, theirAppt.id, "9999.00");
    await booked(other, { callId: theirs }, theirAppt.ref);
    await q("UPDATE tool_executions SET created_at = $2 WHERE tenant_id = $1", [other.tenantId, D10]);

    const r = await get(s, "/reports/calls?from=2026-11-10&to=2026-11-11");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ from: "2026-11-10", to: "2026-11-11", timezone: "Asia/Kolkata", currency: "INR", setup: { liveAgents: 1, activeNumbers: 0 } });
    expect(r.body.totals).toEqual({
      calls: 7,
      inbound: 4,
      outbound: 3,
      inboundAnswered: 2,
      inboundAnsweredByAi: 1,
      inboundAnsweredBySalon: 1,
      inboundMissed: 1,
      inboundRinging: 1,
      answerRate: 0.6667,
      outboundReached: 1,
      outboundVoicemail: 1,
      outboundNotReached: 1,
      outboundRinging: 0,
      reachRate: 0.3333,
      talkSeconds: 180,
      avgDurationS: 60,
      aiBookings: 2,
      aiBookingsCompleted: 1,
      aiBookedRevenue: "400.00",
    });
    expect(r.body.days).toEqual([
      { date: "2026-11-10", inbound: 4, outbound: 0, answered: 2, reached: 0, missed: 1, aiBookings: 2 },
      // Review fix: an outbound call a person picked up is "reached", not "answered" (answered is inbound only).
      { date: "2026-11-11", inbound: 0, outbound: 3, answered: 0, reached: 1, missed: 0, aiBookings: 0 },
    ]);
    const outcomes = Object.fromEntries(r.body.outcomes.map((o: { outcome: string; count: number }) => [o.outcome, o.count]));
    expect(outcomes).toEqual({ booked: 1, rescheduled: 0, cancelled: 0, feedback: 0, info: 1, transfer: 0, voicemail: 0, no_outcome: 0, none: 1 });
    expect(r.body.sentiment).toEqual([
      { sentiment: "positive", count: 1 },
      { sentiment: "neutral", count: 0 },
      { sentiment: "negative", count: 1 },
    ]);

    // The other salon sees only its own call.
    const o = await get(other, "/reports/calls?from=2026-11-10&to=2026-11-11");
    expect(o.body.totals).toMatchObject({ calls: 1, inboundAnswered: 1, talkSeconds: 999, aiBookings: 1, aiBookedRevenue: "9999.00" });
  });

  it("no calls: zeros, and rates are null rather than 0% or NaN", async () => {
    const s = await salon();
    const r = await get(s, "/reports/calls?from=2026-11-01&to=2026-11-03");
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({ calls: 0, answerRate: null, reachRate: null, avgDurationS: null, aiBookedRevenue: "0.00" });
    expect(r.body.days.map((d: { date: string }) => d.date)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    expect(r.body.setup).toEqual({ liveAgents: 1, activeNumbers: 0 });
  });

  it("the salon's days across both of Toronto's clock changes (23- and 25-hour days)", async () => {
    const s = await salon("America/Toronto");
    // 2026-03-08: clocks go forward at 02:00, the day is 05:00Z … 04:00Z next day.
    const taken = { answered: true, answeredBy: "ai" };
    await addCall(s, "2026-03-08T04:30:00Z", taken); // 23:30 on the 7th
    await addCall(s, "2026-03-09T03:30:00Z", taken); // 23:30 EDT on the 8th
    await addCall(s, "2026-03-09T04:30:00Z", taken); // 00:30 on the 9th
    // 2026-11-01: clocks go back at 02:00, the day is 04:00Z … 05:00Z next day.
    await addCall(s, "2026-11-01T03:30:00Z", taken); // 23:30 EDT on Oct 31
    await addCall(s, "2026-11-01T04:30:00Z", taken); // 00:30 on the 1st
    await addCall(s, "2026-11-02T04:30:00Z", taken); // 23:30 EST on the 1st
    await addCall(s, "2026-11-02T05:30:00Z", taken); // 00:30 on the 2nd
    const spring = await get(s, "/reports/calls?from=2026-03-08&to=2026-03-08");
    expect(spring.body.totals.calls).toBe(1);
    expect(spring.body.days).toEqual([{ date: "2026-03-08", inbound: 1, outbound: 0, answered: 1, reached: 0, missed: 0, aiBookings: 0 }]);
    const fall = await get(s, "/reports/calls?from=2026-11-01&to=2026-11-01");
    expect(fall.body.totals.calls).toBe(2);
    expect(fall.body.days).toEqual([{ date: "2026-11-01", inbound: 2, outbound: 0, answered: 2, reached: 0, missed: 0, aiBookings: 0 }]);
  });

  it("owners and managers only: the front desk and staff get 403, signed out 401", async () => {
    const s = await salon();
    expect((await get(await joinAs(h, s.token, "manager"), "/reports/calls")).status).toBe(200);
    for (const role of ["receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      const r = await get(m, "/reports/calls");
      expect([role, r.status, r.body.error.code]).toEqual([role, 403, "FORBIDDEN"]);
    }
    expect((await call(h, "GET", "/reports/calls")).status).toBe(401);
  });

  it("has no module of its own: a salon with every module off still reads it", async () => {
    const s = await salon();
    await q("UPDATE tenants SET enabled_modules = '{}' WHERE id = $1", [s.tenantId]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    expect((await get(s, "/reports/calls")).status).toBe(200);
  });

  it("defaults to the 30 salon days to today; refuses a backwards or too long range", async () => {
    const s = await salon();
    const r = await get(s, "/reports/calls");
    expect(r.status).toBe(200);
    expect(r.body.days).toHaveLength(30);
    expect(r.body.to).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date()));
    for (const bad of ["?from=2026-11-10&to=2026-11-01", "?from=2025-01-01&to=2026-11-01", "?from=2026-02-30", "?format=pdf"]) {
      const x = await get(s, `/reports/calls${bad}`);
      expect([bad, x.status, x.body.error.code]).toEqual([bad, 400, "VALIDATION_ERROR"]);
    }
  });

  it("downloads as CSV and XLSX", async () => {
    const s = await salon();
    await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 60 });
    await addCall(s, D10, { status: "busy" });
    const csv = await download(s, "/reports/calls?from=2026-11-10&to=2026-11-10&format=csv");
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toMatch(/^text\/csv/);
    expect(csv.headers["content-disposition"]).toBe('attachment; filename="calls-2026-11-10-2026-11-10.csv"');
    expect(csv.text).toContain("Answer rate,,,50.0%,");
    expect(csv.text).toContain("2026-11-10,2,0,1,0,1,0");
    const x = await download(s, "/reports/calls?from=2026-11-10&to=2026-11-10&format=xlsx");
    expect(x.status).toBe(200);
    expect(x.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.raw as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By day", "Outcomes", "Sentiment"]);
    expect(wb.getWorksheet("By day")!.getRow(2).values).toEqual([undefined, "2026-11-10", 2, 0, 1, 0, 1, 0]);
  });
});

/** A WhatsApp message the salon sent (a notification_log row) with the status Meta last reported. */
async function waSent(s: Salon, at: string, status: string, event = "reminder_24h", extra: { pricing?: { category: string; billable: boolean } } = {}) {
  const [n] = await q(
    "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, provider_id, created_at, sent_at) VALUES ($1, $2, 'whatsapp', '+919800000001', $3, $4, $5, $6, $7) RETURNING id",
    [s.tenantId, event, status, `p15:${++seq}`, `wamid.${seq}`, at, status === "queued" || status === "failed" ? null : at],
  );
  if (extra.pricing)
    await q(
      "INSERT INTO wa_message_costs (tenant_id, notification_id, provider_message_id, category, meta_category, pricing_type, billable, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [s.tenantId, n.id, `wamid.${seq}`, extra.pricing.category, extra.pricing.category.toUpperCase(), extra.pricing.billable ? "regular" : "free_customer_service", extra.pricing.billable, at],
    );
  return n.id as string;
}
async function conversation(s: Salon) {
  return (await q("INSERT INTO conversations (tenant_id, channel, external_id) VALUES ($1, 'whatsapp', '+919800000001') RETURNING id", [s.tenantId]))[0].id as string;
}

describe("GET /reports/whatsapp", () => {
  it("counts sent, delivered, read and failed, bot replies, messages in, bookings on WhatsApp and Meta's charges", async () => {
    const s = await salon();
    await waSent(s, D10, "read", "reminder_24h", { pricing: { category: "utility", billable: true } });
    await waSent(s, D10, "delivered", "reminder_24h", { pricing: { category: "utility", billable: false } });
    await waSent(s, D10, "sent", "booking_confirmed");
    await waSent(s, D11, "failed", "campaign");
    await waSent(s, D11, "queued", "campaign"); // not handed to Meta yet
    await waSent(s, "2026-11-09T18:00:00Z", "read"); // the 9th: outside
    // A bot reply and a person's reply from the Inbox (both logged as inbox_reply), and two messages in.
    const conv = await conversation(s);
    const [bot] = await q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, bot, created_at) VALUES ($1, $2, 'outbound', 'Hi!', 'read', true, $3) RETURNING id", [s.tenantId, conv, D10]);
    const [human] = await q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, bot, created_at) VALUES ($1, $2, 'outbound', 'Sure', 'delivered', false, $3) RETURNING id", [s.tenantId, conv, D10]);
    await q("INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, created_at, sent_at) VALUES ($1, 'inbox_reply', 'whatsapp', '+919800000001', 'read', $2, $3, $3)", [s.tenantId, `inbox:${bot.id}`, D10]);
    await q("INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, created_at, sent_at) VALUES ($1, 'inbox_reply', 'whatsapp', '+919800000001', 'delivered', $2, $3, $3)", [s.tenantId, `inbox:${human.id}`, D10]);
    for (const at of [D10, D11]) await q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, created_at) VALUES ($1, $2, 'inbound', 'Hello', 'received', $3)", [s.tenantId, conv, at]);
    // Not WhatsApp: a text message.
    await q("INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, created_at, sent_at) VALUES ($1, 'reminder_24h', 'sms', '+919800000001', 'delivered', $2, $3, $3)", [s.tenantId, `p15:${++seq}`, D10]);

    // Bookings on WhatsApp in the range: one the AI made (completed, paid 800.00), one in the booking Flow (cancelled);
    // a phone booking isn't WhatsApp's.
    const byAi = await appointment(s, "completed", "whatsapp", D10);
    await paidSale(s, byAi.id, "800.00");
    await booked(s, { conversationId: conv }, byAi.ref);
    await appointment(s, "cancelled", "whatsapp", D11);
    await appointment(s, "completed", "voice", D10);
    await appointment(s, "completed", "whatsapp", "2026-11-12T05:00:00Z"); // after the range

    // Meta's charges for the range's (UTC) days, and one outside.
    for (const [day, category, cost] of [["2026-11-10", "UTILITY", "0.1250"], ["2026-11-11", "MARKETING", "0.5000"], ["2026-11-12", "MARKETING", "9.0000"]])
      await q("INSERT INTO wa_cost_days (tenant_id, day, category, pricing_type, volume, cost, currency) VALUES ($1, $2, $3, 'regular', 1, $4, 'INR')", [s.tenantId, day, category, cost]);
    await q("INSERT INTO wa_accounts (tenant_id, waba_id, phone_number_id, display_number, status) VALUES ($1, 'waba-p15', $2, '+91 98000 00001', 'connected')", [s.tenantId, `pn-p15-${process.pid}-${++seq}`]);

    // Another salon's messages and bookings on the same days never count.
    const other = await salon();
    await waSent(other, D10, "read");
    await appointment(other, "completed", "whatsapp", D10);

    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-11");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ from: "2026-11-10", to: "2026-11-11", connected: true, currency: "INR" });
    expect(r.body.totals).toEqual({
      messages: 7,
      queued: 1,
      sent: 6,
      notSent: 0,
      delivered: 4,
      read: 2,
      failed: 1,
      deliveryRate: 0.6667,
      readRate: 0.5,
      botReplies: 1,
      received: 2,
    });
    expect(r.body.days).toEqual([
      { date: "2026-11-10", sent: 5, delivered: 4, read: 2, failed: 0, notSent: 0, received: 1 },
      { date: "2026-11-11", sent: 1, delivered: 0, read: 0, failed: 1, notSent: 0, received: 1 },
    ]);
    expect(r.body.events).toEqual([
      { event: "inbox_reply", sent: 2, delivered: 2, read: 1, failed: 0, notSent: 0 },
      { event: "reminder_24h", sent: 2, delivered: 2, read: 1, failed: 0, notSent: 0 },
      { event: "booking_confirmed", sent: 1, delivered: 0, read: 0, failed: 0, notSent: 0 },
      { event: "campaign", sent: 1, delivered: 0, read: 0, failed: 1, notSent: 0 },
    ]);
    expect(r.body.bookings).toEqual({ total: 2, byAi: 1, byFlow: 1, other: 0, completed: 1, cancelled: 1, revenue: "800.00" });
    expect(r.body.cost).toMatchObject({ currency: "INR", totalCost: 0.625 });
    const cats = Object.fromEntries(r.body.cost.categories.map((c: { category: string }) => [c.category, c]));
    expect(cats.utility).toEqual({ category: "utility", sent: 2, charged: 1, free: 1, cost: 0.125 });
    expect(cats.marketing).toMatchObject({ sent: 0, cost: 0.5 });

    const o = await get(other, "/reports/whatsapp?from=2026-11-10&to=2026-11-11");
    expect(o.body.totals).toMatchObject({ messages: 1, read: 1 });
    expect(o.body).toMatchObject({ connected: false, bookings: { total: 1 }, cost: { totalCost: 0, currency: null } });
  });

  it("nothing sent: zeros and null rates", async () => {
    const s = await salon();
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.body.totals).toMatchObject({ sent: 0, deliveryRate: null, readRate: null });
    expect(r.body.connected).toBe(false);
  });

  it("the salon's days across Toronto's spring clock change", async () => {
    const s = await salon("America/Toronto");
    await waSent(s, "2026-03-08T04:30:00Z", "read"); // 23:30 on the 7th
    await waSent(s, "2026-03-09T03:30:00Z", "read"); // 23:30 EDT on the 8th
    await waSent(s, "2026-03-09T04:30:00Z", "read"); // 00:30 on the 9th
    const r = await get(s, "/reports/whatsapp?from=2026-03-08&to=2026-03-08");
    expect(r.body.days).toEqual([{ date: "2026-03-08", sent: 1, delivered: 1, read: 1, failed: 0, notSent: 0, received: 0 }]);
  });

  it("owners and managers only, and only with the notifications module on", async () => {
    const s = await salon();
    expect((await get(await joinAs(h, s.token, "manager"), "/reports/whatsapp")).status).toBe(200);
    for (const role of ["receptionist", "staff"]) {
      const r = await get(await joinAs(h, s.token, role), "/reports/whatsapp");
      expect([role, r.status]).toEqual([role, 403]);
    }
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'notifications') WHERE id = $1", [s.tenantId]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const off = await get(s, "/reports/whatsapp");
    expect([off.status, off.body.error.code]).toEqual([403, "MODULE_DISABLED"]);
  });

  it("downloads as CSV and XLSX", async () => {
    const s = await salon();
    await waSent(s, D10, "read");
    await waSent(s, D10, "failed");
    const csv = await download(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10&format=csv");
    expect(csv.headers["content-disposition"]).toBe('attachment; filename="whatsapp-2026-11-10-2026-11-10.csv"');
    expect(csv.text).toContain("Delivery rate,,,50.0%,");
    expect(csv.text).toContain("Read rate,,,100.0%,");
    const x = await download(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10&format=xlsx");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.raw as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "By day", "By message", "Cost"]);
    expect(wb.getWorksheet("By day")!.getRow(2).values).toEqual([undefined, "2026-11-10", 2, 1, 1, 1, 0, 0]);
  });
});

describe("the reports' views", () => {
  it("read with the caller's rights (security_invoker), so row-level security keeps each salon to its own rows", async () => {
    const rows = await q(
      "SELECT c.relname, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'v' AND c.relname = ANY($1) ORDER BY 1",
      [["report_ai_bookings", "report_appointment_revenue", "report_call_facts", "report_wa_messages"]],
    );
    expect(rows.map((r) => r.relname)).toEqual(["report_ai_bookings", "report_appointment_revenue", "report_call_facts", "report_wa_messages"]);
    for (const r of rows) expect(r.reloptions).toContain("security_invoker=true");
  });
});

// Review fixes (Phase 15 review): each with the rows that showed the problem.
describe("review fixes: calls", () => {
  it("an AI-answered call that ends with openai_closed (status failed, answered_at kept) is answered, not missed", async () => {
    const s = await salon();
    await addCall(s, D10, { status: "failed", answered: true, answeredBy: "ai", durationS: 20 });
    const r = await get(s, "/reports/calls?from=2026-11-10&to=2026-11-10");
    expect(r.body.totals).toMatchObject({ inbound: 1, inboundAnswered: 1, inboundAnsweredByAi: 1, inboundMissed: 0, answerRate: 1 });
    expect(r.body.days).toEqual([{ date: "2026-11-10", inbound: 1, outbound: 0, answered: 1, reached: 0, missed: 0, aiBookings: 0 }]);
  });

  it("an inbound call a machine took is missed, so answered + missed + ringing = inbound (QA probe)", async () => {
    const s = await salon();
    await addCall(s, D10, { answered: true, answeredBy: "ai" });
    await addCall(s, D10, { status: "completed", answered: true, answeredBy: "machine" });
    const t = (await get(s, "/reports/calls?from=2026-11-10&to=2026-11-10")).body.totals;
    expect(t).toMatchObject({ inbound: 2, inboundAnswered: 1, inboundMissed: 1, inboundRinging: 0, answerRate: 0.5 });
  });

  it("a booking two successful tool runs name (a retry) is one booking, on the first run's day (QA probe)", async () => {
    const s = await salon();
    const c = await addCall(s, D10, { answered: true, answeredBy: "ai" });
    const v = await appointment(s, "completed");
    await paidSale(s, v.id, "100.00");
    await booked(s, { callId: c }, v.ref);
    await booked(s, { callId: c }, v.ref);
    await q("UPDATE tool_executions SET created_at = $2 WHERE tenant_id = $1", [s.tenantId, D10]);
    const r = (await get(s, "/reports/calls?from=2026-11-10&to=2026-11-11")).body;
    expect(r.totals).toMatchObject({ aiBookings: 1, aiBookedRevenue: "100.00" });
    expect(r.days.map((d: { aiBookings: number }) => d.aiBookings)).toEqual([1, 0]);
  });

  it("a tool run in one salon naming another salon's booking reference is nobody's booking", async () => {
    const a = await salon();
    const b = await salon();
    const theirs = await appointment(b, "completed");
    await paidSale(b, theirs.id, "700.00");
    const c = await addCall(a, D10, { answered: true, answeredBy: "ai" });
    await booked(a, { callId: c }, theirs.ref);
    await q("UPDATE tool_executions SET created_at = $2 WHERE tenant_id = $1", [a.tenantId, D10]);
    expect((await get(a, "/reports/calls?from=2026-11-10&to=2026-11-10")).body.totals).toMatchObject({ aiBookings: 0, aiBookedRevenue: "0.00" });
    expect((await get(b, "/reports/calls?from=2026-11-10&to=2026-11-10")).body.totals).toMatchObject({ aiBookings: 0, aiBookedRevenue: "0.00" });
  });

  it("AI-booked revenue: a void sale never counts, a refund given back on a later day is taken off", async () => {
    const s = await salon();
    const c = await addCall(s, D10, { answered: true, answeredBy: "ai" });
    const v = await appointment(s, "completed");
    await paidSale(s, v.id, "300.00", undefined, "void");
    await paidSale(s, v.id, "500.00", "120.00", "paid", "2026-11-20T05:00:00Z");
    await booked(s, { callId: c }, v.ref);
    await q("UPDATE tool_executions SET created_at = $2 WHERE tenant_id = $1", [s.tenantId, D10]);
    expect((await get(s, "/reports/calls?from=2026-11-10&to=2026-11-10")).body.totals).toMatchObject({ aiBookings: 1, aiBookedRevenue: "380.00" });
  });

  it("visit revenue is the service and product lines before tax: no tip, wallet top-up or gift card; a refund takes off its share", async () => {
    const s = await salon();
    const c = await addCall(s, D10, { answered: true, answeredBy: "ai" });
    const v = await appointment(s, "completed");
    // Service 1180.00 (180.00 tax), product 236.00 (36.00 tax), a 500.00 wallet top-up, a 300.00 gift card, a 50.00 tip.
    const [sale] = await q(
      "INSERT INTO sales (tenant_id, branch_id, appointment_id, status, subtotal, tax_total, tip_total, total, paid_total, closed_at) VALUES ($1, $2, $3, 'paid', 2000, 216, 50, 2266, 2266, now()) RETURNING id",
      [s.tenantId, s.branchId, v.id],
    );
    const line = async (type: string, total: string, tax: string) =>
      (await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax) VALUES ($1, $2, $3, $6, $4, $4, $5) RETURNING id", [s.tenantId, sale.id, type, total, tax, type]))[0].id as string;
    const service = await line("service", "1180.00", "180.00");
    await line("product", "236.00", "36.00");
    const wallet = await line("wallet", "500.00", "0");
    await line("gift_card", "300.00", "0");
    const [pay] = await q("INSERT INTO payments (tenant_id, sale_id, method, amount) VALUES ($1, $2, 'cash', 2266) RETURNING id", [s.tenantId, sale.id]);
    // 118.00 back on the service (100.00 before tax), 100.00 back on the top-up, 50.00 tip back: only the first counts.
    for (const [item, amount] of [[service, "118.00"], [wallet, "100.00"], [null, "50.00"]])
      await q("INSERT INTO refunds (tenant_id, payment_id, sale_item_id, amount) VALUES ($1, $2, $3, $4)", [s.tenantId, pay.id, item, amount]);
    await booked(s, { callId: c }, v.ref);
    await q("UPDATE tool_executions SET created_at = $2 WHERE tenant_id = $1", [s.tenantId, D10]);
    // 1000.00 + 200.00 − 100.00
    expect((await get(s, "/reports/calls?from=2026-11-10&to=2026-11-10")).body.totals.aiBookedRevenue).toBe("1100.00");
  });

  it("AI-booked revenue is null when the POS module is off, as the dashboard's money", async () => {
    const s = await salon();
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'pos') WHERE id = $1", [s.tenantId]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const r = await get(s, "/reports/calls?from=2026-11-10&to=2026-11-10");
    expect(r.status).toBe(200);
    expect(r.body.totals.aiBookedRevenue).toBeNull();
  });

  it("the summary sheet's values are typed: counts, amounts and rates are numbers in their own columns", async () => {
    const s = await salon();
    await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 60 });
    await addCall(s, D10, { status: "busy" });
    const x = await download(s, "/reports/calls?from=2026-11-10&to=2026-11-10&format=xlsx");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.raw as unknown as ArrayBuffer);
    const ws = wb.getWorksheet("Summary")!;
    expect(ws.getRow(1).values).toEqual([undefined, "Measure", "Count", "Amount", "Rate", "Text"]);
    const row = (label: string) => ws.getRows(2, ws.rowCount - 1)!.find((r) => r.getCell(1).value === label)!;
    expect(row("From").getCell(5).value).toBe("2026-11-10");
    expect(row("Calls").getCell(2).value).toBe(2);
    expect(row("Answer rate").getCell(4).value).toBe(0.5);
    expect(row("Answer rate").getCell(4).numFmt).toBe("0.0%");
    expect(row("AI-booked revenue (INR)").getCell(3).value).toBe(0);
    expect(row("AI-booked revenue (INR)").getCell(3).numFmt).toBe("#,##0.00");
  });
});

describe("review fixes: WhatsApp", () => {
  it("a message Meta priced twice (a resend) counts once", async () => {
    const s = await salon();
    const id = await waSent(s, D10, "delivered", "reminder_24h", { pricing: { category: "utility", billable: true } });
    await q(
      "INSERT INTO wa_message_costs (tenant_id, notification_id, provider_message_id, category, meta_category, pricing_type, billable, at) VALUES ($1, $2, $3, 'utility', 'UTILITY', 'regular', true, $4)",
      [s.tenantId, id, `wamid.resend.${++seq}`, D10],
    );
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.body.totals).toMatchObject({ messages: 1, sent: 1, delivered: 1 });
    expect(r.body.events).toEqual([{ event: "reminder_24h", sent: 1, delivered: 1, read: 0, failed: 0, notSent: 0 }]);
    expect(r.body.cost.categories.find((c: { category: string }) => c.category === "utility")).toMatchObject({ sent: 2, charged: 2 });
  });

  it("a local failure (no Meta id) is not sent; a failure Meta reported is; delivery rate is over what was sent", async () => {
    const s = await salon();
    await waSent(s, D10, "read");
    await waSent(s, D10, "delivered");
    await waSent(s, D10, "failed"); // Meta took it (it has Meta's id), then reported it failed
    await q("UPDATE notification_log SET sent_at = created_at WHERE tenant_id = $1 AND status = 'failed'", [s.tenantId]);
    await q(
      "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, created_at) VALUES ($1, 'reminder_24h', 'whatsapp', '+919800000001', 'failed', $2, $3)",
      [s.tenantId, `p15:${++seq}`, D10],
    ); // never reached Meta
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.body.totals).toMatchObject({ messages: 4, queued: 0, sent: 3, notSent: 1, delivered: 2, read: 1, failed: 1, deliveryRate: 0.6667, readRate: 0.5 });
    expect(r.body.days[0]).toMatchObject({ sent: 3, failed: 1, notSent: 1 });
  });

  it("a message delivered, then failed, is sent and failed, no longer delivered", async () => {
    const s = await salon();
    const id = await waSent(s, D10, "delivered");
    await q("UPDATE notification_log SET status = 'failed', error = 'Meta: 131026' WHERE id = $1", [id]);
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.body.totals).toMatchObject({ sent: 1, delivered: 0, failed: 1, notSent: 0, deliveryRate: 0 });
  });

  it("a message is counted on the day it went out (sent_at), the day it was made only while it hasn't", async () => {
    const s = await salon();
    const id = await waSent(s, "2026-11-10T18:00:00Z", "delivered"); // made 23:30 on the 10th
    await q("UPDATE notification_log SET sent_at = '2026-11-10T18:45:00Z' WHERE id = $1", [id]); // went out 00:15 on the 11th
    await waSent(s, "2026-11-10T18:10:00Z", "queued"); // still queued: the 10th
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-11");
    expect(r.body.days.map((d: { date: string; sent: number }) => [d.date, d.sent])).toEqual([["2026-11-10", 0], ["2026-11-11", 1]]);
    expect(r.body.totals).toMatchObject({ messages: 2, queued: 1, sent: 1 });
  });

  it("messages in a deleted conversation are not received", async () => {
    const s = await salon();
    const live = await conversation(s);
    const gone = (await q("INSERT INTO conversations (tenant_id, channel, external_id, deleted_at) VALUES ($1, 'whatsapp', '+919800000002', now()) RETURNING id", [s.tenantId]))[0].id;
    for (const c of [live, gone]) await q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, created_at) VALUES ($1, $2, 'inbound', 'Hi', 'received', $3)", [s.tenantId, c, D10]);
    expect((await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10")).body.totals.received).toBe(1);
  });

  it("bookings in three parts: by the AI, in the WhatsApp booking form, other (added by the team with source WhatsApp)", async () => {
    const s = await salon();
    const conv = await conversation(s);
    const ai = await appointment(s, "confirmed", "whatsapp", D10);
    await booked(s, { conversationId: conv }, ai.ref);
    await appointment(s, "confirmed", "whatsapp", D10); // the Flow: PublicService.bookFromWhatsApp, no member
    const team = await appointment(s, "confirmed", "whatsapp", D10);
    const user = (await q("SELECT id FROM users WHERE email = $1", [s.email]))[0].id;
    await q("UPDATE appointments SET created_by = $2 WHERE id = $1", [team.id, user]);
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.body.bookings).toMatchObject({ total: 3, byAi: 1, byFlow: 1, other: 1 });
    const csv = await download(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10&format=csv");
    expect(csv.text).toContain("Booked in the WhatsApp booking form,1,,,");
    expect(csv.text).toContain('"Other (added by the team, source WhatsApp)",1,,,');
    expect(csv.text).toContain('"Cost per charged message, approximate (Meta reports cost by UTC day)",,,,');
  });

  it("bookings revenue is null when the POS module is off", async () => {
    const s = await salon();
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'pos') WHERE id = $1", [s.tenantId]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.status).toBe(200);
    expect(r.body.bookings.revenue).toBeNull();
  });
});

describe("the reports' views under row-level security", () => {
  it("as app_user with salon A set, an unfiltered count of each view counts only A's rows", async () => {
    const a = await salon();
    const b = await salon();
    for (const s of [a, b]) {
      const c = await addCall(s, D10, { answered: true, answeredBy: "ai" });
      const v = await appointment(s, "completed", "whatsapp");
      await booked(s, { callId: c }, v.ref);
      await waSent(s, D10, "read");
    }
    const pg = (await import("pg")).default;
    const app = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
      for (const [view, key] of [["report_call_facts", "call_id"], ["report_ai_bookings", "tool_execution_id"], ["report_appointment_revenue", "appointment_id"], ["report_wa_messages", "notification_id"]]) {
        const all = (await app.query(`SELECT count(*)::int AS n FROM ${view}`)).rows[0].n;
        const mine = (await q(`SELECT count(*)::int AS n FROM ${view} WHERE tenant_id = $1`, [a.tenantId]))[0].n;
        const theirs = (await q(`SELECT count(*)::int AS n FROM ${view} WHERE tenant_id = $1`, [b.tenantId]))[0].n;
        expect([view, key, all, theirs > 0]).toEqual([view, key, mine, true]);
        expect(mine).toBeGreaterThan(0);
      }
      await app.query("COMMIT");
    } finally {
      await app.end();
    }
  });
});

// Phase 11 webhook race (Phase 15 QA, coordinator's decision): Meta's delivered / read can beat our own "sent" save.
describe("WhatsApp statuses that arrive before our sent save", () => {
  const meta = (tenantId: string, id: string, status: "sent" | "delivered" | "read" | "failed", at = new Date()) =>
    h.app.get(WaInboundService).handle([{ tenantId, item: { kind: "status", phoneNumberId: "pn-p15", id, status, at, error: null, pricing: null } }]);
  const row = async (id: string) => (await q("SELECT status, sent_at FROM notification_log WHERE id = $1", [id]))[0] as { status: string; sent_at: Date | null };

  it("read on a row with no sent_at: it becomes read, sent_at Meta's time; our later sent save moves nothing back", async () => {
    const s = await salon();
    const [n] = await q(
      "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, provider_id, created_at) VALUES ($1, 'reminder_24h', 'whatsapp', '+919800000001', 'queued', $2, $3, $4) RETURNING id",
      [s.tenantId, `p15:${++seq}`, `wamid.race.${seq}`, D10],
    );
    const readAt = new Date("2026-11-10T05:00:07Z");
    await meta(s.tenantId, `wamid.race.${seq}`, "read", readAt);
    expect(await row(n.id)).toEqual({ status: "read", sent_at: readAt });
    // Our own save comes after: the row is no longer waiting, so nothing is sent or saved again.
    expect(await h.app.get(NotifyService).attempt(s.tenantId, n.id)).toBeNull();
    // A late "sent" and "delivered" from Meta don't move it back either.
    await meta(s.tenantId, `wamid.race.${seq}`, "sent");
    await meta(s.tenantId, `wamid.race.${seq}`, "delivered");
    expect(await row(n.id)).toEqual({ status: "read", sent_at: readAt });
    const r = await get(s, "/reports/whatsapp?from=2026-11-10&to=2026-11-10");
    expect(r.body.totals).toMatchObject({ sent: 1, delivered: 1, read: 1, deliveryRate: 1 });
  });

  it("delivered keeps a sent_at already set (the earlier one)", async () => {
    const s = await salon();
    const id = await waSent(s, D10, "sent");
    await meta(s.tenantId, `wamid.${seq}`, "delivered", new Date("2026-11-10T09:00:00Z"));
    expect(await row(id)).toEqual({ status: "delivered", sent_at: new Date(D10) });
  });

  it("the Inbox's copy of a reply takes Meta's ticks the same way, forward only", async () => {
    const s = await salon();
    const conv = await conversation(s);
    const [m] = await q(
      "INSERT INTO messages (tenant_id, conversation_id, direction, body, status, provider_message_id) VALUES ($1, $2, 'outbound', 'Hi', 'queued', $3) RETURNING id",
      [s.tenantId, conv, `wamid.inbox.${++seq}`],
    );
    await meta(s.tenantId, `wamid.inbox.${seq}`, "read");
    await meta(s.tenantId, `wamid.inbox.${seq}`, "sent");
    expect((await q("SELECT status FROM messages WHERE id = $1", [m.id]))[0].status).toBe("read");
  });
});
