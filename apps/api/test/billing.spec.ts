// Phase 16 (Dev A): SaaS billing on the platform's Stripe / Razorpay, played by the local stand-in (BILLING_MODE=fake):
// plans, the trial, checkout through the fake checkout page, plan changes (upgrade now, downgrade at the period's end,
// refused below usage), cancel and resume, invoices and their PDF, and every route's permission.
import { BillingService } from "../src/modules/billing/billing.service";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
/** A Canadian salon (Stripe), with a fresh owner. */
const canadian = async () => {
  const r = await register(h, { timezone: "America/Toronto" });
  return { token: r.token as string, tenantId: r.body.tenant.id as string, userId: r.body.user.id as string, email: r.email };
};
/** Through the fake checkout page, as the owner's browser goes. */
async function subscribe(s: { token: string }, planCode: string, interval: "month" | "year" = "month") {
  const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode, interval } });
  expect(co.status).toBe(200);
  const path = new URL(co.body.url).pathname;
  const page = await h.app.inject({ method: "GET", url: path });
  expect(page.statusCode).toBe(200);
  const pay = await h.app.inject({ method: "GET", url: `${path}/pay` });
  expect(pay.statusCode).toBe(303);
  return pay.headers.location as string;
}
const sub = async (tenantId: string) => (await q(`SELECT * FROM subscriptions WHERE tenant_id = $1 AND status <> 'cancelled'`, [tenantId]))[0];
const tenant = async (tenantId: string) => (await q(`SELECT t.status, p.code AS plan FROM tenants t LEFT JOIN plans p ON p.id = t.plan_id WHERE t.id = $1`, [tenantId]))[0];
const renew = (subId: string, fail = false, provider = "stripe") => call(h, "POST", `/dev/billing/subscriptions/${subId}/renew`, { body: { provider, fail } });

describe("plans and the trial", () => {
  it("lists the seeded plans in CAD, yearly = 10 × monthly; a new salon is on a 14-day trial of Pro/AI", async () => {
    const s = await canadian();
    const p = await call(h, "GET", "/billing/plans", { token: s.token });
    expect(p.status).toBe(200);
    const byCode = Object.fromEntries(p.body.data.map((x: { code: string }) => [x.code, x]));
    expect(byCode.solo).toMatchObject({ currency: "CAD", priceMonthly: "39.00", priceYearly: "390.00", limits: { staff: 1, branches: 1, aiMinutes: 0 } });
    expect(byCode.team).toMatchObject({ priceMonthly: "79.00", priceYearly: "790.00", limits: { staff: 3 }, features: { extra: { staff: { price: 15 } } } });
    expect(byCode.pro_ai).toMatchObject({ priceMonthly: "199.00", priceYearly: "1990.00", limits: { staff: null, branches: null, aiMinutes: 500 }, features: { ai: true, perLocation: true } });

    const sum = await call(h, "GET", "/billing/subscription", { token: s.token });
    expect(sum.status).toBe(200);
    expect(sum.body).toMatchObject({ status: "trial", trialDaysLeft: 14, onTrialPlan: true, provider: "stripe", subscription: null, plan: { code: "pro_ai" } });
    expect(sum.body.usage.map((u: { metric: string }) => u.metric).sort()).toEqual(["aiMinutes", "branches", "phoneNumbers", "sms", "staff", "whatsapp"]);
    expect(sum.body.usage.find((u: { metric: string }) => u.metric === "branches")).toMatchObject({ used: 1, included: null, hardLimit: null });
  });

  it("is the owner's only (billing.manage): managers, receptionists and staff get 403 on every billing route", async () => {
    const s = await canadian();
    for (const role of ["manager", "receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      for (const [method, url, body] of [
        ["GET", "/billing/plans"],
        ["GET", "/billing/subscription"],
        ["GET", "/billing/invoices"],
        ["POST", "/billing/checkout", { planCode: "solo" }],
        ["POST", "/billing/change-plan", { planCode: "solo" }],
        ["POST", "/billing/cancel"],
        ["POST", "/billing/resume"],
        ["PUT", "/billing/addons", { metric: "sms", packs: 1 }],
      ] as const) {
        const r = await call(h, method as "GET", url, { token: m.token, body });
        expect([role, url, r.status]).toEqual([role, url, 403]);
      }
    }
    expect((await call(h, "GET", "/billing/plans")).status).toBe(401);
  });

  it("checks what it's given: plan codes, intervals and pack counts", async () => {
    const s = await canadian();
    expect((await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "Nope!" } })).status).toBe(400);
    expect((await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "solo", interval: "week" } })).status).toBe(400);
    const missing = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "gold" } });
    expect([missing.status, missing.body.error.code]).toEqual([404, "PLAN_NOT_FOUND"]);
    expect((await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "staff", packs: 1 } })).status).toBe(400);
    expect((await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: -1 } })).status).toBe(400);
    const none = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } });
    expect([none.status, none.body.error.code]).toEqual([409, "NO_SUBSCRIPTION"]);
    expect((await call(h, "POST", "/billing/cancel", { token: s.token })).body.error.code).toBe("NO_SUBSCRIPTION");
  });
});

describe("checkout, invoices and the PDF", () => {
  it("subscribes through the provider's checkout page: active, on the plan, the first invoice paid", async () => {
    const s = await canadian();
    const back = await subscribe(s, "team");
    expect(back).toBe("http://localhost:5173/settings/billing?checkout=success");
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "team" });
    const row = await sub(s.tenantId);
    expect(row).toMatchObject({ provider: "stripe", status: "active", interval: "month", quantity: 1, cancel_at_period_end: false });
    expect(row.provider_subscription_id).toMatch(/^sub_fake_/);
    expect(row.current_period_end.getTime()).toBeGreaterThan(Date.now() + 27 * 86_400_000);

    const sum = (await call(h, "GET", "/billing/subscription", { token: s.token })).body;
    expect(sum).toMatchObject({ status: "active", trialDaysLeft: null, onTrialPlan: false, plan: { code: "team" }, subscription: { status: "active", interval: "month", pendingPlan: null } });

    const inv = await call(h, "GET", "/billing/invoices", { token: s.token });
    expect(inv.body.data).toHaveLength(1);
    expect(inv.body.data[0]).toMatchObject({ status: "paid", currency: "CAD", amount: "79.00", subtotal: "79.00", tax: "0.00" });
    expect(inv.body.data[0].number).toMatch(/^SC-\d{6}$/);
    const pdf = await h.app.inject({ method: "GET", url: `/api/v1/billing/invoices/${inv.body.data[0].id}/pdf`, headers: { authorization: `Bearer ${s.token}` } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["content-disposition"]).toBe(`inline; filename="${inv.body.data[0].number}.pdf"`);
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");

    // Another salon's invoice is not there.
    const other = await canadian();
    expect((await call(h, "GET", `/billing/invoices/${inv.body.data[0].id}/pdf`, { token: other.token })).status).toBe(404);
    expect((await call(h, "GET", "/billing/invoices/not-a-uuid/pdf", { token: s.token })).status).toBe(400);

    const again = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "solo" } });
    expect([again.status, again.body.error.code]).toEqual([409, "HAS_SUBSCRIPTION"]);
    const audit = await q(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'billing.%' ORDER BY created_at`, [s.tenantId]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["billing.checkout_started", "billing.checkout_completed", "billing.subscription", "billing.invoice_paid"]));
  });

  it("cancelling at checkout changes nothing; a yearly plan bills ten months", async () => {
    const s = await canadian();
    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "solo", interval: "year" } });
    const path = new URL(co.body.url).pathname;
    const page = await h.app.inject({ method: "GET", url: path });
    expect(page.body).toContain("CA$390.00");
    const cancel = await h.app.inject({ method: "GET", url: `${path}/cancel` });
    expect(cancel.headers.location).toBe("http://localhost:5173/settings/billing?checkout=cancelled");
    expect(await tenant(s.tenantId)).toEqual({ status: "trial", plan: null });
    await subscribe(s, "solo", "year");
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "solo" });
    expect((await sub(s.tenantId)).interval).toBe("year");
    expect((await call(h, "GET", "/billing/invoices", { token: s.token })).body.data[0].amount).toBe("390.00");
  });

  it("refuses a plan smaller than what the salon has now", async () => {
    const s = await canadian();
    for (const name of ["A", "B"]) expect((await call(h, "POST", "/staff", { token: s.token, body: { name } })).status).toBe(201);
    const r = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "solo" } });
    expect([r.status, r.body.error.code]).toEqual([409, "PLAN_TOO_SMALL"]);
    expect(r.body.error.details.over).toEqual([{ metric: "staff", used: expect.any(Number), limit: 1 }]);
    // Team bills the extra staff instead.
    expect((await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "team" } })).status).toBe(200);
  });
});

describe("changing plan", () => {
  it("upgrades at once (prorated invoice), downgrades at the period's end, and undoes a waiting downgrade", async () => {
    const s = await canadian();
    await subscribe(s, "team");
    const up = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai" } });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ plan: { code: "pro_ai" }, subscription: { pendingPlan: null } });
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "pro_ai" });
    const invoices = (await call(h, "GET", "/billing/invoices", { token: s.token })).body.data;
    expect(invoices).toHaveLength(2);
    // The difference (199 − 79) for what is left of the month: a little under 120.
    expect(Number(invoices[0].amount)).toBeGreaterThan(110);
    expect(Number(invoices[0].amount)).toBeLessThanOrEqual(120);

    const same = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai" } });
    expect([same.status, same.body.error.code]).toEqual([409, "SAME_PLAN"]);

    const down = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } });
    expect(down.status).toBe(200);
    expect(down.body).toMatchObject({ plan: { code: "pro_ai" }, subscription: { pendingPlan: { code: "team" } } });
    // Undo it: back on Pro/AI, nothing waiting.
    const undo = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai" } });
    expect(undo.body.subscription.pendingPlan).toBeNull();
    await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } });
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "pro_ai" });

    // The period ends: Team from now, three invoices in all.
    const row = await sub(s.tenantId);
    expect((await renew(row.provider_subscription_id)).status).toBe(200);
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "team" });
    const after = await sub(s.tenantId);
    expect(after.pending_plan_id).toBeNull();
    expect(after.current_period_start.getTime()).toBe(row.current_period_end.getTime());
    expect((await call(h, "GET", "/billing/invoices", { token: s.token })).body.data[0].amount).toBe("79.00");
  });

  it("refuses a downgrade below usage with the numbers, and a yearly plan going monthly before it renews", async () => {
    const s = await canadian();
    await subscribe(s, "pro_ai", "year");
    for (const name of ["A", "B"]) await call(h, "POST", "/staff", { token: s.token, body: { name } });
    const r = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "solo", interval: "year" } });
    expect([r.status, r.body.error.code]).toEqual([409, "PLAN_TOO_SMALL"]);
    expect(r.body.error.details.over[0]).toMatchObject({ metric: "staff", limit: 1 });
    const m = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai", interval: "month" } });
    expect([m.status, m.body.error.code]).toEqual([409, "YEARLY_LOCKED"]);
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "pro_ai" });
  });

  it("monthly → yearly starts a yearly period at once", async () => {
    const s = await canadian();
    await subscribe(s, "solo");
    const r = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "solo", interval: "year" } });
    expect(r.status).toBe(200);
    expect(r.body.subscription.interval).toBe("year");
    const row = await sub(s.tenantId);
    expect(row.current_period_end.getTime() - row.current_period_start.getTime()).toBeGreaterThan(360 * 86_400_000);
    expect((await call(h, "GET", "/billing/invoices", { token: s.token })).body.data[0].amount).toBe("390.00");
  });
});

describe("cancel and resume", () => {
  it("cancels at the period's end (everything works until then), resumes, and when it ends the salon is read-only", async () => {
    const s = await canadian();
    await subscribe(s, "team");
    const c = await call(h, "POST", "/billing/cancel", { token: s.token });
    expect(c.status).toBe(200);
    expect(c.body.subscription.cancelAtPeriodEnd).toBe(true);
    expect((await call(h, "POST", "/billing/cancel", { token: s.token })).body.error.code).toBe("ALREADY_CANCELLING");
    expect((await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai" } })).body.error.code).toBe("CANCELLING");
    const r = await call(h, "POST", "/billing/resume", { token: s.token });
    expect(r.body.subscription.cancelAtPeriodEnd).toBe(false);
    expect((await call(h, "POST", "/billing/resume", { token: s.token })).body.error.code).toBe("NOT_CANCELLING");

    await call(h, "POST", "/billing/cancel", { token: s.token });
    const row = await sub(s.tenantId);
    await renew(row.provider_subscription_id);
    expect(await tenant(s.tenantId)).toEqual({ status: "read_only", plan: "team" });
    expect((await q(`SELECT restricted_reason FROM tenant_billing WHERE tenant_id = $1`, [s.tenantId]))[0].restricted_reason).toBe("cancelled");
    const sum = (await call(h, "GET", "/billing/subscription", { token: s.token })).body;
    expect(sum).toMatchObject({ status: "read_only", subscription: null, dunning: { restrictedReason: "cancelled", suspendsAt: null } });
    // Read-only: writes 402, billing still works, and subscribing again puts everything back.
    expect((await call(h, "POST", "/staff", { token: s.token, body: { name: "X" } })).body.error.code).toBe("TENANT_READ_ONLY");
    await subscribe(s, "solo");
    expect(await tenant(s.tenantId)).toEqual({ status: "active", plan: "solo" });
  });
});

describe("add-on packs", () => {
  it("are refused while the plan has none for sale (the seeded packs aren't priced yet)", async () => {
    const s = await canadian();
    const none = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "aiMinutes", packs: 1 } });
    expect(none.body.error.code).toBe("NO_SUBSCRIPTION");
    await subscribe(s, "pro_ai");
    const r = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "aiMinutes", packs: 1 } });
    expect([r.status, r.body.error.code]).toEqual([409, "PACK_NOT_FOR_SALE"]);
  });

  it("with a priced pack: billed on the subscription, and the allowance grows by the pack", async () => {
    const s = await canadian();
    // A plan of this test's own (its own currency, so no other test sees it).
    const code = `t_pack_${s.tenantId.slice(0, 8)}`;
    await q(
      `INSERT INTO plans (code, name, price_monthly, price_yearly, currency, limits, features, is_public)
       VALUES ($1, 'Pack test', 10, 100, 'XTS', '{"staff":null,"branches":null,"aiMinutes":100,"sms":10,"phoneNumbers":0}',
               '{"ai":true,"perLocation":false,"extra":{},"packs":{"sms":{"size":500,"price":5}}}', true)`,
      [code],
    );
    await q(`UPDATE tenants SET currency = 'XTS' WHERE id = $1`, [s.tenantId]);
    expect((await call(h, "GET", "/billing/plans", { token: s.token })).body.data.map((p: { code: string }) => p.code)).toEqual([code]);
    await subscribe(s, code);
    const r = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 2 } });
    expect(r.status).toBe(200);
    expect(r.body.addons).toEqual([{ metric: "sms", packs: 2 }]);
    expect(r.body.usage.find((u: { metric: string }) => u.metric === "sms")).toMatchObject({ included: 1010, hardLimit: 1010, packs: 2, packSize: 500 });
    const fake = h.app.get(BillingService).fakeFor("stripe")!;
    const row = await sub(s.tenantId);
    expect((await fake.sub(row.provider_subscription_id))!.addons).toEqual({ [`price_fake_${code}_sms_month`]: 2 });
    const off = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 0 } });
    expect(off.body.addons).toEqual([]);
  });
});
