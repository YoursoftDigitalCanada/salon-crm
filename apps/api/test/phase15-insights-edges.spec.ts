// QA edge cases for Phase 15 (Dev B): GET /reports/dashboard, GET /reports/calls, GET /reports/whatsapp.
// Each test makes its own salons, so it runs alongside the other suites. Numbers are checked on hand-made rows against
// the definitions in Dev B's decisions (answer rate, AI-booked revenue, WhatsApp rates, goals…). Where the decisions
// leave behaviour open the test name says "probe" and the comment says what the API does today.
import { ALL_MODULES, effectivePermissions, type PermissionOverrides, type Role } from "@salon/shared";
import ExcelJS from "exceljs";
import type { TenantAuth } from "../src/common/auth-context";
import { DashboardService, type DashboardView } from "../src/modules/insights/dashboard.service";
import { WaInboundService } from "../src/modules/whatsapp/wa-inbound.service";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
let dash: DashboardService;
let inbound: WaInboundService;
beforeAll(async () => {
  h = await openHarness();
  dash = h.app.get(DashboardService);
  inbound = h.app.get(WaInboundService);
});
afterAll(async () => {
  await h.close();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw rows from the owner connection
const q = async (sql: string, params: unknown[] = []): Promise<any[]> => (await h.owner.query(sql, params)).rows;
let seq = 0;
const uid = () => `${process.pid}-${Date.now().toString(36)}-${++seq}`;

async function salon(timezone = "Asia/Kolkata") {
  const o = await register(h, { timezone });
  if (o.status !== 201 && o.status !== 200) throw new Error(`register: ${o.status} ${JSON.stringify(o.body)}`);
  const [m] = await q("SELECT m.tenant_id, m.id, m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  const tenantId = m.tenant_id as string;
  const branchId = (await q("SELECT id FROM branches WHERE tenant_id = $1 LIMIT 1", [tenantId]))[0].id as string;
  const serviceId = (await q("INSERT INTO services (tenant_id, name, duration_min) VALUES ($1, 'Cut', 30) RETURNING id", [tenantId]))[0].id as string;
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId]))[0].id as string;
  return { token: o.token, email: o.email, tenantId, branchId, serviceId, agentId, userId: m.user_id as string, membershipId: m.id as string };
}
type Salon = Awaited<ReturnType<typeof salon>>;

async function clearCache(s: Salon) {
  for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
}
async function modules(s: Salon, off: string[]) {
  await q("UPDATE tenants SET enabled_modules = $2 WHERE id = $1", [s.tenantId, ALL_MODULES.filter((m) => !off.includes(m))]);
  await clearCache(s);
}
/** What the guard hands the services for a member of this role (with overrides), all the salon's modules on. */
async function auth(s: Salon, role: Role = "owner", staffId: string | null = null, overrides: PermissionOverrides | null = null): Promise<TenantAuth> {
  const [t] = await q("SELECT enabled_modules FROM tenants WHERE id = $1", [s.tenantId]);
  return { userId: s.userId, sessionId: "x", tenantId: s.tenantId, membershipId: s.membershipId, role, perms: effectivePermissions(role, overrides), staffId, modules: t.enabled_modules, ip: "127.0.0.1" };
}
const view = async (s: Salon, now: string, week = 0): Promise<DashboardView> => dash.view(await auth(s), { week }, Date.parse(now));

const get = (s: { token: string }, path: string) => call(h, "GET", path, { token: s.token });
async function download(s: { token: string }, path: string) {
  const r = await h.app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${s.token}`, origin: "http://localhost:5173" } });
  return { status: r.statusCode, headers: r.headers, text: r.body, raw: r.rawPayload };
}
async function sheetNames(s: { token: string }, path: string) {
  const x = await download(s, path);
  expect(x.status).toBe(200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(x.raw as never);
  return wb.worksheets.map((w) => w.name);
}

/* ---------------- rows ---------------- */

const stylist = async (s: Salon, name: string, target: string | null = null) =>
  (await q("INSERT INTO staff (tenant_id, name, monthly_target) VALUES ($1, $2, $3) RETURNING id", [s.tenantId, name, target]))[0].id as string;

async function appt(s: Salon, at: string, o: { status?: string; staffId?: string; clientId?: string; ref?: string; source?: string; createdAt?: string; deleted?: boolean } = {}) {
  const ends = new Date(Date.parse(at) + 30 * 60_000).toISOString();
  const ref = o.ref ?? `Q15${String(++seq).padStart(5, "0")}${process.pid % 100}`;
  const [a] = await q(
    `INSERT INTO appointments (tenant_id, branch_id, ref_code, status, source, starts_at, ends_at, client_id, created_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()), $10) RETURNING id`,
    [s.tenantId, s.branchId, ref, o.status ?? "confirmed", o.source ?? "staff", at, ends, o.clientId ?? null, o.createdAt ?? null, o.deleted ? at : null],
  );
  if (o.staffId)
    await q("INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min) VALUES ($1, $2, $3, $4, $5, $6, 30)", [
      s.tenantId,
      a.id,
      s.serviceId,
      o.staffId,
      at,
      ends,
    ]);
  return { id: a.id as string, ref };
}

/** A sale closed at `at` (total tax included). Optional service line by a stylist, refund, and the appointment it pays. */
async function sale(
  s: Salon,
  at: string,
  total: string,
  o: {
    tax?: string;
    staffId?: string;
    refund?: string;
    refundAt?: string;
    /** More refunds on the same payment (a deleted one was undone). */
    refunds?: Array<{ amount: string; deleted?: boolean }>;
    appointmentId?: string;
    status?: string;
    closed?: boolean;
    deleted?: boolean;
    refundDeleted?: boolean;
  } = {},
) {
  const closed = o.closed ?? true;
  const [x] = await q(
    `INSERT INTO sales (tenant_id, branch_id, appointment_id, status, subtotal, total, paid_total, closed_at, created_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9) RETURNING id`,
    [s.tenantId, s.branchId, o.appointmentId ?? null, o.status ?? "paid", total, closed ? total : "0", closed ? at : null, at, o.deleted ? at : null],
  );
  // One service line for the whole sale (by the stylist when given); refunds are taken off that line.
  const [line] = await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax, staff_id) VALUES ($1, $2, 'service', 'Cut', $3, $3, $4, $5) RETURNING id", [
    s.tenantId,
    x.id,
    total,
    o.tax ?? "0",
    o.staffId ?? null,
  ]);
  const [p] = await q("INSERT INTO payments (tenant_id, sale_id, method, amount, created_at) VALUES ($1, $2, 'cash', $3, $4) RETURNING id", [s.tenantId, x.id, total, at]);
  const refund = (amount: string, deleted?: boolean) =>
    q("INSERT INTO refunds (tenant_id, payment_id, sale_item_id, amount, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6)", [s.tenantId, p.id, line.id, amount, o.refundAt ?? at, deleted ? at : null]);
  if (o.refund) await refund(o.refund, o.refundDeleted);
  for (const r of o.refunds ?? []) await refund(r.amount, r.deleted);
  return { id: x.id as string, paymentId: p.id as string };
}

async function addCall(
  s: Salon,
  at: string,
  o: { direction?: string; status?: string; answeredBy?: string | null; answered?: boolean; durationS?: number | null; provider?: string; deleted?: boolean } = {},
) {
  const [row] = await q(
    `INSERT INTO calls (tenant_id, agent_id, direction, from_e164, to_e164, provider, provider_call_sid, status, answered_by, answered_at, created_at, started_at, duration_s, deleted_at)
     VALUES ($1, $2, $3, '+919800000001', '+14165550100', $4, $5, $6, $7, $8, $9, $9, $10, $11) RETURNING id`,
    [
      s.tenantId,
      s.agentId,
      o.direction ?? "inbound",
      o.provider ?? "twilio",
      `CA-q15-${uid()}`,
      o.status ?? "completed",
      o.answeredBy ?? null,
      o.answered ? at : null,
      at,
      o.durationS ?? null,
      o.deleted ? at : null,
    ],
  );
  return row.id as string;
}
const summary = (tenantId: string, callId: string, sentiment: string | null, outcome: string | null, deleted = false) =>
  q("INSERT INTO call_summaries (tenant_id, call_id, summary, sentiment, outcome, deleted_at) VALUES ($1, $2, 'A call.', $3, $4, $5)", [tenantId, callId, sentiment, outcome, deleted ? new Date() : null]);

/** A book_appointment tool run (on a call or a conversation) naming `ref`, at `at`. */
const booked = (tenantId: string, at: string, where: { callId?: string; conversationId?: string }, ref: string, ok = true, status = "completed") =>
  q("INSERT INTO tool_executions (tenant_id, call_id, conversation_id, tool, input, output, status, created_at) VALUES ($1, $2, $3, 'book_appointment', '{}', $4, $5, $6)", [
    tenantId,
    where.callId ?? null,
    where.conversationId ?? null,
    JSON.stringify({ success: ok, message: ok ? `Booked ${ref}` : "Taken", data: ok ? { ref } : null }),
    status,
    at,
  ]);

async function waSent(tenantId: string, at: string, status: string, event = "reminder_24h", o: { providerId?: string; dedupeKey?: string } = {}) {
  const [n] = await q(
    "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, dedupe_key, provider_id, created_at, sent_at) VALUES ($1, $2, 'whatsapp', '+919800000001', $3, $4, $5, $6, $7) RETURNING id",
    [tenantId, event, status, o.dedupeKey ?? `q15:${uid()}`, o.providerId ?? `wamid.q15.${uid()}`, at, status === "queued" ? null : at],
  );
  return n.id as string;
}
const conversation = async (tenantId: string) =>
  (await q("INSERT INTO conversations (tenant_id, channel, external_id) VALUES ($1, 'whatsapp', $2) RETURNING id", [tenantId, `+9198${String(++seq).padStart(8, "0")}`]))[0].id as string;
/** Meta's status webhook for a message, as WhatsAppService hands it on after routing it to the salon. */
const status = (tenantId: string, id: string, st: "sent" | "delivered" | "read" | "failed", pricing: { category: string; type: string } | null = null) =>
  inbound.handle([{ tenantId, item: { kind: "status", phoneNumberId: "pn-q15", id, status: st, at: new Date(), error: st === "failed" ? { code: 131026, title: "Undeliverable" } : null, pricing: pricing ? { ...pricing, model: null } : null } }]);

const client = async (s: Salon, at: string, first = "Riya") => (await q("INSERT INTO clients (tenant_id, first_name, created_at) VALUES ($1, $2, $3) RETURNING id", [s.tenantId, first, at]))[0].id as string;
const lead = (tenantId: string, at: string, source: string | null) => q("INSERT INTO leads (tenant_id, name, source, created_at) VALUES ($1, 'Lead', $2, $3)", [tenantId, source, at]);
const review = (tenantId: string, at: string, rating: number) => q("INSERT INTO reviews (tenant_id, rating, created_at) VALUES ($1, $2, $3)", [tenantId, rating, at]);

// Kolkata is UTC+5:30: NOW is noon on Tuesday 2026-11-10 (the day runs 2026-11-09T18:30Z → 2026-11-10T18:30Z).
const NOW = "2026-11-10T06:30:00Z";
const ist = (local: string) => new Date(Date.parse(`${local}+05:30`)).toISOString();
const D10 = ist("2026-11-10T10:00");
const D11 = ist("2026-11-11T10:00");
const RANGE = "from=2026-11-10&to=2026-11-11";

const addDays = (date: string, n: number) => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const salonToday = (tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
/** Every money field of a JSON answer is a decimal string with exactly two places. */
function moneyStrings(x: unknown, keys = ["today", "sameDayLastWeek", "amount", "target", "sales", "aiBookedRevenue", "revenue"]): string[] {
  const bad: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((e, i) => walk(e, `${path}[${i}]`));
    else if (v && typeof v === "object")
      for (const [k, e] of Object.entries(v)) {
        if (keys.includes(k) && typeof e !== "object" && !(typeof e === "string" && /^-?\d+\.\d{2}$/.test(e))) bad.push(`${path}.${k}=${JSON.stringify(e)}`);
        walk(e, `${path}.${k}`);
      }
  };
  walk(x, "$");
  return bad;
}

/* =========================================================================================================== */

describe("isolation: another salon's rows, even ones pointing at this salon's, never move its numbers", () => {
  it("calls, tool runs, summaries, WhatsApp log rows, costs, sales, refunds, colliding refs: salon A's three reports stay put", async () => {
    const a = await salon();
    const asha = await stylist(a, "Asha", "5000.00");
    const riya = await client(a, ist("2026-11-09T10:00"));
    // A: calls, a booking by the AI on a call, summaries, a quiet answered call (no summary).
    const aCall = await addCall(a, D10, { answered: true, answeredBy: "ai", durationS: 120 });
    await summary(a.tenantId, aCall, "positive", "booked");
    const aQuiet = await addCall(a, D10, { answered: true, answeredBy: "ai", durationS: 30 });
    await addCall(a, D11, { status: "no_answer" });
    const aBooked = await appt(a, ist("2026-11-10T09:00"), { status: "completed", staffId: asha, clientId: riya, source: "voice", createdAt: D10 });
    await sale(a, ist("2026-11-10T09:40"), "236.00", { tax: "36.00", staffId: asha, appointmentId: aBooked.id, refund: "10.00", refundAt: ist("2026-11-10T11:00") });
    await booked(a.tenantId, D10, { callId: aCall }, aBooked.ref);
    // A: WhatsApp.
    const aConv = await conversation(a.tenantId);
    const [aBot] = await q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, bot, created_at) VALUES ($1, $2, 'outbound', 'Hi', 'read', true, $3) RETURNING id", [a.tenantId, aConv, D10]);
    await waSent(a.tenantId, D10, "read", "inbox_reply", { dedupeKey: `inbox:${aBot.id}` });
    const aWamid = `wamid.q15.A.${uid()}`;
    const aNote = await waSent(a.tenantId, D10, "delivered", "reminder_24h", { providerId: aWamid });
    await waSent(a.tenantId, D11, "sent", "booking_confirmed");
    await q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, created_at) VALUES ($1, $2, 'inbound', 'Hello', 'received', $3)", [a.tenantId, aConv, D10]);
    const aWaAppt = await appt(a, ist("2026-11-12T10:00"), { status: "confirmed", source: "whatsapp", createdAt: D10 });
    await booked(a.tenantId, D10, { conversationId: aConv }, aWaAppt.ref);
    await q("INSERT INTO wa_cost_days (tenant_id, day, category, pricing_type, volume, cost, currency) VALUES ($1, '2026-11-10', 'UTILITY', 'regular', 1, 0.1000, 'INR')", [a.tenantId]);
    // A: dashboard rows.
    await appt(a, ist("2026-11-10T15:00"), { status: "no_show", staffId: asha });
    await lead(a.tenantId, ist("2026-11-03T10:00"), "instagram");
    await review(a.tenantId, ist("2026-11-08T10:00"), 4);

    const snapshot = async () => ({
      calls: (await get(a, `/reports/calls?${RANGE}`)).body,
      wa: (await get(a, `/reports/whatsapp?${RANGE}`)).body,
      dash: await view(a, NOW),
      csv: (await download(a, `/reports/calls?${RANGE}&format=csv`)).text,
    });
    const before = await snapshot();
    // The seed means something: A's own numbers are not all zero.
    expect(before.calls.totals).toMatchObject({ calls: 3, aiBookings: 1, aiBookingsCompleted: 1, aiBookedRevenue: "191.53" }); // 200.00 before tax − 8.47 (10.00 refund's pre-tax share)
    expect(before.wa.totals).toMatchObject({ sent: 3, delivered: 2, read: 1, botReplies: 1, received: 1 });
    expect(before.wa.bookings).toMatchObject({ total: 1, byAi: 1 });
    expect(before.dash.revenue!.today).toBe("226.00");
    expect(before.dash.goals).toMatchObject({ sales: "191.53", target: "5000.00" });

    // B: a busy salon on the same days, with rows that collide with or point at A's.
    const b = await salon();
    const bStaff = await stylist(b, "Bea", "100.00");
    const bCall = await addCall(b, D10, { answered: true, answeredBy: "ai", durationS: 999 });
    await addCall(b, D10, { status: "busy" });
    await addCall(b, D11, { direction: "outbound", status: "voicemail", answered: true, answeredBy: "machine", durationS: 5 });
    // Same reference code as A's AI booking (refs are unique per salon only), completed and paid in B.
    const bSame = await appt(b, ist("2026-11-10T09:00"), { status: "completed", ref: aBooked.ref, source: "voice", staffId: bStaff, createdAt: D10 });
    await sale(b, ist("2026-11-10T09:30"), "9999.00", { appointmentId: bSame.id, staffId: bStaff, refund: "1.00" });
    await booked(b.tenantId, D10, { callId: bCall }, aBooked.ref);
    // Rows of B that point at A's ids (a bug or a bad import could write them): the database's tenant keys should refuse
    // them; whichever get through must still not count for A. Recorded, checked after the numbers.
    const stored: string[] = [];
    const attempt = async (what: string, f: () => Promise<unknown>) => {
      try {
        await f();
        stored.push(what);
      } catch (e) {
        if (!/foreign key|violates/i.test(String(e))) throw e;
      }
    };
    await attempt("B tool run on A's call", () => booked(b.tenantId, D10, { callId: aCall }, bSame.ref));
    await attempt("B summary on A's call", () => summary(b.tenantId, aQuiet, "negative", "cancelled"));
    await attempt("B sale on A's appointment", () => sale(b, ist("2026-11-10T09:45"), "777.00", { appointmentId: aBooked.id, refund: "77.00" }));
    await attempt("B sale line by A's stylist", () => sale(b, ist("2026-11-10T09:46"), "333.00", { staffId: asha }));
    // B's WhatsApp: same provider id as A's message, an inbox_reply whose key names A's bot message, a cost row on A's
    // log row, an inbound message on A's conversation, a booking on WhatsApp with A's WhatsApp ref.
    await waSent(b.tenantId, D10, "read", "reminder_24h", { providerId: aWamid });
    await waSent(b.tenantId, D10, "read", "inbox_reply", { dedupeKey: `inbox:${aBot.id}` });
    await waSent(b.tenantId, D10, "failed", "campaign");
    await attempt("B cost row on A's log row", () =>
      q(
        "INSERT INTO wa_message_costs (tenant_id, notification_id, provider_message_id, category, meta_category, pricing_type, billable, at) VALUES ($1, $2, $3, 'utility', 'UTILITY', 'regular', true, $4)",
        [b.tenantId, aNote, `wamid.q15.B.${uid()}`, D10],
      ),
    );
    await attempt("B message on A's conversation", () =>
      q("INSERT INTO messages (tenant_id, conversation_id, direction, body, status, created_at) VALUES ($1, $2, 'inbound', 'Hi from B', 'received', $3)", [b.tenantId, aConv, D10]),
    );
    const bConv = await conversation(b.tenantId);
    const bWa = await appt(b, ist("2026-11-12T10:00"), { status: "completed", source: "whatsapp", ref: aWaAppt.ref, createdAt: D10 });
    await sale(b, ist("2026-11-10T12:00"), "500.00", { appointmentId: bWa.id });
    await booked(b.tenantId, D10, { conversationId: bConv }, aWaAppt.ref);
    await q("INSERT INTO wa_cost_days (tenant_id, day, category, pricing_type, volume, cost, currency) VALUES ($1, '2026-11-10', 'MARKETING', 'regular', 9, 9.0000, 'USD')", [b.tenantId]);
    await q("INSERT INTO wa_accounts (tenant_id, waba_id, phone_number_id, display_number, status) VALUES ($1, 'waba-q15', $2, '+91 98000 00002', 'connected')", [b.tenantId, `pn-q15-${uid()}`]);
    // Meta's status for A's message id, routed to salon B (B has a message with the same id): A's row doesn't move.
    await status(b.tenantId, aWamid, "failed", { category: "marketing", type: "regular" });
    // B's dashboard rows on A's day.
    await appt(b, ist("2026-11-10T11:00"), { status: "confirmed", staffId: bStaff });
    await appt(b, ist("2026-11-10T12:00"), { status: "no_show", staffId: bStaff });
    await client(b, ist("2026-11-10T10:00"));
    await lead(b.tenantId, ist("2026-11-05T10:00"), "facebook");
    await review(b.tenantId, ist("2026-11-10T10:00"), 1);
    // A phone number B owns (A's setup counts its own only).
    await q("INSERT INTO phone_numbers (tenant_id, e164, provider, status) VALUES ($1, $2, 'twilio', 'active')", [b.tenantId, `+1416555${String(Date.now() % 10000).padStart(4, "0")}`]).catch(() => undefined);

    const after = await snapshot();
    expect(after.calls).toEqual(before.calls);
    expect(after.wa).toEqual(before.wa);
    expect(after.dash).toEqual(before.dash);
    expect(after.csv).toEqual(before.csv);
    // A's log row kept its status (the webhook was routed to B).
    expect((await q("SELECT status FROM notification_log WHERE id = $1", [aNote]))[0].status).toBe("delivered");
    // The database refused every row of B pointing at A's ids.
    expect(stored).toEqual([]);

    // And B's numbers have nothing of A's either: B's AI booking on its own call is its own appointment (same ref).
    const bc = await get(b, `/reports/calls?${RANGE}`);
    expect(bc.body.totals).toMatchObject({ calls: 3, aiBookings: 1, aiBookedRevenue: "9998.00" });
    const bw = await get(b, `/reports/whatsapp?${RANGE}`);
    expect(bw.body.totals).toMatchObject({ messages: 3, botReplies: 0, received: 0 });
    expect(bw.body.bookings).toMatchObject({ total: 1, byAi: 1, revenue: "500.00" });
  });
});

/* =========================================================================================================== */

describe("permissions: roles and overrides, JSON and exports alike", () => {
  async function team() {
    const s = await salon();
    const manager = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");
    const mine = await joinAs(h, s.token, "staff");
    const unlinked = await joinAs(h, s.token, "staff");
    const asha = await stylist(s, "Asha", "1000.00");
    const ben = await stylist(s, "Ben");
    await q("UPDATE memberships SET staff_id = $2 WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $3)", [s.tenantId, asha, mine.email]);
    await clearCache(s);
    const now = new Date().toISOString();
    await appt(s, now, { staffId: asha, status: "confirmed" });
    await appt(s, now, { staffId: ben, status: "confirmed" });
    await sale(s, now, "4321.98", { staffId: asha });
    await client(s, now);
    await lead(s.tenantId, now, "instagram");
    await review(s.tenantId, now, 5);
    return { s, manager, desk, mine, unlinked };
  }
  const memberId = async (s: Salon, email: string) => (await q("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND u.email = $2", [s.tenantId, email]))[0].id as string;
  const override = async (s: Salon, email: string, permissions: PermissionOverrides) => {
    const r = await call(h, "PATCH", `/members/${await memberId(s, email)}`, { token: s.token, body: { permissions: { grant: [], revoke: [], ...permissions } } });
    expect(r.status).toBe(200);
  };

  it("each role: the dashboard's parts, calls/WhatsApp status, and the CSV/XLSX hide exactly what the JSON hides", async () => {
    const { s, manager, desk, mine, unlinked } = await team();
    const cases: Array<[string, { token: string }, Partial<Record<keyof DashboardView["can"], unknown>>, number, string[]]> = [
      ["owner", s, { money: true, appointments: "all", clients: true, leads: true, reviews: true, noShows: true, goals: true }, 200, ["Today", "Today's appointments", "Revenue by day", "Week", "Goals", "Lead sources"]],
      ["manager", manager, { money: true, appointments: "all", goals: true }, 200, ["Today", "Today's appointments", "Revenue by day", "Week", "Goals", "Lead sources"]],
      ["receptionist", desk, { money: false, appointments: "all", clients: true, leads: true, reviews: true, noShows: false, goals: false }, 403, ["Today", "Today's appointments", "Week", "Lead sources"]],
      ["staff", mine, { money: false, appointments: "own", clients: false, leads: false, reviews: false, noShows: false, goals: false }, 403, ["Today", "Today's appointments", "Week"]],
      ["unlinked staff", unlinked, { money: false, appointments: "own", clients: false, leads: false, goals: false }, 403, ["Today", "Today's appointments", "Week"]],
    ];
    for (const [who, m, can, reportStatus, sheets] of cases) {
      const d = await get(m, "/reports/dashboard");
      expect([who, d.status]).toEqual([who, 200]);
      expect([who, d.body.can]).toEqual([who, expect.objectContaining(can)]);
      // A part is null exactly when it isn't allowed.
      const parts: Array<[keyof DashboardView, boolean]> = [
        ["revenue", d.body.can.money],
        ["goals", d.body.can.goals],
        ["noShowRate", d.body.can.noShows],
        ["newClients", d.body.can.clients],
        ["leadSources", d.body.can.leads],
        ["reviews", d.body.can.reviews],
        ["appointments", d.body.can.appointments !== null],
        ["week", d.body.can.appointments !== null],
      ];
      for (const [k, allowed] of parts) expect([who, k, d.body[k] === null]).toEqual([who, k, !allowed]);
      if (!d.body.can.money) expect([who, JSON.stringify(d.body).includes("4321.98")]).toEqual([who, false]);

      const csv = await download(m, "/reports/dashboard?format=csv");
      expect([who, csv.status]).toEqual([who, 200]);
      if (!d.body.can.money) {
        expect([who, csv.text]).not.toEqual([who, expect.stringContaining("Revenue")]);
        expect([who, csv.text.includes("4321.98"), csv.text.includes("4,321.98")]).toEqual([who, false, false]);
        expect([who, csv.text.includes("Goals") || csv.text.includes("Target for")]).toEqual([who, false]);
      }
      if (!d.body.can.noShows) expect([who, csv.text.includes("No-show rate")]).toEqual([who, false]);
      if (!d.body.can.clients) expect([who, csv.text.includes("New clients")]).toEqual([who, false]);
      if (!d.body.can.reviews) expect([who, csv.text.includes("Average rating")]).toEqual([who, false]);
      if (d.body.can.appointments === "own") expect([who, csv.text.includes("My appointments today")]).toEqual([who, true]);
      expect([who, await sheetNames(m, "/reports/dashboard?format=xlsx")]).toEqual([who, sheets]);

      for (const path of ["/reports/calls", "/reports/whatsapp", "/reports/calls?format=csv", "/reports/whatsapp?format=xlsx"]) {
        const r = await download(m, path);
        expect([who, path, r.status]).toEqual([who, path, reportStatus]);
      }
    }
    // The linked stylist sees Asha's booking only; the unlinked login none, though the salon has two today.
    expect((await get(mine, "/reports/dashboard")).body.appointments.booked).toBe(1);
    const none = (await get(unlinked, "/reports/dashboard")).body;
    expect(none.appointments).toMatchObject({ booked: 0, items: [] });
    expect(none.week.days.reduce((n: number, x: { count: number }) => n + x.count, 0)).toBe(0);
  });

  it("overrides: reports.all granted to the front desk or a stylist shows money; revoked from a manager hides it (JSON and files)", async () => {
    const { s, manager, desk, mine } = await team();
    await override(s, desk.email, { grant: ["reports.all"] });
    await override(s, mine.email, { grant: ["reports.all"] });
    await override(s, manager.email, { revoke: ["reports.all"] });

    const d = await get(desk, "/reports/dashboard");
    expect(d.body.can).toMatchObject({ money: true, goals: true, noShows: true, appointments: "all" });
    expect(d.body.revenue.today).toBe("4321.98");
    expect((await get(desk, "/reports/calls")).status).toBe(200);
    expect((await get(desk, "/reports/whatsapp")).status).toBe(200);
    expect((await download(desk, "/reports/dashboard?format=csv")).text).toContain("4321.98");

    // A stylist with reports.all sees the salon's money but still only their own diary.
    const st = await get(mine, "/reports/dashboard");
    expect(st.body.can).toMatchObject({ money: true, appointments: "own" });
    expect(st.body.revenue.today).toBe("4321.98");
    expect(st.body.appointments.booked).toBe(1);
    expect((await get(mine, "/reports/calls")).status).toBe(200);

    const m = await get(manager, "/reports/dashboard");
    expect(m.body.can).toMatchObject({ money: false, goals: false, noShows: false, appointments: "all" });
    expect(m.body).toMatchObject({ revenue: null, goals: null, noShowRate: null });
    expect(JSON.stringify(m.body)).not.toContain("4321.98");
    const csv = await download(manager, "/reports/dashboard?format=csv");
    expect(csv.text).not.toContain("Revenue");
    expect(csv.text).not.toContain("4321.98");
    expect(await sheetNames(manager, "/reports/dashboard?format=xlsx")).not.toContain("Revenue by day");
    expect((await get(manager, "/reports/calls")).status).toBe(403);
    expect((await get(manager, "/reports/whatsapp")).status).toBe(403);
    expect((await download(manager, "/reports/calls?format=csv")).status).toBe(403);
  });

  it("overrides: clients.view revoked from the front desk hides new clients and reviews but keeps lead sources (clients.edit)", async () => {
    const { s, desk } = await team();
    await override(s, desk.email, { revoke: ["clients.view"] });
    const d = await get(desk, "/reports/dashboard");
    expect(d.body.can).toMatchObject({ clients: false, reviews: false, leads: true });
    expect(d.body).toMatchObject({ newClients: null, reviews: null });
    expect(d.body.leadSources.sources).toEqual([{ source: "instagram", count: 1 }]);
    const csv = (await download(desk, "/reports/dashboard?format=csv")).text;
    expect(csv).not.toContain("New clients");
    expect(csv).not.toContain("Average rating");
    // Both clients.view and clients.edit gone: no lead sources either.
    await override(s, desk.email, { revoke: ["clients.view", "clients.edit"] });
    expect((await get(desk, "/reports/dashboard")).body.leadSources).toBeNull();
  });

  it("probe: a manager with appointments.all revoked falls back to appointments.own and, with no stylist linked, sees no appointments", async () => {
    const { s, manager } = await team();
    await override(s, manager.email, { revoke: ["appointments.all"] });
    const d = await get(manager, "/reports/dashboard");
    expect(d.status).toBe(200);
    expect(d.body.can.appointments).toBe("own");
    expect(d.body.appointments.booked).toBe(0);
    await override(s, manager.email, { revoke: ["appointments.all", "appointments.own"] });
    const n = await get(manager, "/reports/dashboard");
    expect(n.body).toMatchObject({ appointments: null, week: null });
    expect(n.body.can.appointments).toBeNull();
  });

  it("the owner can't be locked out: revoking reports.all from an owner changes nothing", async () => {
    const s = await salon();
    const a = await auth(s, "owner", null, { revoke: ["reports.all"] });
    expect(a.perms).toContain("reports.all");
    expect((await dash.view(a, { week: 0 })).can.money).toBe(true);
  });
});

/* =========================================================================================================== */

describe("modules off", () => {
  it("POS off: no money on the dashboard or in its files; calls (no module) still answer", async () => {
    const s = await salon();
    await stylist(s, "Asha", "100.00");
    await sale(s, new Date().toISOString(), "55.55");
    await modules(s, ["pos"]);
    const d = await get(s, "/reports/dashboard");
    expect(d.body).toMatchObject({ revenue: null, goals: null });
    expect(d.body.noShowRate).not.toBeNull();
    expect(JSON.stringify(d.body)).not.toContain("55.55");
    const csv = (await download(s, "/reports/dashboard?format=csv")).text;
    expect(csv).not.toContain("Revenue");
    expect(csv).not.toContain("55.55");
    expect(await sheetNames(s, "/reports/dashboard?format=xlsx")).toEqual(["Today", "Today's appointments", "Week", "Lead sources"]);
    const c = await get(s, "/reports/calls");
    expect(c.status).toBe(200);
    expect(c.body.totals.aiBookedRevenue).toBeNull();
    const w = await get(s, "/reports/whatsapp");
    expect(w.status).toBe(200);
    expect(w.body.bookings.revenue).toBeNull();
  });

  it("bookings off: no appointments, week, no-show rate, reviews or goals; files without those sheets", async () => {
    const s = await salon();
    await stylist(s, "Asha", "100.00");
    await appt(s, new Date().toISOString());
    await modules(s, ["bookings"]);
    const d = await get(s, "/reports/dashboard");
    expect(d.body).toMatchObject({ appointments: null, week: null, noShowRate: null, reviews: null, goals: null });
    expect(d.body.revenue).not.toBeNull();
    expect(await sheetNames(s, "/reports/dashboard?format=xlsx")).toEqual(["Today", "Revenue by day", "Lead sources"]);
    const csv = (await download(s, "/reports/dashboard?format=csv")).text;
    expect(csv).not.toContain("Appointments today");
    expect(csv).not.toContain("No-show rate");
  });

  it("CRM off: no new clients or lead sources", async () => {
    const s = await salon();
    await modules(s, ["crm"]);
    const d = await get(s, "/reports/dashboard");
    expect(d.body).toMatchObject({ newClients: null, leadSources: null });
    expect(await sheetNames(s, "/reports/dashboard?format=xlsx")).toEqual(["Today", "Today's appointments", "Revenue by day", "Week"]);
  });

  it("notifications off: WhatsApp report and its files 403 MODULE_DISABLED (even for the owner); dashboard and calls unaffected", async () => {
    const s = await salon();
    await modules(s, ["notifications"]);
    for (const p of ["/reports/whatsapp", "/reports/whatsapp?format=csv", "/reports/whatsapp?format=xlsx"]) {
      const r = await get(s, p);
      expect([p, r.status, r.body?.error?.code]).toEqual([p, 403, "MODULE_DISABLED"]);
    }
    expect((await get(s, "/reports/dashboard")).status).toBe(200);
    expect((await get(s, "/reports/calls")).status).toBe(200);
  });
});

/* =========================================================================================================== */

describe("exact numbers: calls", () => {
  it("answer rate with ringing, queued, in-progress, every missed kind, machine-answered, test and deleted calls", async () => {
    const s = await salon();
    // Inbound.
    await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 100 });
    await addCall(s, D10, { answered: true, answeredBy: "salon", durationS: 50 });
    await addCall(s, D10, { status: "in_progress", answered: true, answeredBy: "ai", durationS: null }); // answered, no duration yet
    await addCall(s, D10, { status: "ringing" });
    await addCall(s, D10, { status: "queued" });
    for (const st of ["no_answer", "busy", "failed", "cancelled"]) await addCall(s, D10, { status: st });
    await addCall(s, D10, { status: "completed" }); // ended without anyone answering: missed
    await addCall(s, D10, { provider: "browser", answered: true, answeredBy: "ai", durationS: 500 }); // test call
    await addCall(s, D10, { provider: "browser", status: "no_answer" }); // test call
    await addCall(s, D10, { deleted: true, answered: true, answeredBy: "ai", durationS: 700 });
    await addCall(s, D10, { deleted: true, status: "busy" });
    // Outbound.
    await addCall(s, D11, { direction: "outbound", answered: true, answeredBy: "ai", durationS: 200 });
    await addCall(s, D11, { direction: "outbound", status: "voicemail", answered: true, answeredBy: "machine", durationS: 9 });
    await addCall(s, D11, { direction: "outbound", status: "completed", answered: true, answeredBy: "machine", durationS: 8 }); // machine, status completed
    await addCall(s, D11, { direction: "outbound", status: "no_answer" });
    await addCall(s, D11, { direction: "outbound", status: "busy" });
    await addCall(s, D11, { direction: "outbound", status: "ringing" });
    await addCall(s, D11, { direction: "outbound", status: "queued" });
    await addCall(s, D11, { direction: "outbound", provider: "browser", answered: true, answeredBy: "ai", durationS: 60 });

    const r = await get(s, `/reports/calls?${RANGE}`);
    expect(r.status).toBe(200);
    expect(r.body.totals).toEqual({
      calls: 17,
      inbound: 10,
      outbound: 7,
      inboundAnswered: 3,
      inboundAnsweredByAi: 2,
      inboundAnsweredBySalon: 1,
      inboundMissed: 5,
      inboundRinging: 2,
      answerRate: 0.375, // 3 ÷ 8 settled
      outboundReached: 1,
      outboundVoicemail: 2,
      outboundNotReached: 2,
      outboundRinging: 2,
      reachRate: 0.2, // 1 ÷ 5 settled
      talkSeconds: 350, // 100 + 50 + 200 (voicemail, machine and test calls left out)
      avgDurationS: 117, // 350 ÷ 3 timed
      aiBookings: 0,
      aiBookingsCompleted: 0,
      aiBookedRevenue: "0.00",
    });
    expect(r.body.days).toEqual([
      { date: "2026-11-10", inbound: 10, outbound: 0, answered: 3, reached: 0, missed: 5, aiBookings: 0 },
      { date: "2026-11-11", inbound: 0, outbound: 7, answered: 0, reached: 1, missed: 0, aiBookings: 0 },
    ]);
    // Inbound: every call is answered, missed or still ringing; outbound: reached, voicemail, not reached or ringing.
    const t = r.body.totals;
    expect(t.inboundAnswered + t.inboundMissed + t.inboundRinging).toBe(t.inbound);
    expect(t.outboundReached + t.outboundVoicemail + t.outboundNotReached + t.outboundRinging).toBe(t.outbound);
    const csv = (await download(s, `/reports/calls?${RANGE}&format=csv`)).text;
    expect(csv).toContain("Answer rate,,,37.5%,");
    expect(csv).toContain("Reach rate,,,20.0%,");
  });

  it("an inbound call a machine took is missed: answered + missed + ringing = inbound, rate 1 ÷ 2", async () => {
    const s = await salon();
    await addCall(s, D10, { answered: true, answeredBy: "ai" });
    await addCall(s, D10, { status: "completed", answered: true, answeredBy: "machine" });
    const t = (await get(s, `/reports/calls?${RANGE}`)).body.totals;
    // missed = "inbound settled and never answered" and answered excludes a machine (failed before Dev B's view fix).
    expect(t.inboundAnswered + t.inboundMissed + t.inboundRinging).toBe(t.inbound);
    expect(t.answerRate).toBe(0.5);
  });

  it("outcomes and sentiment: deleted summary → none; an unanswered call with an outcome counts; test/deleted calls' summaries don't", async () => {
    const s = await salon();
    const a1 = await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 10 });
    await summary(s.tenantId, a1, "neutral", "info", true); // deleted summary: the call has none
    const a2 = await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 10 });
    await summary(s.tenantId, a2, null, "booked"); // no sentiment stored
    const miss = await addCall(s, D10, { status: "no_answer" });
    await summary(s.tenantId, miss, "negative", "voicemail");
    await addCall(s, D10, { status: "busy" }); // unanswered, no summary: not in the outcomes
    const t = await addCall(s, D10, { provider: "browser", answered: true, answeredBy: "ai" });
    await summary(s.tenantId, t, "positive", "transfer");
    const del = await addCall(s, D10, { deleted: true, answered: true, answeredBy: "ai" });
    await summary(s.tenantId, del, "positive", "feedback");
    const r = await get(s, `/reports/calls?${RANGE}`);
    const o = Object.fromEntries(r.body.outcomes.map((x: { outcome: string; count: number }) => [x.outcome, x.count]));
    expect(o).toEqual({ booked: 1, rescheduled: 0, cancelled: 0, feedback: 0, info: 0, transfer: 0, voicemail: 1, no_outcome: 0, none: 1 });
    expect(r.body.sentiment).toEqual([
      { sentiment: "positive", count: 0 },
      { sentiment: "neutral", count: 0 },
      { sentiment: "negative", count: 1 },
    ]);
  });

  it("AI-booked revenue: partial and full refunds, deleted refunds, split sales, open/void/deleted sales, cancelled and no-show bookings", async () => {
    const s = await salon();
    const c = await addCall(s, D10, { answered: true, answeredBy: "ai", durationS: 60 });
    const book = async (status: string, deleted = false) => {
      const x = await appt(s, ist("2026-11-08T10:00"), { status, source: "voice", deleted });
      await booked(s.tenantId, D10, { callId: c }, x.ref);
      return x;
    };
    const partial = await book("completed");
    await sale(s, ist("2026-11-08T10:40"), "100.00", { appointmentId: partial.id, refund: "30.00" }); // 70.00
    const full = await book("completed");
    await sale(s, ist("2026-11-08T10:40"), "50.00", { appointmentId: full.id, refund: "50.00", status: "refunded" }); // 0.00
    // One live sale per appointment (sales_one_per_appointment); a void and a deleted one beside it.
    const several = await book("completed");
    await sale(s, ist("2026-11-08T10:40"), "30.15", { appointmentId: several.id, refunds: [{ amount: "0.01" }, { amount: "10.00", deleted: true }] }); // 30.14
    await sale(s, ist("2026-11-08T10:43"), "888.00", { appointmentId: several.id, status: "void" }); // void: not counted
    await sale(s, ist("2026-11-08T10:44"), "777.00", { appointmentId: several.id, deleted: true }); // deleted: not counted
    // Before tax: 118.00 with 18.00 tax, half given back (59.00, of which 50.00 before tax): 50.00.
    const taxed = await book("completed");
    await sale(s, ist("2026-11-08T10:40"), "118.00", { appointmentId: taxed.id, tax: "18.00", refund: "59.00" });
    const unpaid = await book("completed");
    await sale(s, ist("2026-11-08T10:42"), "999.00", { appointmentId: unpaid.id, closed: false, status: "open" }); // open: 0
    const part = await book("completed");
    await sale(s, ist("2026-11-08T10:42"), "500.00", { appointmentId: part.id, closed: false, status: "partially_paid" }); // part-paid: 0
    const cancelled = await book("cancelled");
    await sale(s, ist("2026-11-08T10:40"), "40.00", { appointmentId: cancelled.id }); // not completed: 0
    const noShow = await book("no_show");
    await sale(s, ist("2026-11-08T10:40"), "25.00", { appointmentId: noShow.id }); // not completed: 0
    await book("confirmed"); // still to come
    const gone = await book("completed", true); // deleted appointment: not a booking
    await sale(s, ist("2026-11-08T10:40"), "60.00", { appointmentId: gone.id });

    const r = await get(s, `/reports/calls?${RANGE}`);
    expect(r.body.totals).toMatchObject({ aiBookings: 9, aiBookingsCompleted: 6, aiBookedRevenue: "150.14" });
    expect(r.body.days[0]).toMatchObject({ date: "2026-11-10", aiBookings: 9 });
  });

  it("the same booking reported by two successful tool runs (a retry) is one booking, not two", async () => {
    const s = await salon();
    const c = await addCall(s, D10, { answered: true, answeredBy: "ai" });
    const x = await appt(s, ist("2026-11-08T10:00"), { status: "completed", source: "voice" });
    await sale(s, ist("2026-11-08T10:40"), "100.00", { appointmentId: x.id });
    await booked(s.tenantId, D10, { callId: c }, x.ref);
    await booked(s.tenantId, ist("2026-11-10T10:01"), { callId: c }, x.ref);
    const t = (await get(s, `/reports/calls?${RANGE}`)).body.totals;
    expect({ aiBookings: t.aiBookings, aiBookedRevenue: t.aiBookedRevenue }).toEqual({ aiBookings: 1, aiBookedRevenue: "100.00" });
  });
});

/* =========================================================================================================== */

describe("exact numbers: WhatsApp statuses through Meta's webhook", () => {
  it("sent → read in one jump, read then delivered (out of order), delivered then sent, queued → failed, delivered then failed, repeats", async () => {
    const s = await salon();
    const ids = Array.from({ length: 7 }, (_, i) => `wamid.q15.st.${uid()}.${i}`);
    const log: string[] = [];
    for (const [i, st] of ["sent", "sent", "sent", "queued", "sent", "sent", "queued"].entries()) log.push(await waSent(s.tenantId, D10, st, "reminder_24h", { providerId: ids[i] }));
    await status(s.tenantId, ids[0]!, "read"); // 0: sent → read, no delivered in between
    await status(s.tenantId, ids[1]!, "read"); // 1: read, then a late delivered and sent
    await status(s.tenantId, ids[1]!, "delivered");
    await status(s.tenantId, ids[1]!, "sent");
    await status(s.tenantId, ids[2]!, "delivered"); // 2: delivered, then a late sent
    await status(s.tenantId, ids[2]!, "sent");
    await status(s.tenantId, ids[3]!, "failed"); // 3: never got out
    await status(s.tenantId, ids[4]!, "read"); // 4: read twice
    await status(s.tenantId, ids[4]!, "read");
    await status(s.tenantId, ids[5]!, "delivered"); // 5: delivered, then failed
    await status(s.tenantId, ids[5]!, "failed");
    // 6: still queued. A status for a message id nobody sent changes nothing.
    await status(s.tenantId, `wamid.q15.unknown.${uid()}`, "read");
    const rows = await q("SELECT id, status FROM notification_log WHERE id = ANY($1)", [log]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(log.map((id) => by[id])).toEqual(["read", "read", "delivered", "failed", "read", "failed", "queued"]);

    const r = await get(s, `/reports/whatsapp?from=2026-11-10&to=2026-11-10`);
    expect(r.body.totals).toEqual({ messages: 7, queued: 1, sent: 6, notSent: 0, delivered: 4, read: 3, failed: 2, deliveryRate: 0.6667, readRate: 0.75, botReplies: 0, received: 0 });
    expect(r.body.days).toEqual([{ date: "2026-11-10", sent: 6, delivered: 4, read: 3, failed: 2, notSent: 0, received: 0 }]);
  });

  it("probe (Phase 11 webhook, not Dev B's code): Meta's 'delivered'/'read' arriving before the row is marked sent is lost", async () => {
    // The send stores provider_id, status sent and sent_at together in real life, but Meta's webhook can race the send's
    // commit. A row still queued (sent_at null) can't take delivered/read (CHECK notification_log_sent_check), the update
    // throws inside WaInboundService.handle, which logs and drops it: the message then shows as sent forever.
    const s = await salon();
    const id = `wamid.q15.race.${uid()}`;
    const row = await waSent(s.tenantId, D10, "queued", "reminder_24h", { providerId: id });
    await status(s.tenantId, id, "read");
    expect((await q("SELECT status FROM notification_log WHERE id = $1", [row]))[0].status).toBe("read");
  });

  it("more than 12 kinds of message: the 12 most sent, the rest summed as other", async () => {
    const s = await salon();
    for (let e = 1; e <= 14; e++) for (let k = 0; k < 15 - e; k++) await waSent(s.tenantId, D10, k === 0 ? "read" : "sent", `ev_${String(e).padStart(2, "0")}`);
    const r = await get(s, `/reports/whatsapp?from=2026-11-10&to=2026-11-10`);
    expect(r.body.events).toHaveLength(13);
    expect(r.body.events.slice(0, 12).map((x: { event: string }) => x.event)).toEqual(Array.from({ length: 12 }, (_, i) => `ev_${String(i + 1).padStart(2, "0")}`));
    expect(r.body.events[12]).toEqual({ event: "other", sent: 3, delivered: 2, read: 2, failed: 0, notSent: 0 });
    expect(r.body.events.reduce((n: number, x: { sent: number }) => n + x.sent, 0)).toBe(r.body.totals.sent);
  });
});

/* =========================================================================================================== */

describe("division by zero: an empty salon", () => {
  it("dashboard, calls and WhatsApp answer zeros and nulls, never NaN or Infinity, in JSON and in the files", async () => {
    const s = await salon();
    const d = await view(s, NOW);
    expect(d.noShowRate).toEqual({ last30: null, previous30: null });
    expect(d.reviews).toEqual({ count: 0, average: null, byRating: [5, 4, 3, 2, 1].map((rating) => ({ rating, count: 0 })) });
    expect(d.goals).toBeNull();
    expect(d.revenue!.year.every((m) => m.amount === "0.00")).toBe(true);
    expect(d.revenue!.month.every((m) => m.amount === "0.00")).toBe(true);
    expect(d.week!.days.every((x) => x.count === 0 && x.items.length === 0)).toBe(true);
    const c = await get(s, "/reports/calls");
    expect(c.body.totals).toMatchObject({ answerRate: null, reachRate: null, avgDurationS: null, talkSeconds: 0, aiBookedRevenue: "0.00" });
    expect(c.body.outcomes.every((o: { count: number }) => o.count === 0)).toBe(true);
    const w = await get(s, "/reports/whatsapp");
    expect(w.body.totals).toMatchObject({ deliveryRate: null, readRate: null, sent: 0 });
    expect(w.body.bookings).toEqual({ total: 0, byAi: 0, byFlow: 0, other: 0, completed: 0, cancelled: 0, revenue: "0.00" });
    expect(w.body.cost).toMatchObject({ totalCost: 0 });
    for (const body of [JSON.stringify(d), JSON.stringify((await get(s, "/reports/dashboard")).body), JSON.stringify(c.body), JSON.stringify(w.body)]) expect(body).not.toMatch(/NaN|Infinity/);
    for (const p of ["/reports/dashboard?format=csv", "/reports/calls?format=csv", "/reports/whatsapp?format=csv"]) {
      const f = await download(s, p);
      expect([p, f.status]).toEqual([p, 200]);
      expect([p, f.text]).not.toEqual([p, expect.stringMatching(/NaN|Infinity|undefined|null/)]);
    }
  });

  it("a stylist whose target is 0.00 is no goal: alone → no goals (not 0 ÷ 0); beside a real target → left out", async () => {
    const s = await salon();
    const z = await stylist(s, "Zero", "0.00");
    await sale(s, ist("2026-11-10T10:00"), "50.00", { staffId: z });
    expect((await view(s, NOW)).goals).toBeNull();
    const asha = await stylist(s, "Asha", "100.00");
    await sale(s, ist("2026-11-10T11:00"), "25.00", { staffId: asha });
    const d = await view(s, NOW);
    expect(d.goals).toMatchObject({ target: "100.00", sales: "25.00", attainment: 0.25 });
    expect(d.goals!.staff).toEqual([{ staffId: asha, name: "Asha", target: "100.00", sales: "25.00", attainment: 0.25 }]);
    expect(JSON.stringify(d)).not.toMatch(/NaN|Infinity/);
  });

  it("only cancelled appointments: no-show rate stays null (cancelled is neither completed nor a no-show)", async () => {
    const s = await salon();
    await appt(s, ist("2026-11-09T10:00"), { status: "cancelled" });
    await appt(s, ist("2026-11-09T11:00"), { status: "confirmed" });
    expect((await view(s, NOW)).noShowRate).toEqual({ last30: null, previous30: null });
  });
});

/* =========================================================================================================== */

describe("time: the salon's days", () => {
  it("Kolkata: a sale, a call and a WhatsApp message at 23:59:59 belong to that day, at 00:00:00 to the next", async () => {
    const s = await salon();
    const late = ist("2026-11-09T23:59:59");
    const midnight = ist("2026-11-10T00:00:00");
    await sale(s, late, "1.00");
    await sale(s, midnight, "2.00");
    await addCall(s, late, { answered: true, answeredBy: "ai" });
    await addCall(s, midnight, { answered: true, answeredBy: "ai" });
    await addCall(s, midnight, { status: "busy" });
    await waSent(s.tenantId, late, "read");
    await waSent(s.tenantId, midnight, "delivered");
    await waSent(s.tenantId, midnight, "failed");
    await appt(s, late, { status: "completed" });
    await appt(s, midnight, { status: "confirmed" });
    const d = await view(s, NOW);
    expect(d.revenue!.week.slice(-2)).toEqual([
      { date: "2026-11-09", amount: "1.00" },
      { date: "2026-11-10", amount: "2.00" },
    ]);
    expect(d.appointments!.booked).toBe(1);
    expect(d.appointments!.last7.slice(-2).map((x) => x.count)).toEqual([1, 1]);
    const c = await get(s, "/reports/calls?from=2026-11-09&to=2026-11-10");
    expect(c.body.days.map((x: { inbound: number }) => x.inbound)).toEqual([1, 2]);
    const w = await get(s, "/reports/whatsapp?from=2026-11-09&to=2026-11-10");
    expect(w.body.days.map((x: { sent: number; read: number }) => [x.sent, x.read])).toEqual([
      [1, 1],
      [2, 0],
    ]);
  });

  it("Toronto DST: 23:59:59 and 00:00 around the spring (23 h) and fall (25 h) days, for sales, calls and WhatsApp", async () => {
    const s = await salon("America/Toronto");
    // Spring: Mar 7 23:59:59 EST = 04:59:59Z on the 8th; Mar 8 00:00 EST = 05:00Z; Mar 8 23:59:59 EDT = 03:59:59Z on the 9th; Mar 9 00:00 EDT = 04:00Z.
    const spring = ["2026-03-08T04:59:59Z", "2026-03-08T05:00:00Z", "2026-03-09T03:59:59Z", "2026-03-09T04:00:00Z"];
    // Fall: Oct 31 23:59:59 EDT = 03:59:59Z Nov 1; Nov 1 00:00 EDT = 04:00Z; Nov 1 23:59:59 EST = 04:59:59Z Nov 2; Nov 2 00:00 EST = 05:00Z.
    const fall = ["2026-11-01T03:59:59Z", "2026-11-01T04:00:00Z", "2026-11-02T04:59:59Z", "2026-11-02T05:00:00Z"];
    for (const set of [spring, fall])
      for (const [i, t] of set.entries()) {
        await sale(s, t, ["1.00", "2.00", "4.00", "8.00"][i]!);
        await addCall(s, t, { answered: true, answeredBy: "ai" });
        await waSent(s.tenantId, t, "read");
      }
    const sp = await view(s, "2026-03-09T16:00:00Z");
    expect(sp.today).toBe("2026-03-09");
    expect(sp.revenue!.week.slice(-3)).toEqual([
      { date: "2026-03-07", amount: "1.00" },
      { date: "2026-03-08", amount: "6.00" },
      { date: "2026-03-09", amount: "8.00" },
    ]);
    const fa = await view(s, "2026-11-02T17:00:00Z");
    expect(fa.today).toBe("2026-11-02");
    expect(fa.revenue!.week.slice(-3)).toEqual([
      { date: "2026-10-31", amount: "1.00" },
      { date: "2026-11-01", amount: "6.00" },
      { date: "2026-11-02", amount: "8.00" },
    ]);
    expect(fa.revenue!.year.find((m) => m.month === "2026-10")!.amount).toBe("1.00");
    expect(fa.revenue!.year.find((m) => m.month === "2026-03")!.amount).toBe("15.00");
    for (const [from, to] of [
      ["2026-03-07", "2026-03-09"],
      ["2026-10-31", "2026-11-02"],
    ]) {
      const c = await get(s, `/reports/calls?from=${from}&to=${to}`);
      expect([from, c.body.days.map((x: { inbound: number }) => x.inbound)]).toEqual([from, [1, 2, 1]]);
      const w = await get(s, `/reports/whatsapp?from=${from}&to=${to}`);
      expect([from, w.body.days.map((x: { sent: number }) => x.sent)]).toEqual([from, [1, 2, 1]]);
    }
  });

  it("?week: −104 and 104 answer, 105 / −105 / abc / 1.5 are refused; the calendar always starts on a Monday, 7 salon days", async () => {
    const s = await salon();
    const monday = (() => {
      const t = salonToday("Asia/Kolkata");
      return addDays(t, -((weekday(t) + 6) % 7));
    })();
    for (const [w, start] of [
      ["-104", addDays(monday, -728)],
      ["104", addDays(monday, 728)],
      ["0", monday],
      ["", monday],
    ] as const) {
      const r = await get(s, `/reports/dashboard?week=${w}`);
      expect([w, r.status]).toEqual([w, 200]);
      expect([w, r.body.week.start]).toEqual([w, start]);
      expect(weekday(r.body.week.start)).toBe(1);
      expect(r.body.week.days.map((x: { date: string }) => x.date)).toEqual(Array.from({ length: 7 }, (_, i) => addDays(start, i)));
    }
    for (const w of ["105", "-105", "abc", "1.5", "1e3"]) {
      const r = await get(s, `/reports/dashboard?week=${w}`);
      expect([w, r.status, r.body?.error?.code]).toEqual([w, 400, "VALIDATION_ERROR"]);
    }
  });

  it("a Monday start: Monday 00:00 local is its own week; Sunday 23:59 is the week before (Kolkata and Toronto across DST)", async () => {
    const k = await salon();
    expect((await view(k, ist("2026-11-09T00:00:00"))).week!.start).toBe("2026-11-09");
    expect((await view(k, ist("2026-11-08T23:59:59"))).week!.start).toBe("2026-11-02");
    const t = await salon("America/Toronto");
    // Monday 2026-03-09 00:00 EDT = 04:00Z; the Sunday before is the 23-hour day.
    const mon = await view(t, "2026-03-09T04:00:00Z");
    expect([mon.today, mon.week!.start]).toEqual(["2026-03-09", "2026-03-09"]);
    const sun = await view(t, "2026-03-09T03:59:59Z");
    expect([sun.today, sun.week!.start]).toEqual(["2026-03-08", "2026-03-02"]);
    // A booking at 23:30 on the DST Sunday is on the Sunday of that week.
    const st = await stylist(t, "Asha");
    await appt(t, "2026-03-09T03:30:00Z", { staffId: st });
    expect((await view(t, "2026-03-09T03:59:59Z")).week!.days.map((x) => x.count)).toEqual([0, 0, 0, 0, 0, 0, 1]);
    // Same weekday last week across the clock change: Monday Mar 9 compares with Monday Mar 2.
    await sale(t, "2026-03-02T17:00:00Z", "12.34");
    expect((await view(t, "2026-03-09T17:00:00Z")).revenue!.sameDayLastWeek).toBe("12.34");
  });

  it("month-end goals: 23:59 on the 30th is November's, 00:00 on the 1st is December's; February and leap years; Toronto's evening is still last month", async () => {
    const k = await salon();
    const asha = await stylist(k, "Asha", "1000.00");
    await sale(k, ist("2026-11-30T23:58:00"), "118.00", { tax: "18.00", staffId: asha });
    const nov = await view(k, ist("2026-11-30T23:59:30"));
    expect(nov.goals).toMatchObject({ month: "2026-11", from: "2026-11-01", to: "2026-11-30", target: "1000.00", sales: "100.00", attainment: 0.1 });
    const dec = await view(k, ist("2026-12-01T00:00:30"));
    expect(dec.goals).toMatchObject({ month: "2026-12", from: "2026-12-01", to: "2026-12-31", target: "1000.00", sales: "0.00", attainment: 0 });
    // A whole 31-day month's target is the monthly target as set (not 1000.06 from per-day shares).
    expect(dec.goals!.target).toBe("1000.00");
    expect((await view(k, ist("2028-02-29T12:00"))).goals).toMatchObject({ month: "2028-02", to: "2028-02-29" });
    expect((await view(k, ist("2027-02-15T12:00"))).goals).toMatchObject({ month: "2027-02", to: "2027-02-28" });
    // Lead sources follow the same month.
    await lead(k.tenantId, ist("2026-11-30T23:50"), "walk_in");
    await lead(k.tenantId, ist("2026-12-01T00:10"), "instagram");
    expect((await view(k, ist("2026-11-30T23:59:30"))).leadSources).toEqual({ month: "2026-11", sources: [{ source: "walk_in", count: 1 }] });
    expect((await view(k, ist("2026-12-01T00:20"))).leadSources).toEqual({ month: "2026-12", sources: [{ source: "instagram", count: 1 }] });

    const t = await salon("America/Toronto");
    const ben = await stylist(t, "Ben", "200.00");
    await sale(t, "2026-12-01T03:00:00Z", "50.00", { staffId: ben }); // Nov 30 22:00 EST
    const tor = await view(t, "2026-12-01T04:30:00Z"); // Nov 30 23:30 EST, UTC already December
    expect(tor.today).toBe("2026-11-30");
    expect(tor.goals).toMatchObject({ month: "2026-11", sales: "50.00", attainment: 0.25 });
  });

  it("range limits for calls and WhatsApp: one day, 366 days answer; 367 days, from after to, bad dates are refused", async () => {
    const s = await salon();
    for (const p of ["/reports/calls", "/reports/whatsapp"]) {
      expect((await get(s, `${p}?from=2026-11-10&to=2026-11-10`)).body.days).toHaveLength(1);
      expect((await get(s, `${p}?from=2025-11-11&to=2026-11-11`)).body.days).toHaveLength(366);
      for (const bad of ["?from=2025-11-10&to=2026-11-11", "?from=2026-11-11&to=2026-11-10", "?from=2026-13-01", "?to=abc"]) {
        const r = await get(s, `${p}${bad}`);
        expect([p, bad, r.status]).toEqual([p, bad, 400]);
      }
    }
  });
});

/* =========================================================================================================== */

describe("money: decimal strings, no float drift", () => {
  it("1,000 sales of 0.07 (0.01 tax) today; an AI booking and a WhatsApp booking paid in 37 payments of 0.10 less 7 refunds of 0.01", async () => {
    const s = await salon();
    const asha = await stylist(s, "Asha", "100.00");
    const at = ist("2026-11-10T10:00");
    await q(
      `WITH s AS (INSERT INTO sales (tenant_id, branch_id, status, subtotal, total, paid_total, closed_at, created_at)
                  SELECT $1, $2, 'paid', 0.07, 0.07, 0.07, $3, $3 FROM generate_series(1, 1000) RETURNING id),
            i AS (INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax, staff_id) SELECT $1, id, 'service', 'Cut', 0.07, 0.07, 0.01, $4 FROM s)
       INSERT INTO payments (tenant_id, sale_id, method, amount) SELECT $1, id, 'cash', 0.07 FROM s`,
      [s.tenantId, s.branchId, at, asha],
    );
    // An AI-booked visit (call) and a WhatsApp booking, each paid in 37 sales of 0.10 with 7 refunds of 0.01.
    const c = await addCall(s, D10, { answered: true, answeredBy: "ai" });
    const conv = await conversation(s.tenantId);
    for (const [where, source] of [
      [{ callId: c }, "voice"],
      [{ conversationId: conv }, "whatsapp"],
    ] as const) {
      const x = await appt(s, ist("2026-11-08T10:00"), { status: "completed", source, createdAt: D10 });
      await booked(s.tenantId, D10, where, x.ref);
      // One sale per appointment (sales_one_per_appointment): 3.70 paid in 37 payments of 0.10, 7 refunds of 0.01.
      const [sx] = await q("INSERT INTO sales (tenant_id, branch_id, appointment_id, status, subtotal, total, paid_total, closed_at, created_at) VALUES ($1, $2, $3, 'paid', 3.70, 3.70, 3.70, $4, $4) RETURNING id", [
        s.tenantId,
        s.branchId,
        x.id,
        ist("2026-11-08T11:00"),
      ]);
      const [li] = await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax) VALUES ($1, $2, 'service', 'Cut', 3.70, 3.70, 0) RETURNING id", [s.tenantId, sx.id]);
      for (let i = 0; i < 37; i++) {
        const [p] = await q("INSERT INTO payments (tenant_id, sale_id, method, amount) VALUES ($1, $2, 'cash', 0.10) RETURNING id", [s.tenantId, sx.id]);
        if (i < 7) await q("INSERT INTO refunds (tenant_id, payment_id, sale_item_id, amount, created_at) VALUES ($1, $2, $3, 0.01, $4)", [s.tenantId, p.id, li.id, ist("2026-11-08T11:00")]);
      }
    }

    const d = await view(s, NOW);
    expect(d.revenue).toMatchObject({ today: "70.00", salesToday: 1000 });
    // The 8th: two sales of 3.70 less 14 refunds of 0.01.
    expect(d.revenue!.week.slice(-3)).toEqual([
      { date: "2026-11-08", amount: "7.26" },
      { date: "2026-11-09", amount: "0.00" },
      { date: "2026-11-10", amount: "70.00" },
    ]);
    expect(d.revenue!.year[11]).toEqual({ month: "2026-11", amount: "77.26" });
    expect(d.revenue!.month.reduce((n, x) => n + Math.round(Number(x.amount) * 100), 0)).toBe(7726);
    expect(d.goals).toMatchObject({ target: "100.00", sales: "60.00", attainment: 0.6 });
    expect(moneyStrings({ revenue: d.revenue, goals: d.goals })).toEqual([]);
    const cr = await get(s, `/reports/calls?${RANGE}`);
    expect(cr.body.totals.aiBookedRevenue).toBe("3.63");
    const wr = await get(s, `/reports/whatsapp?${RANGE}`);
    expect(wr.body.bookings).toMatchObject({ total: 1, byAi: 1, revenue: "3.63" });
    expect(moneyStrings(cr.body)).toEqual([]);
  });

  it("a day of refunds only: revenue today is negative as a decimal string, and the CSV writes it as a number, not '-0.05 (fixed by Dev B's review fixes)", async () => {
    const s = await salon();
    await sale(s, ist("2026-11-01T10:00"), "10.00", { refund: "0.05", refundAt: ist("2026-11-10T10:00") });
    const d = await view(s, NOW);
    expect(d.revenue).toMatchObject({ today: "-0.05", salesToday: 0 });
    expect(d.revenue!.year[11]!.amount).toBe("9.95");
    // Through the API with real time: a refund today on an older sale.
    const live = await salon();
    const now = Date.now();
    await sale(live, new Date(now - 3 * 86_400_000).toISOString(), "10.00", { refund: "0.05", refundAt: new Date(now).toISOString() });
    const r = await get(live, "/reports/dashboard");
    expect(r.body.revenue.today).toBe("-0.05");
    const csv = (await download(live, "/reports/dashboard?format=csv")).text;
    expect(csv).toMatch(/Revenue today \(INR\),[^\r\n]*,-0\.05[,\r\n]/);
    expect(csv).not.toContain("'-0.05");
  });
});
