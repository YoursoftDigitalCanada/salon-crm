// Phase 16 (Dev B): the super-admin's numbers on hand-made data (definitions: metrics.service.ts and usage.service.ts
// headers). MRR: yearly normalised to monthly, × quantity, per currency (test currency XBB: billing's specs use XTS);
// churn = cancelled in the month ÷ paying at its start; trials converting; signups; new paying salons; AI minutes and
// WhatsApp charges per salon, never added across currencies. A month in 2006 holds only this file's rows (QA and billing use 2017 on).
import { DEMO, call, type Harness, loginAs, openHarness, register, setDemoPasswords } from "./support";
import { monthlyAmount } from "../src/modules/admin/metrics.service";
import { monthRange } from "../src/modules/admin/usage.service";

let h: Harness;
let admin: string;
let adminId: string;
const MONTH = "2006-03";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;

async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  return { ...o, tenantId };
}
type Salon = Awaited<ReturnType<typeof salon>>;
let A: Salon, B: Salon, C: Salon, D: Salon;
let planId: string;

const sub = (s: Salon, status: string, interval: string, quantity: number, createdAt: string, cancelledAt: string | null = null) =>
  q(
    `INSERT INTO subscriptions (tenant_id, provider, status, interval, quantity, plan_id, created_at, cancelled_at)
     VALUES ($1, 'stripe', $2, $3, $4, $5, $6, $7)`,
    [s.tenantId, status, interval, quantity, planId, createdAt, cancelledAt],
  );
const invoice = (s: Salon, amount: string, status: string, at: string) =>
  q("INSERT INTO platform_invoices (tenant_id, amount, currency, status, issued_at, paid_at) VALUES ($1, $2, 'XBB', $3, $4, $5)", [
    s.tenantId,
    amount,
    status,
    at,
    status === "paid" ? at : null,
  ]);
let seq = 0;
const aiCall = (s: Salon, at: string, over: { answeredBy?: string | null; answered?: boolean; durationS?: number | null; provider?: string } = {}) =>
  q(
    `INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, provider_call_sid, status, answered_by, answered_at, created_at, duration_s)
     VALUES ($1, 'inbound', '+14165550101', '+14165550100', $2, $3, 'completed', $4, $5, $6, $7)`,
    [s.tenantId, over.provider ?? "twilio", `CA-p16-${process.pid}-${++seq}`, over.answeredBy ?? "ai", over.answered === false ? null : at, at, over.durationS ?? null],
  );
const waMsg = (s: Salon, at: string, billable: boolean) =>
  q(
    `INSERT INTO wa_message_costs (tenant_id, provider_message_id, category, meta_category, pricing_type, billable, at)
     VALUES ($1, $2, 'utility', 'utility', $3, $4, $5)`,
    [s.tenantId, `wamid.p16.${process.pid}.${++seq}`, billable ? "regular" : "free_customer_service", billable, at],
  );
const waDay = (s: Salon, day: string, category: string, cost: string, currency: string) =>
  q("INSERT INTO wa_cost_days (tenant_id, day, category, pricing_type, volume, cost, currency) VALUES ($1, $2, $3, 'regular', 1, $4, $5)", [s.tenantId, day, category, cost, currency]);

beforeAll(async () => {
  h = await openHarness({ DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  await setDemoPasswords(h);
  const hash = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.users.glowOwner } })).passwordHash;
  await h.prisma.user.updateMany({ where: { email: DEMO.platformAdmin }, data: { passwordHash: hash } });
  admin = await loginAs(h, DEMO.platformAdmin);
  adminId = (await h.prisma.user.findFirstOrThrow({ where: { email: DEMO.platformAdmin } })).id;
  await h.redis.del(`bf:admin:${adminId}`);
  [A, B, C, D] = [await salon(), await salon(), await salon(), await salon()];
  planId = (
    await q(
      `INSERT INTO plans (code, name, price_monthly, price_yearly, currency, is_public, sort)
       VALUES ($1, 'Test XBB', 39, 1200, 'XBB', false, 99) RETURNING id`,
      [`xts_${process.pid}_${Date.now().toString(36)}`],
    )
  )[0].id as string;
  // Signed up in the month: A, B and C (D signed up before it).
  for (const s of [A, B, C]) await q("UPDATE tenants SET created_at = '2006-03-05T10:00:00Z' WHERE id = $1", [s.tenantId]);
  await q("UPDATE tenants SET created_at = '2006-01-05T10:00:00Z' WHERE id = $1", [D.tenantId]);
  // Live now: A yearly × 1 (1200 / 12 = 100), B monthly × 2 (39 × 2 = 78), D still trialing (0).
  await sub(A, "active", "year", 1, "2006-02-01T00:00:00Z");
  await sub(B, "past_due", "month", 2, "2006-02-01T00:00:00Z");
  await sub(D, "trialing", "month", 1, "2006-02-01T00:00:00Z");
  // C paid from January and cancelled on 10 March: the month's one churned salon of 3 paying at its start.
  await sub(C, "cancelled", "month", 1, "2006-01-01T00:00:00Z", "2006-03-10T00:00:00Z");
  // Trials ending in March: A, B and D; only A has paid (its first paid invoice is in March: new paying).
  await q("UPDATE tenants SET trial_ends_at = $2 WHERE id = $1", [A.tenantId, "2006-03-02T00:00:00Z"]);
  await q("UPDATE tenants SET trial_ends_at = $2 WHERE id = $1", [B.tenantId, "2006-03-15T00:00:00Z"]);
  await q("UPDATE tenants SET trial_ends_at = $2 WHERE id = $1", [D.tenantId, "2006-03-31T23:59:59Z"]);
  await q("UPDATE tenants SET trial_ends_at = $2 WHERE id = $1", [C.tenantId, "2006-04-01T00:00:00Z"]);
  await invoice(A, "100.00", "paid", "2006-03-03T00:00:00Z");
  await invoice(B, "0.00", "paid", "2006-03-16T00:00:00Z");
  await invoice(B, "78.00", "open", "2006-03-16T00:00:00Z");
  await invoice(C, "39.00", "paid", "2006-01-01T00:00:00Z");
});
afterAll(async () => {
  await h?.close();
});

describe("metric helpers", () => {
  it("monthlyAmount: yearly ÷ 12, monthly as is, × quantity", () => {
    expect(monthlyAmount({ interval: "year", quantity: 1, priceMonthly: 39, priceYearly: 1200 })).toBe(100);
    expect(monthlyAmount({ interval: "month", quantity: 2, priceMonthly: "39.00", priceYearly: "390.00" })).toBe(78);
    expect(monthlyAmount({ interval: "year", quantity: 3, priceMonthly: 0, priceYearly: 390 })).toBeCloseTo(97.5);
    expect(monthlyAmount({ interval: "month", quantity: 0, priceMonthly: 10, priceYearly: 0 })).toBe(10);
  });
  it("monthRange: one UTC calendar month, year boundary included", () => {
    expect(monthRange("2006-12")).toEqual({ month: "2006-12", start: new Date("2006-12-01T00:00:00Z"), end: new Date("2007-01-01T00:00:00Z"), soFar: false });
    expect(monthRange(undefined, new Date("2026-02-28T23:30:00Z"))).toMatchObject({ month: "2026-02", soFar: true });
  });

  it("months: none before 2000 (0050-01 was read as 1950), none in the future (400 MONTH_IN_FUTURE); this month is 'so far'", async () => {
    await h.redis.del(`bf:admin:${adminId}`);
    for (const m of ["0050-01", "1999-12"]) {
      const r = await call(h, "GET", `/admin/metrics?month=${m}`, { token: admin });
      expect([m, r.status, r.body.error?.code]).toEqual([m, 400, "VALIDATION_ERROR"]);
    }
    const next = new Date();
    next.setUTCDate(1);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const future = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
    for (const p of ["/admin/metrics", "/admin/usage"]) {
      const r = await call(h, "GET", `${p}?month=${future}`, { token: admin });
      expect([p, r.status, r.body.error?.code]).toEqual([p, 400, "MONTH_IN_FUTURE"]);
      const now = await call(h, "GET", p, { token: admin });
      expect([p, now.status, now.body.soFar]).toEqual([p, 200, true]);
    }
    expect((await call(h, "GET", `/admin/metrics?month=${MONTH}`, { token: admin })).body.soFar).toBe(false);
    expect(() => monthRange("2999-01", new Date("2026-12-08T00:00:00Z"))).toThrow();
  });
});

describe("GET /admin/metrics", () => {
  it("MRR normalises yearly to monthly, per currency; churn, trials, signups and new paying on the month", async () => {
    const r = await call(h, "GET", `/admin/metrics?month=${MONTH}`, { token: admin });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ month: MONTH, from: "2006-03-01T00:00:00.000Z", to: "2006-04-01T00:00:00.000Z" });
    expect(r.body.mrr.find((m: { currency: string }) => m.currency === "XBB")).toEqual({ currency: "XBB", amount: 178, subscriptions: 2 });
    // No other currency's amount is folded into XBB: each currency is its own row.
    expect(new Set(r.body.mrr.map((m: { currency: string }) => m.currency)).size).toBe(r.body.mrr.length);
    expect(r.body.churn).toEqual({ payingAtStart: 3, cancelled: 1, rate: 0.3333 });
    expect(r.body.trials).toEqual({ ended: 3, converted: 1, rate: 0.3333 });
    expect(r.body.signups).toBe(3);
    expect(r.body.newPaying).toBe(1);
    expect(typeof r.body.salonsByStatus).toBe("object");
  });

  it("a month with nothing in it: zero, and no rate (not 0 %)", async () => {
    const r = await call(h, "GET", "/admin/metrics?month=2001-01", { token: admin });
    expect(r.body).toMatchObject({ signups: 0, newPaying: 0, churn: { payingAtStart: 0, cancelled: 0, rate: null }, trials: { ended: 0, converted: 0, rate: null } });
  });

  it("refuses a bad month, and non-admins", async () => {
    expect((await call(h, "GET", "/admin/metrics?month=2006-13", { token: admin })).status).toBe(400);
    expect((await call(h, "GET", "/admin/metrics?month=March", { token: admin })).status).toBe(400);
    expect((await call(h, "GET", `/admin/metrics?month=${MONTH}`, { token: A.token })).status).toBe(404);
    expect((await call(h, "GET", `/admin/usage?month=${MONTH}`, { token: A.token })).status).toBe(404);
  });
});

describe("GET /admin/usage", () => {
  beforeAll(async () => {
    // A: two AI calls (90 s + 30 s); not counted: one put through to the salon, one a machine took, one not answered,
    // a browser test call, and one in April.
    await aiCall(A, "2006-03-04T10:00:00Z", { durationS: 90 });
    await aiCall(A, "2006-03-31T23:59:00Z", { durationS: 30 });
    await aiCall(A, "2006-03-05T10:00:00Z", { answeredBy: "salon", durationS: 600 });
    await aiCall(A, "2006-03-05T11:00:00Z", { answeredBy: "machine", durationS: 20 });
    await aiCall(A, "2006-03-05T12:00:00Z", { answered: false, answeredBy: null });
    await aiCall(A, "2006-03-06T10:00:00Z", { provider: "browser", durationS: 300 });
    await aiCall(A, "2006-04-01T00:00:00Z", { durationS: 45 });
    // B: one AI call with no duration saved (0 s).
    await aiCall(B, "2006-03-10T10:00:00Z", { durationS: null });
    // WhatsApp: A 2 charged + 1 free; Meta's charges A in USD, B in INR (and one day of A's in April).
    await waMsg(A, "2006-03-02T10:00:00Z", true);
    await waMsg(A, "2006-03-02T11:00:00Z", true);
    await waMsg(A, "2006-03-02T12:00:00Z", false);
    await waMsg(A, "2006-04-02T12:00:00Z", true);
    await waDay(A, "2006-03-01", "utility", "1.5000", "USD");
    await waDay(A, "2006-03-31", "marketing", "2.2500", "USD");
    await waDay(A, "2006-04-01", "utility", "9.0000", "USD");
    await waDay(B, "2006-03-12", "utility", "10.0000", "INR");
    // Billing's own counts (usage_counters, period yyyymm, as its worker writes them): A, and D with nothing else.
    const counter = (s: Salon, period: string, metric: string, value: number) =>
      q("INSERT INTO usage_counters (tenant_id, period, metric, value) VALUES ($1, $2, $3, $4)", [s.tenantId, period, metric, value]);
    await counter(A, "200603", "aiMinutes", 3);
    await counter(A, "200603", "sms", 5);
    await counter(A, "200603", "whatsapp", 2);
    await counter(A, "200603", "staff", 9);
    await counter(A, "200604", "aiMinutes", 50);
    await counter(D, "200603", "aiMinutes", 4);
  });

  it("AI minutes and WhatsApp per salon; charges per currency, never mixed", async () => {
    const r = await call(h, "GET", `/admin/usage?month=${MONTH}`, { token: admin });
    expect(r.status).toBe(200);
    const a = r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === A.tenantId);
    const b = r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === B.tenantId);
    expect(a.voice).toEqual({ calls: 2, seconds: 120, minutes: 2 });
    expect(a.whatsapp).toEqual({ chargedMessages: 2, freeMessages: 1, charges: [{ currency: "USD", amount: 3.75 }] });
    expect(a.billed).toEqual({ aiMinutes: 3, sms: 5, whatsapp: 2, countedAt: expect.any(String) });
    expect(b.billed).toBeNull();
    const d = r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === D.tenantId);
    expect(d).toMatchObject({ voice: { calls: 0 }, billed: { aiMinutes: 4, sms: 0, whatsapp: 0 } });
    expect(r.body.totals.billed).toEqual({ aiMinutes: 7, sms: 5, whatsapp: 2 });
    expect(b.voice).toEqual({ calls: 1, seconds: 0, minutes: 0 });
    expect(b.whatsapp.charges).toEqual([{ currency: "INR", amount: 10 }]);
    expect(r.body.data[0].tenant.id).toBe(A.tenantId);
    expect(r.body.totals.whatsapp.charges).toEqual([
      { currency: "INR", amount: 10 },
      { currency: "USD", amount: 3.75 },
    ]);
    expect(r.body.totals.voice).toEqual({ calls: 3, seconds: 120, minutes: 2 });
    expect(r.body.data.find((x: { tenant: { id: string } }) => x.tenant.id === C.tenantId)).toBeUndefined();
  });

  it("the read is audited (tenant-less row about the platform)", async () => {
    const rows = await q("SELECT action, tenant_id, diff FROM audit_logs WHERE action = 'admin.viewed' AND diff->>'route' = '/api/v1/admin/usage' ORDER BY created_at DESC LIMIT 1");
    expect(rows[0]).toMatchObject({ action: "admin.viewed", tenant_id: null });
  });
});
