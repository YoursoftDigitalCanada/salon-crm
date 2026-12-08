// Phase 16 (Dev A): the platform's billing webhooks (POST /webhooks/stripe, /webhooks/razorpay): only events signed
// with the platform's secret, each applied once (a replay changes nothing), an older event never undoes a newer one,
// and an event is only ever applied to the salon whose customer it is (never by its metadata alone). Then the money
// states: a failed renewal (past due, full access), the retry that works, Razorpay's flow for an Indian salon.
import { BillingService } from "../src/modules/billing/billing.service";
import { razorpaySubEntity, signedRazorpayEvent, signedStripeEvent, stripeInvoiceObject, stripeSubObject } from "../src/modules/billing/fake";
import { call, type Harness, openHarness, register } from "./support";

let h: Harness;
let svc: BillingService;
const SECRET = BillingService.FAKE_SECRETS.stripe;
const RZP = BillingService.FAKE_SECRETS.razorpay;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(BillingService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const salon = async (timezone = "America/Toronto") => {
  const r = await register(h, { timezone });
  return { token: r.token as string, tenantId: r.body.tenant.id as string };
};
async function subscribe(s: { token: string }, planCode: string) {
  const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode } });
  expect(co.status).toBe(200);
  const pay = await h.app.inject({ method: "GET", url: `${new URL(co.body.url).pathname}/pay` });
  expect(pay.statusCode).toBe(303);
}
const hook = (provider: string, ev: { body: Buffer; headers: Record<string, string> }) =>
  h.app.inject({ method: "POST", url: `/api/v1/webhooks/${provider}`, headers: ev.headers, payload: ev.body });
const sub = async (tenantId: string) => (await q(`SELECT * FROM subscriptions WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1`, [tenantId]))[0];
const status = async (tenantId: string) => (await q(`SELECT status FROM tenants WHERE id = $1`, [tenantId]))[0].status as string;
const fakeSub = async (tenantId: string, provider: "stripe" | "razorpay" = "stripe") => (await svc.fakeFor(provider)!.sub((await sub(tenantId)).provider_subscription_id))!;

describe("signatures", () => {
  it("refuses unsigned, forged, tampered and stale-signed Stripe events (400 INVALID_SIGNATURE)", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const obj = stripeSubObject({ ...fs, status: "past_due" });
    const forged = signedStripeEvent("whsec_someoneElse1234", "customer.subscription.updated", obj);
    let r = await hook("stripe", forged);
    expect([r.statusCode, r.json().error.code]).toEqual([400, "INVALID_SIGNATURE"]);
    const good = signedStripeEvent(SECRET, "customer.subscription.updated", obj);
    r = await hook("stripe", { body: Buffer.from(good.body.toString().replace('"past_due"', '"active"')), headers: good.headers });
    expect(r.statusCode).toBe(400);
    r = await hook("stripe", { body: good.body, headers: { "content-type": "application/json" } });
    expect(r.statusCode).toBe(400);
    // Signed more than 5 minutes ago (Stripe's tolerance, as the agent repo uses).
    const t = Math.floor(Date.now() / 1000) - 600;
    const sig = good.headers["stripe-signature"]!.replace(/t=\d+/, `t=${t}`);
    r = await hook("stripe", { body: good.body, headers: { ...good.headers, "stripe-signature": sig } });
    expect(r.statusCode).toBe(400);
    expect(await status(s.tenantId)).toBe("active");
    expect((await h.app.inject({ method: "POST", url: "/api/v1/webhooks/razorpay", headers: { "content-type": "application/json" }, payload: "{}" })).statusCode).toBe(400);
  });

  it("acknowledges events it doesn't act on, and events for no salon it knows, without changing anything", async () => {
    const ignored = await hook("stripe", signedStripeEvent(SECRET, "customer.created", { id: "cus_x", object: "customer" }));
    expect(ignored.statusCode).toBe(200);
    expect(ignored.json()).toEqual({ received: true, handled: false });
    const stranger = await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", { id: "in_x", customer: "cus_nobody", total: 100, parent: { subscription_details: { subscription: "sub_nobody" } } }));
    expect(stranger.json()).toEqual({ received: true, handled: false });
  });
});

describe("replays, order and salons", () => {
  it("applies an event once: the same event again is a duplicate and changes nothing", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const ev = signedStripeEvent(SECRET, "invoice.payment_failed", stripeInvoiceObject(fs, 7900, "open", "team"), Math.floor(Date.now() / 1000) + 5, `evt_replay_${s.tenantId.slice(0, 8)}`);
    expect((await hook("stripe", ev)).json()).toMatchObject({ handled: true, outcome: "applied" });
    expect(await status(s.tenantId)).toBe("past_due");
    // Put it right by hand; the replay must not make it past due again.
    await q(`UPDATE tenants SET status = 'active' WHERE id = $1`, [s.tenantId]);
    const again = await hook("stripe", ev);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ received: true, handled: false, duplicate: true });
    expect(await status(s.tenantId)).toBe("active");
    expect((await q(`SELECT count(*)::int AS n FROM billing_events WHERE event_id = $1`, [`evt_replay_${s.tenantId.slice(0, 8)}`]))[0].n).toBe(1);
  });

  it("ignores a subscription event older than the newest one applied (stale), whatever order they come in", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const now = Math.floor(Date.now() / 1000);
    const newer = signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject({ ...fs, cancelAtPeriodEnd: true }), now + 60);
    const older = signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject({ ...fs, cancelAtPeriodEnd: false }), now + 30);
    expect((await hook("stripe", newer)).json().outcome).toBe("applied");
    expect((await hook("stripe", older)).json()).toMatchObject({ handled: false, outcome: "stale" });
    expect((await sub(s.tenantId)).cancel_at_period_end).toBe(true);
    const rows = await q(`SELECT outcome FROM billing_events WHERE tenant_id = $1 AND type = 'customer.subscription.updated' ORDER BY event_created`, [s.tenantId]);
    expect(rows.map((r) => r.outcome).slice(-2)).toEqual(["stale", "applied"]);
    // A payment failure reported after the same invoice was paid changes nothing either.
    const inv = stripeInvoiceObject(fs, 7900, "paid", "team");
    await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", inv, now + 90));
    const late = await hook("stripe", signedStripeEvent(SECRET, "invoice.payment_failed", { ...inv, status: "open" }, now + 80));
    expect(late.json().outcome).toBe("stale");
    expect(await status(s.tenantId)).toBe("active");
  });

  it("never applies an event to another salon: the customer decides, a metadata salon that differs is refused", async () => {
    const a = await salon();
    const b = await salon();
    await subscribe(a, "team");
    await subscribe(b, "solo");
    const fa = await fakeSub(a.tenantId);
    const fb = await fakeSub(b.tenantId);
    // A's customer and subscription, claiming to be B's.
    const r = await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.deleted", stripeSubObject({ ...fa, tenantId: b.tenantId, status: "cancelled" })));
    // Review item 19 (changed): acknowledged 200 and logged, never applied (was 400, which the provider retries for days).
    expect([r.statusCode, r.json()]).toEqual([200, { received: true, handled: false, reason: "TENANT_MISMATCH" }]);
    // B's subscription id under A's customer: A is the salon (by its customer), and B's subscription isn't A's.
    const mixed = await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.deleted", stripeSubObject({ ...fb, customerId: fa.customerId, tenantId: a.tenantId, status: "cancelled" })));
    expect(mixed.json()).toMatchObject({ handled: false, outcome: "ignored" });
    expect([await status(a.tenantId), await status(b.tenantId)]).toEqual(["active", "active"]);
    expect((await sub(b.tenantId)).status).toBe("active");
    // A salon that started a checkout (so has a customer) but has no subscription: B's subscription id under its
    // customer is still not taken over (and doesn't fail, which the provider would retry for ever).
    const c = await salon();
    expect((await call(h, "POST", "/billing/checkout", { token: c.token, body: { planCode: "solo" } })).status).toBe(200);
    const cust = (await q(`SELECT provider_customer_id FROM tenant_billing WHERE tenant_id = $1`, [c.tenantId]))[0].provider_customer_id;
    const taken = await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject({ ...fb, customerId: cust, tenantId: c.tenantId })));
    expect(taken.json()).toMatchObject({ handled: false, outcome: "ignored" });
    expect(await status(c.tenantId)).toBe("trial");
    expect(await q(`SELECT id FROM subscriptions WHERE tenant_id = $1`, [c.tenantId])).toEqual([]);
  });
});

describe("dunning starts with the provider", () => {
  it("a failed renewal: past due with full access; the retry that works puts it back to active", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const r = await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: { fail: true } });
    expect(r.status).toBe(200);
    expect(await status(s.tenantId)).toBe("past_due");
    expect((await sub(s.tenantId)).status).toBe("past_due");
    const sum = (await call(h, "GET", "/billing/subscription", { token: s.token })).body;
    expect(sum.dunning.pastDueSince).toBeTruthy();
    expect(Date.parse(sum.dunning.readOnlyAt) - Date.parse(sum.dunning.pastDueSince)).toBe(7 * 86_400_000);
    // Full access while past due.
    expect((await call(h, "POST", "/staff", { token: s.token, body: { name: "Works" } })).status).toBe(201);
    expect((await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai" } })).body.error.code).toBe("PAST_DUE");
    const invoices = (await call(h, "GET", "/billing/invoices", { token: s.token })).body.data;
    expect(invoices[0].status).toBe("open");

    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/pay`, { body: {} });
    expect(await status(s.tenantId)).toBe("active");
    const tb = (await q(`SELECT past_due_since, restored_at FROM tenant_billing WHERE tenant_id = $1`, [s.tenantId]))[0];
    expect(tb.past_due_since).toBeNull();
    expect(tb.restored_at).toBeTruthy();
  });

  it("a paid invoice brings back a salon billing made read-only or suspended, but never one the platform suspended", async () => {
    const s = await salon();
    await subscribe(s, "solo");
    const fs = await fakeSub(s.tenantId);
    await q(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [s.tenantId]);
    await q(`UPDATE tenant_billing SET restricted_since = now(), restricted_reason = 'payment_failed', suspended_since = now() WHERE tenant_id = $1`, [s.tenantId]);
    await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", stripeInvoiceObject(fs, 3900, "paid", "solo"), Math.floor(Date.now() / 1000) + 10));
    expect(await status(s.tenantId)).toBe("active");

    await svc.setStatus(s.tenantId, { status: "suspended", reason: "abuse report" }, { userId: (await q(`SELECT user_id FROM memberships WHERE tenant_id = $1`, [s.tenantId]))[0].user_id, ip: null });
    await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", stripeInvoiceObject(fs, 3900, "paid", "solo"), Math.floor(Date.now() / 1000) + 20));
    expect(await status(s.tenantId)).toBe("suspended");
  });
});

describe("Razorpay (India)", () => {
  it("an Indian salon subscribes through Razorpay; a downgrade waits for the cycle's end; a cancellation can't be taken back", async () => {
    const s = await salon("Asia/Kolkata");
    expect((await call(h, "GET", "/billing/subscription", { token: s.token })).body.provider).toBe("razorpay");
    // No INR plans yet: the CAD ones (to be confirmed per market).
    expect((await call(h, "GET", "/billing/plans", { token: s.token })).body.data.every((p: { currency: string }) => p.currency === "CAD")).toBe(true);
    await subscribe(s, "pro_ai");
    const row = await sub(s.tenantId);
    expect(row).toMatchObject({ provider: "razorpay", status: "active", provider_price_id: "plan_fake_pro_ai_month" });
    expect((await q(`SELECT provider, provider_customer_id FROM tenant_billing WHERE tenant_id = $1`, [s.tenantId]))[0]).toMatchObject({ provider: "razorpay", provider_customer_id: expect.stringMatching(/^cust_fake_/) });
    expect((await q(`SELECT status, plan_id IS NOT NULL AS has_plan FROM tenants WHERE id = $1`, [s.tenantId]))[0]).toEqual({ status: "active", has_plan: true });
    expect((await call(h, "GET", "/billing/invoices", { token: s.token })).body.data).toHaveLength(1);

    const down = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } });
    expect(down.body).toMatchObject({ plan: { code: "pro_ai" }, subscription: { pendingPlan: { code: "team" } } });
    const fs = await fakeSub(s.tenantId, "razorpay");
    expect(fs.scheduled).toMatchObject({ planCode: "team" });
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: { provider: "razorpay" } });
    expect((await call(h, "GET", "/billing/subscription", { token: s.token })).body).toMatchObject({ plan: { code: "team" }, subscription: { pendingPlan: null } });

    expect((await call(h, "POST", "/billing/cancel", { token: s.token })).status).toBe(200);
    const resume = await call(h, "POST", "/billing/resume", { token: s.token });
    expect([resume.status, resume.body.error.code]).toEqual([409, "PROVIDER_UNSUPPORTED"]);
  });

  it("checks Razorpay's signature (hex HMAC of the body) and dedupes by X-Razorpay-Event-Id", async () => {
    const s = await salon("Asia/Kolkata");
    await subscribe(s, "solo");
    const fs = await fakeSub(s.tenantId, "razorpay");
    const ev = signedRazorpayEvent(RZP, "subscription.halted", { subscription: { entity: razorpaySubEntity(fs, "halted") }, payment: { entity: { id: "pay_x", amount: 3900, currency: "CAD" } } }, Math.floor(Date.now() / 1000) + 5, `evt_rzp_${s.tenantId.slice(0, 8)}`);
    const forged = signedRazorpayEvent("not-the-secret-123", "subscription.halted", { subscription: { entity: razorpaySubEntity(fs, "halted") } });
    expect((await hook("razorpay", forged)).statusCode).toBe(400);
    expect((await hook("razorpay", ev)).json()).toMatchObject({ handled: true });
    expect(await status(s.tenantId)).toBe("past_due");
    expect((await hook("razorpay", ev)).json()).toMatchObject({ duplicate: true });
  });
});
