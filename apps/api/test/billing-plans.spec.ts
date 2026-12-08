// Phase 16 (Dev A): the platform owner edits plans (BillingService.createPlan / updatePlan / adminPlans, called by Dev
// B's /admin/plans) and a salon's recurring amount per month (recurringMonthly, Dev B's MRR). A new price makes new
// provider prices (the fake stand-in's ids) for new checkouts; salons already paying keep theirs (grandfathered), also at
// renewal; limits apply to everyone at once without cutting anyone off; yearly follows 10 × monthly unless set by hand;
// every change is audited with before and after. The seeded plans are never edited here (other files rely on them):
// each test makes its own plan and takes it off sale at the end.
import { BillingService } from "../src/modules/billing/billing.service";
import { call, type Harness, openHarness, register } from "./support";

let h: Harness;
let svc: BillingService;
let admin: { userId: string };
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(BillingService);
  const r = await register(h, { timezone: "America/Toronto" });
  admin = { userId: r.body.user.id as string };
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const actor = () => ({ userId: admin.userId, ip: "203.0.113.7" });
let n = 0;
const code = () => `t${Date.now().toString(36)}${++n}`;
const canadian = async () => {
  const r = await register(h, { timezone: "America/Toronto" });
  return { token: r.token as string, tenantId: r.body.tenant.id as string };
};
async function subscribe(s: { token: string }, planCode: string, interval: "month" | "year" = "month") {
  const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode, interval } });
  expect(co.status).toBe(200);
  const path = new URL(co.body.url).pathname;
  const page = await h.app.inject({ method: "GET", url: path });
  expect((await h.app.inject({ method: "GET", url: `${path}/pay` })).statusCode).toBe(303);
  return page.body;
}
const sub = async (tenantId: string) => (await q(`SELECT * FROM subscriptions WHERE tenant_id = $1 AND status <> 'cancelled'`, [tenantId]))[0];
const offSale = (planId: string) => svc.updatePlan(planId, { active: false }, actor());

describe("createPlan", () => {
  it("makes a plan with provider prices for both intervals, yearly = 10 × monthly, audited; refuses a taken code and bad input", async () => {
    const c = code();
    const out = await svc.createPlan({ code: c, name: "Test Basic", currency: "CAD", monthlyPrice: 50, limits: { staff: 2, branches: 1 }, active: false }, actor());
    expect(out.plan).toMatchObject({ code: c, name: "Test Basic", priceMonthly: "50.00", priceYearly: "500.00", yearlyPriceSet: false, active: false, limits: { staff: 2, branches: 1 }, subscriptions: { total: 0, onCurrentPrice: 0, grandfathered: 0 }, priceHistory: [] });
    expect(out.newPrices.map((p) => `${p.provider}:${p.interval}:${p.amount}`).sort()).toEqual(["razorpay:month:50.00", "razorpay:year:500.00", "stripe:month:50.00", "stripe:year:500.00"]);
    expect(out.plan.providerPlanIds.stripe?.month).toMatch(new RegExp(`^price_fake_${c}_month_[0-9a-f]{10}$`));
    expect(out.plan.providerPlanIds.razorpay?.year).toMatch(new RegExp(`^plan_fake_${c}_year_[0-9a-f]{10}$`));
    const audit = await q(`SELECT tenant_id, user_id, action, entity, entity_id, diff, ip FROM audit_logs WHERE action = 'admin.plan.created' AND entity_id = $1`, [out.plan.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tenant_id: null, user_id: admin.userId, entity: "plan", ip: "203.0.113.7", diff: { plan: c, before: null, after: { priceMonthly: "50", priceYearly: "500" } } });
    expect((await svc.adminPlans()).map((p) => p.code)).toEqual(expect.arrayContaining(["solo", "team", "pro_ai", c]));
    // The add-on catalogue, for MRR: every add-on recurs with the subscription; a pack with no price isn't on sale.
    const all = Object.fromEntries((await svc.adminPlans()).map((p) => [p.code, p]));
    expect(all.team!.addOns).toEqual([{ metric: "staff", kind: "extra", packSize: null, monthlyPrice: "15.00", recurring: true }]);
    expect(all.pro_ai!.addOns).toEqual([
      { metric: "phoneNumbers", kind: "extra", packSize: null, monthlyPrice: "4.99", recurring: true },
      { metric: "aiMinutes", kind: "pack", packSize: 100, monthlyPrice: null, recurring: true },
      { metric: "sms", kind: "pack", packSize: 500, monthlyPrice: null, recurring: true },
      { metric: "whatsapp", kind: "pack", packSize: 1000, monthlyPrice: null, recurring: true },
    ]);
    expect(all.solo!.addOns).toEqual([]);

    await expect(svc.createPlan({ code: "solo", name: "Again", currency: "CAD", monthlyPrice: 1, limits: {} }, actor())).rejects.toMatchObject({ response: { code: "PLAN_CODE_TAKEN" } });
    await expect(svc.createPlan({ code: "Bad Code", name: "X", currency: "cad" as "CAD", monthlyPrice: -1, limits: {} }, actor())).rejects.toMatchObject({
      response: { code: "VALIDATION_ERROR", fields: { code: expect.any(Array), currency: expect.any(Array), monthlyPrice: expect.any(Array) } },
    });
    // An explicit yearly price is kept as set.
    const y = await svc.createPlan({ code: code(), name: "Test Yearly", currency: "CAD", monthlyPrice: 10, yearlyPrice: 99.5, limits: {}, active: false }, actor());
    expect(y.plan).toMatchObject({ priceYearly: "99.50", yearlyPriceSet: true });
  });
});

describe("updatePlan", () => {
  it("a new price is for new checkouts; a salon already paying keeps its price, also when it renews", async () => {
    const c = code();
    const { plan } = await svc.createPlan({ code: c, name: "Test Grand", currency: "CAD", monthlyPrice: 50, limits: { staff: 5 } }, actor());
    const early = await canadian();
    await subscribe(early, c);
    const before = await sub(early.tenantId);
    expect(before.provider_price_id).toBe(plan.providerPlanIds.stripe?.month);

    const out = await svc.updatePlan(plan.id, { monthlyPrice: 60 }, actor());
    // Monthly changed and yearly follows (500 → 600): new prices on both providers for both intervals.
    expect(out.newPrices.map((p) => `${p.provider}:${p.interval}:${p.amount}`).sort()).toEqual(["razorpay:month:60.00", "razorpay:year:600.00", "stripe:month:60.00", "stripe:year:600.00"]);
    expect(out.plan).toMatchObject({ priceMonthly: "60.00", priceYearly: "600.00", yearlyPriceSet: false, subscriptions: { total: 1, onCurrentPrice: 0, grandfathered: 1 } });
    expect(out.plan.providerPlanIds.stripe?.month).not.toBe(before.provider_price_id);
    expect(out.plan.priceHistory).toEqual(
      expect.arrayContaining([expect.objectContaining({ provider: "stripe", interval: "month", priceId: before.provider_price_id, amount: "50.00", currency: "CAD" })]),
    );
    expect(out.plan.priceHistory).toHaveLength(4);

    // The early salon still pays 50 and is told so; the plan shows its new price.
    const sum = await call(h, "GET", "/billing/subscription", { token: early.token });
    expect(sum.body.plan).toMatchObject({ code: c, priceMonthly: "60.00" });
    expect(sum.body.subscription.price).toEqual({ amount: "50.00", currency: "CAD", grandfathered: true });
    expect(await svc.recurringMonthly(early.tenantId)).toMatchObject({ currency: "CAD", interval: "month", plan: { code: c, amount: "50.00", grandfathered: true }, extras: [], total: "50.00" });
    // Its renewal charges the old price, and the subscription stays on its price and plan.
    expect((await call(h, "POST", `/dev/billing/subscriptions/${before.provider_subscription_id}/renew`, { body: { provider: "stripe", fail: false } })).status).toBe(200);
    const inv = await q(`SELECT amount::text FROM platform_invoices WHERE tenant_id = $1 ORDER BY issued_at DESC, created_at DESC LIMIT 1`, [early.tenantId]);
    expect(inv).toEqual([{ amount: "50.00" }]);
    expect(await sub(early.tenantId)).toMatchObject({ provider_price_id: before.provider_price_id, plan_id: plan.id });

    // A salon subscribing now pays 60, on the new price.
    const late = await canadian();
    expect(await subscribe(late, c)).toContain("CA$60.00");
    expect((await sub(late.tenantId)).provider_price_id).toBe(out.plan.providerPlanIds.stripe?.month);
    expect((await call(h, "GET", "/billing/subscription", { token: late.token })).body.subscription.price).toEqual({ amount: "60.00", currency: "CAD", grandfathered: false });
    expect((await svc.adminPlans()).find((p) => p.code === c)?.subscriptions).toEqual({ total: 2, onCurrentPrice: 1, grandfathered: 1 });

    // Audited with before and after.
    const audit = await q(`SELECT tenant_id, user_id, diff FROM audit_logs WHERE action = 'admin.plan.updated' AND entity_id = $1`, [plan.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tenant_id: null, user_id: admin.userId, diff: { plan: c, before: { priceMonthly: "50", priceYearly: "500" }, after: { priceMonthly: "60", priceYearly: "600" } } });
    expect(audit[0].diff.newPrices).toHaveLength(4);
    await offSale(plan.id);
  });

  it("yearly follows 10 × monthly until set by hand; null puts it back; a name-only change makes no new prices", async () => {
    const { plan } = await svc.createPlan({ code: code(), name: "Test Yearly", currency: "CAD", monthlyPrice: 50, limits: {}, active: false }, actor());
    const set = await svc.updatePlan(plan.id, { yearlyPrice: 450 }, actor());
    expect(set.plan).toMatchObject({ priceMonthly: "50.00", priceYearly: "450.00", yearlyPriceSet: true });
    expect(set.newPrices.map((p) => p.interval)).toEqual(["year", "year"]);
    const monthly = await svc.updatePlan(plan.id, { monthlyPrice: 70 }, actor());
    expect(monthly.plan).toMatchObject({ priceMonthly: "70.00", priceYearly: "450.00", yearlyPriceSet: true });
    expect(monthly.newPrices.map((p) => p.interval)).toEqual(["month", "month"]);
    const back = await svc.updatePlan(plan.id, { yearlyPrice: null }, actor());
    expect(back.plan).toMatchObject({ priceYearly: "700.00", yearlyPriceSet: false });
    const renamed = await svc.updatePlan(plan.id, { name: "Test Renamed", sort: 9 }, actor());
    expect(renamed).toMatchObject({ newPrices: [], plan: { name: "Test Renamed", sort: 9, priceMonthly: "70.00" } });
  });

  it("limits apply to every salon at once: one over a lowered limit keeps everything but can't add more", async () => {
    const c = code();
    const { plan } = await svc.createPlan({ code: c, name: "Test Limits", currency: "CAD", monthlyPrice: 20, limits: { staff: 3, branches: 1 } }, actor());
    const s = await canadian();
    await subscribe(s, c);
    for (const name of ["Ana", "Bea"]) expect((await call(h, "POST", "/staff", { token: s.token, body: { name } })).status).toBe(201);
    const used = (await call(h, "GET", "/billing/subscription", { token: s.token })).body.usage.find((u: { metric: string }) => u.metric === "staff").used as number;
    expect(used).toBeGreaterThanOrEqual(2);

    const out = await svc.updatePlan(plan.id, { limits: { staff: 1 } }, actor());
    // Merged: branches stay as they were.
    expect(out.plan.limits).toEqual({ staff: 1, branches: 1 });
    expect(out.newPrices).toEqual([]);
    // Nobody is cut off: the staff are all still active, and reads and other writes work.
    expect(await q(`SELECT count(*)::int AS n FROM staff WHERE tenant_id = $1 AND is_active`, [s.tenantId])).toEqual([{ n: used }]);
    expect((await call(h, "GET", "/staff", { token: s.token })).status).toBe(200);
    // Adding one more is refused with the plan's numbers.
    const more = await call(h, "POST", "/staff", { token: s.token, body: { name: "Cy" } });
    expect(more.status).toBe(403);
    expect(more.body.error).toMatchObject({ code: "LIMIT_REACHED", details: { metric: "staff", used, limit: 1 } });
    await offSale(plan.id);
  });

  it("an inactive plan isn't offered, but salons on it keep it; unknown plan 404; nothing to change 400", async () => {
    const c = code();
    const { plan } = await svc.createPlan({ code: c, name: "Test Off", currency: "CAD", monthlyPrice: 20, limits: {} }, actor());
    const s = await canadian();
    await subscribe(s, c);
    await offSale(plan.id);
    const other = await canadian();
    expect((await call(h, "GET", "/billing/plans", { token: other.token })).body.data.map((p: { code: string }) => p.code)).not.toContain(c);
    expect((await call(h, "POST", "/billing/checkout", { token: other.token, body: { planCode: c } })).body.error.code).toBe("PLAN_NOT_FOUND");
    expect((await call(h, "GET", "/billing/subscription", { token: s.token })).body).toMatchObject({ status: "active", plan: { code: c } });

    await expect(svc.updatePlan("00000000-0000-4000-8000-000000000000", { name: "Nope" }, actor())).rejects.toMatchObject({ response: { code: "PLAN_NOT_FOUND" } });
    await expect(svc.updatePlan(plan.id, {}, actor())).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
    await expect(svc.updatePlan(plan.id, { monthlyPrice: 1.234 }, actor())).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
  });
});

describe("recurringMonthly (MRR)", () => {
  it("plan price × quantity plus recurring extras; yearly counts as a twelfth; null without a subscription", async () => {
    const trial = await canadian();
    expect(await svc.recurringMonthly(trial.tenantId)).toBeNull();

    // Team: 3 staff included, extra staff billed at 15 each per month.
    const team = await canadian();
    await subscribe(team, "team");
    const used = (await call(h, "GET", "/billing/subscription", { token: team.token })).body.usage.find((u: { metric: string }) => u.metric === "staff").used as number;
    for (let i = used; i < 4; i++) expect((await call(h, "POST", "/staff", { token: team.token, body: { name: `Stylist ${i}` } })).status).toBe(201);
    expect(await svc.recurringMonthly(team.tenantId)).toEqual({
      currency: "CAD",
      interval: "month",
      plan: { code: "team", amount: "79.00", grandfathered: false },
      extras: [{ metric: "staff", quantity: 1, unitPrice: "15.00", monthly: "15.00", recurring: true }],
      total: "94.00",
    });

    const yearly = await canadian();
    await subscribe(yearly, "solo", "year");
    expect(await svc.recurringMonthly(yearly.tenantId)).toMatchObject({ interval: "year", plan: { code: "solo", amount: "32.50" }, total: "32.50" });
  });
});
