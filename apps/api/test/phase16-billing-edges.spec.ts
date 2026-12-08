// QA, Phase 16 (Dev A's SaaS billing): edge cases on top of billing*.spec.ts. Everything runs on the local stand-in
// (BILLING_MODE=fake), whose events are signed in the providers' real formats; some events here are made by hand
// (signed with the platform's fake secrets) to play the providers' timing: out of order, twice, at once, forged.
//   webhooks:     signatures (stale, tampered, missing, malformed), replays (also concurrent), out-of-order events,
//                 other salons' ids, unknown types, every Razorpay event handled.
//   state:        admin suspension vs paid invoices, cancel/resume, downgrade then upgrade, year→month, two checkouts.
//   enforcement:  read-only / suspended on every route of the app, public booking, the limits at the boundary and racing.
//   plan editing: concurrent edits, grandfathered prices through add-ons and renewals, yearly auto/manual, bad input.
//   money:        invoice totals, tax, minor units, the PDF; access: non-owners, another salon, live mode's /dev routes.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHmac, randomUUID } from "node:crypto";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { ModulesContainer, Reflector } from "@nestjs/core";
import { withTenant } from "@salon/db";
import { IS_PUBLIC } from "@salon/server-kit";
import { BILLING_ACCESS, USER_ONLY } from "../src/common/auth-context";
import { BillingService } from "../src/modules/billing/billing.service";
import { type FakeSub, razorpaySubEntity, signedRazorpayEvent, signedStripeEvent, stripeInvoiceObject, stripeSubObject } from "../src/modules/billing/fake";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { PublicService } from "../src/modules/public/public.service";
import { call, type Harness, joinAs, openHarness, register, testEnv } from "./support";

let h: Harness;
let svc: BillingService;
const SECRET = BillingService.FAKE_SECRETS.stripe;
const RZP = BillingService.FAKE_SECRETS.razorpay;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(BillingService);
});
afterAll(() => h.close());

const DAY = 86_400;
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const nowSec = () => Math.floor(Date.now() / 1000);
let seq = 0;
const uid = (tag: string) => `${tag}_qa16a_${Date.now().toString(36)}${++seq}`;

type Salon = { token: string; cookie: string; tenantId: string; userId: string; email: string };
async function salon(timezone = "America/Toronto"): Promise<Salon> {
  const r = await register(h, { timezone });
  expect(r.status).toBe(201);
  return { token: r.token, cookie: r.cookie, tenantId: r.body.tenant.id as string, userId: r.body.user.id as string, email: r.email };
}
const dropCache = async (tenantId: string) => {
  const keys = await h.redis.keys(`mc:${tenantId}:*`);
  if (keys.length) await h.redis.del(...keys);
};
async function setTenantStatus(tenantId: string, status: string, reason: string | null = null) {
  await q(`UPDATE tenants SET status = $2 WHERE id = $1`, [tenantId, status]);
  if (reason)
    await q(
      `INSERT INTO tenant_billing (tenant_id, restricted_since, restricted_reason, updated_at) VALUES ($1, now(), $2, now())
       ON CONFLICT (tenant_id) DO UPDATE SET restricted_since = now(), restricted_reason = $2`,
      [tenantId, reason],
    );
  await dropCache(tenantId);
}
const status = async (tenantId: string) => (await q(`SELECT status FROM tenants WHERE id = $1`, [tenantId]))[0].status as string;
const tenantPlan = async (tenantId: string) => (await q(`SELECT p.code FROM tenants t LEFT JOIN plans p ON p.id = t.plan_id WHERE t.id = $1`, [tenantId]))[0].code as string | null;
const liveSub = async (tenantId: string) => (await q(`SELECT * FROM subscriptions WHERE tenant_id = $1 AND status <> 'cancelled'`, [tenantId]))[0];
const allSubs = async (tenantId: string) => q(`SELECT * FROM subscriptions WHERE tenant_id = $1 ORDER BY created_at`, [tenantId]);
const tb = async (tenantId: string) => (await q(`SELECT * FROM tenant_billing WHERE tenant_id = $1`, [tenantId]))[0];
const invoices = async (s: Salon) => (await call(h, "GET", "/billing/invoices", { token: s.token })).body.data as any[];

/** POST /billing/checkout: the stand-in's checkout page path (the provider's customer now exists for the salon). */
async function startCheckout(s: Salon, planCode: string, interval: "month" | "year" = "month") {
  const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode, interval } });
  expect([co.status, co.body?.error?.code]).toEqual([200, undefined]);
  return new URL(co.body.url).pathname;
}
async function pay(path: string) {
  const r = await h.app.inject({ method: "GET", url: `${path}/pay` });
  expect(r.statusCode).toBe(303);
}
async function subscribe(s: Salon, planCode: string, interval: "month" | "year" = "month") {
  await pay(await startCheckout(s, planCode, interval));
}
const customerOf = async (tenantId: string) => (await tb(tenantId)).provider_customer_id as string;
async function fakeSubOf(tenantId: string, provider: "stripe" | "razorpay" = "stripe"): Promise<FakeSub> {
  const row = await liveSub(tenantId);
  return (await svc.fakeFor(provider)!.sub(row.provider_subscription_id))!;
}
/** A subscription the provider "made" (for events built by hand). */
function makeSub(o: { customerId: string; tenantId: string; planCode?: string; provider?: "stripe" | "razorpay" } & Partial<FakeSub>): FakeSub {
  const start = nowSec();
  const { customerId, tenantId, planCode = "team", provider = "stripe", ...rest } = o;
  return {
    id: uid("sub"),
    provider,
    customerId,
    tenantId,
    planCode,
    interval: "month",
    priceId: provider === "stripe" ? `price_fake_${planCode}_month` : `plan_fake_${planCode}_month`,
    quantity: 1,
    amount: 7900,
    currency: "CAD",
    addons: {},
    periodStart: start,
    periodEnd: start + 30 * DAY,
    cancelAtPeriodEnd: false,
    status: "active",
    scheduled: null,
    ...rest,
  };
}
const hook = (provider: string, ev: { body: Buffer | string; headers: Record<string, string> }) =>
  h.app.inject({ method: "POST", url: `/api/v1/webhooks/${provider}`, headers: ev.headers, payload: ev.body });
const stripe = (type: string, object: Record<string, unknown>, created = nowSec(), id?: string) => signedStripeEvent(SECRET, type, object, created, id);
const rzp = (event: string, payload: Record<string, unknown>, created = nowSec(), id?: string) => signedRazorpayEvent(RZP, event, payload, created, id);
/** Stripe's signature header for a payload at a given signing time (t), as Stripe computes it. */
const stripeSig = (payload: string, t: number, secret: string = SECRET) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex")}`;
const usageOf = async (s: Salon, metric: string) => ((await call(h, "GET", "/billing/subscription", { token: s.token })).body.usage as any[]).find((u) => u.metric === metric);
/** A plan of the test's own, not on sale (USD: since review item 18 a plan is CAD, USD or INR). */
async function ownPlan(limits: Record<string, number | null>, features: Record<string, unknown> = {}) {
  const code = uid("p").toLowerCase().slice(0, 40);
  await q(`INSERT INTO plans (code, name, price_monthly, price_yearly, currency, limits, features, is_public) VALUES ($1, 'QA plan', 10, 100, 'USD', $2, $3, false)`, [
    code,
    JSON.stringify(limits),
    JSON.stringify({ ai: false, perLocation: false, extra: {}, packs: {}, ...features }),
  ]);
  return code;
}
const putOnPlan = (tenantId: string, code: string) => q(`UPDATE tenants SET plan_id = (SELECT id FROM plans WHERE code = $2) WHERE id = $1`, [tenantId, code]);
const actor = (userId: string) => ({ userId, ip: "198.51.100.16" });

/* =================================================================================================== webhooks */

describe("webhook signatures", () => {
  it("Stripe: a correctly signed event older than 5 minutes is refused; 4 minutes is fine", async () => {
    const payload = JSON.stringify({ id: uid("evt"), object: "event", type: "customer.created", created: nowSec(), data: { object: { id: "cus_x", object: "customer" } } });
    const old = await hook("stripe", { body: payload, headers: { "content-type": "application/json", "stripe-signature": stripeSig(payload, nowSec() - 301) } });
    expect([old.statusCode, old.json().error.code]).toEqual([400, "INVALID_SIGNATURE"]);
    const recent = await hook("stripe", { body: payload, headers: { "content-type": "application/json", "stripe-signature": stripeSig(payload, nowSec() - 240) } });
    expect([recent.statusCode, recent.json()]).toEqual([200, { received: true, handled: false }]);
  });

  it("Stripe: missing, empty, v0-only, garbage and wrong-secret headers, and a body changed by one byte, are all 400", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    const good = stripe("customer.subscription.deleted", stripeSubObject({ ...fs, status: "cancelled" }));
    const payload = good.body.toString();
    const t = nowSec();
    const v1 = createHmac("sha256", SECRET).update(`${t}.${payload}`).digest("hex");
    const cases: Record<string, string | undefined> = {
      missing: undefined,
      empty: "",
      v0only: `t=${t},v0=${v1}`,
      noTime: `v1=${v1}`,
      garbage: "t=abc,v1=zz",
      wrongSecret: stripeSig(payload, t, "whsec_notThePlatforms0000"),
    };
    for (const [name, sig] of Object.entries(cases)) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (sig !== undefined) headers["stripe-signature"] = sig;
      const r = await hook("stripe", { body: payload, headers });
      expect([name, r.statusCode]).toEqual([name, 400]);
    }
    // One byte more (a trailing newline, a space in the JSON) breaks it.
    for (const body of [`${payload}\n`, payload.replace('"object":"event"', '"object": "event"')]) {
      expect((await hook("stripe", { body, headers: good.headers })).statusCode).toBe(400);
    }
    // An empty body, even "signed".
    expect((await hook("stripe", { body: "", headers: { "content-type": "application/json", "stripe-signature": stripeSig("", t) } })).statusCode).toBe(400);
    // Nothing happened to the salon.
    expect(await status(s.tenantId)).toBe("active");
    expect((await liveSub(s.tenantId)).status).toBe("active");
    // Secret rotation: Stripe sends one v1 per secret; one that matches is enough.
    const two = await hook("stripe", { body: payload, headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${"0".repeat(64)},v1=${v1}` } });
    expect(two.statusCode).toBe(200);
    expect(await status(s.tenantId)).toBe("read_only");
  });

  it("Stripe and Razorpay: a correctly signed body that isn't JSON is 400, never 500", async () => {
    const t = nowSec();
    const bad = "{not json";
    expect((await hook("stripe", { body: bad, headers: { "content-type": "application/json", "stripe-signature": stripeSig(bad, t) } })).statusCode).toBe(400);
    const sig = createHmac("sha256", RZP).update(bad).digest("hex");
    expect((await hook("razorpay", { body: bad, headers: { "content-type": "application/json", "x-razorpay-signature": sig } })).statusCode).toBe(400);
  });

  it("probe: a correctly signed Stripe event with no data object is answered without a 500", async () => {
    const payload = JSON.stringify({ id: uid("evt"), object: "event", type: "invoice.paid", created: nowSec() });
    const r = await hook("stripe", { body: payload, headers: { "content-type": "application/json", "stripe-signature": stripeSig(payload, nowSec()) } });
    expect(r.statusCode).toBeLessThan(500);
  });

  it("Razorpay: missing, upper-case, wrong-secret and tampered signatures are 400; an unknown provider path is 404", async () => {
    const ev = rzp("subscription.charged", { subscription: { entity: { id: "sub_nobody", notes: {} } } });
    const body = ev.body.toString();
    const sig = ev.headers["x-razorpay-signature"]!;
    const variants: [string, Record<string, string>, string][] = [
      ["missing", { "content-type": "application/json" }, body],
      ["upper", { "content-type": "application/json", "x-razorpay-signature": sig.toUpperCase() }, body],
      ["wrongSecret", { "content-type": "application/json", "x-razorpay-signature": createHmac("sha256", "someone-else-secret").update(body).digest("hex") }, body],
      ["tampered", ev.headers, body.replace("sub_nobody", "sub_nobodx")],
      ["truncated", { "content-type": "application/json", "x-razorpay-signature": sig.slice(0, 32) }, body],
    ];
    for (const [name, headers, b] of variants) expect([name, (await hook("razorpay", { body: b, headers })).statusCode]).toEqual([name, 400]);
    expect((await hook("paypal", ev)).statusCode).toBe(404);
  });
});

describe("webhook replays", () => {
  it("the same Stripe event five times at once: applied once, the rest are duplicates; one invoice", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    const before = (await invoices(s)).length;
    const ev = stripe("invoice.payment_failed", stripeInvoiceObject(fs, 7900, "open", "team"), nowSec() + 5, uid("evt"));
    const rs = await Promise.all(Array.from({ length: 5 }, () => hook("stripe", ev)));
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const bodies = rs.map((r) => r.json());
    expect(bodies.filter((b) => b.outcome === "applied")).toHaveLength(1);
    expect(bodies.filter((b) => b.duplicate === true)).toHaveLength(4);
    expect(await status(s.tenantId)).toBe("past_due");
    expect(await invoices(s)).toHaveLength(before + 1);
    expect((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'billing.invoice_failed'`, [s.tenantId]))[0].n).toBe(1);
  });

  it("Razorpay: the same event id at once is applied once; without the event-id header the replay is still caught", async () => {
    const s = await salon("Asia/Kolkata");
    await subscribe(s, "solo");
    const fs = await fakeSubOf(s.tenantId, "razorpay");
    const payload = { subscription: { entity: razorpaySubEntity(fs) }, payment: { entity: { id: uid("pay"), invoice_id: uid("inv"), amount: 3900, currency: "CAD", status: "captured" } } };
    const ev = rzp("subscription.charged", payload, nowSec() + 5, uid("evt"));
    const before = (await invoices(s)).length;
    const rs = (await Promise.all([hook("razorpay", ev), hook("razorpay", ev), hook("razorpay", ev)])).map((r) => r.json());
    expect(rs.filter((b) => b.duplicate)).toHaveLength(2);
    expect(await invoices(s)).toHaveLength(before + 1);
    // No X-Razorpay-Event-Id: the id is made from the event's own fields, so the same body twice is one event.
    const noId = rzp("subscription.charged", { ...payload, payment: { entity: { ...payload.payment.entity, id: uid("pay"), invoice_id: uid("inv") } } }, nowSec() + 6);
    const headers = { ...noId.headers };
    delete (headers as Record<string, string>)["x-razorpay-event-id"];
    expect((await hook("razorpay", { body: noId.body, headers })).json()).toMatchObject({ handled: true });
    expect((await hook("razorpay", { body: noId.body, headers })).json()).toMatchObject({ duplicate: true });
    expect(await invoices(s)).toHaveLength(before + 2);
  });
});

describe("webhooks out of order", () => {
  it("updated before created: the older created is stale and doesn't undo the update", async () => {
    const s = await salon();
    await startCheckout(s, "team");
    const fs = makeSub({ customerId: await customerOf(s.tenantId), tenantId: s.tenantId });
    const t = nowSec();
    expect((await hook("stripe", stripe("customer.subscription.updated", stripeSubObject({ ...fs, cancelAtPeriodEnd: true }), t + 20))).json().outcome).toBe("applied");
    expect((await hook("stripe", stripe("customer.subscription.created", stripeSubObject(fs), t + 10))).json().outcome).toBe("stale");
    expect(await liveSub(s.tenantId)).toMatchObject({ status: "active", cancel_at_period_end: true });
    expect([await status(s.tenantId), await tenantPlan(s.tenantId)]).toEqual(["active", "team"]);
  });

  it("invoice.paid before checkout.session.completed and the subscription: the payment makes the row, the salon is active at once and stays so", async () => {
    const s = await salon();
    await startCheckout(s, "team");
    const fs = makeSub({ customerId: await customerOf(s.tenantId), tenantId: s.tenantId });
    const t = nowSec();
    expect((await hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team"), t + 1))).statusCode).toBe(200);
    // Review item A: the paid invoice makes (or finds) the subscription row; paying makes the salon active straight away.
    expect(await status(s.tenantId)).toBe("active");
    expect((await allSubs(s.tenantId)).map((r) => [r.provider_subscription_id, r.status])).toEqual([[fs.id, "active"]]);
    const completed = { id: uid("cs"), object: "checkout.session", mode: "subscription", status: "complete", customer: fs.customerId, subscription: fs.id, client_reference_id: s.tenantId, metadata: { tenantId: s.tenantId, plan: "team", interval: "month" } };
    expect((await hook("stripe", stripe("checkout.session.completed", completed, t + 2))).statusCode).toBe(200);
    expect((await hook("stripe", stripe("customer.subscription.created", stripeSubObject(fs), t + 3))).statusCode).toBe(200);
    expect([await status(s.tenantId), await tenantPlan(s.tenantId)]).toEqual(["active", "team"]);
    expect(await allSubs(s.tenantId)).toHaveLength(1);
    const inv = await invoices(s);
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ status: "paid", amount: "79.00" });
  });

  it("the subscription before checkout.session.completed: one row, active", async () => {
    const s = await salon();
    await startCheckout(s, "solo");
    const fs = makeSub({ customerId: await customerOf(s.tenantId), tenantId: s.tenantId, planCode: "solo", amount: 3900 });
    const t = nowSec();
    await hook("stripe", stripe("customer.subscription.created", stripeSubObject(fs), t + 1));
    const completed = { id: uid("cs"), object: "checkout.session", mode: "subscription", customer: fs.customerId, subscription: fs.id, metadata: { tenantId: s.tenantId } };
    expect((await hook("stripe", stripe("checkout.session.completed", completed, t + 2))).json()).toMatchObject({ handled: true });
    expect(await allSubs(s.tenantId)).toHaveLength(1);
    expect([await status(s.tenantId), await tenantPlan(s.tenantId), (await liveSub(s.tenantId)).status]).toEqual(["active", "solo", "active"]);
  });

  it("checkout.session.completed and customer.subscription.created arriving at the same moment still leave the salon active", async () => {
    // Stripe sends both within milliseconds and doesn't wait for one before the other. Several salons, to give the
    // race a chance to show.
    const results: string[] = [];
    for (let i = 0; i < 6; i++) {
      const s = await salon();
      await startCheckout(s, "team");
      const fs = makeSub({ customerId: await customerOf(s.tenantId), tenantId: s.tenantId });
      const t = nowSec();
      const completed = { id: uid("cs"), object: "checkout.session", mode: "subscription", customer: fs.customerId, subscription: fs.id, metadata: { tenantId: s.tenantId } };
      const evs = [stripe("checkout.session.completed", completed, t), stripe("customer.subscription.created", stripeSubObject(fs), t)];
      const rs = await Promise.all((i % 2 ? evs.reverse() : evs).map((e) => hook("stripe", e)));
      expect(rs.map((r) => r.statusCode)).toEqual([200, 200]);
      results.push(`${await status(s.tenantId)}/${(await liveSub(s.tenantId))?.status ?? "none"}`);
    }
    expect(results).toEqual(Array(6).fill("active/active"));
  });

  it("a payment failure older than a paid invoice of the same period changes nothing; a newer one makes it past due; paying it restores", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    const t = nowSec();
    // Two invoices for the same period: the second was paid (t+20); the first's failure is reported late (t+10).
    await hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team"), t + 20));
    const late = await hook("stripe", stripe("invoice.payment_failed", stripeInvoiceObject(fs, 7900, "open", "team"), t + 10));
    expect(late.statusCode).toBe(200);
    expect(await status(s.tenantId)).toBe("active");
    expect((await tb(s.tenantId)).past_due_since).toBeNull();
    // A newer failure: past due; then the same invoice paid: active again, one row for it, paid.
    const inv = stripeInvoiceObject(fs, 7900, "open", "team");
    await hook("stripe", stripe("invoice.payment_failed", inv, t + 30));
    expect(await status(s.tenantId)).toBe("past_due");
    await hook("stripe", stripe("invoice.paid", { ...inv, status: "paid", amount_paid: 7900 }, t + 40));
    expect(await status(s.tenantId)).toBe("active");
    const rows = await q(`SELECT status, paid_at FROM platform_invoices WHERE tenant_id = $1 AND provider_invoice_id = $2`, [s.tenantId, inv.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("paid");
    // Its failure reported again afterwards: stale.
    expect((await hook("stripe", stripe("invoice.payment_failed", inv, t + 50))).json().outcome).toBe("stale");
    expect(await status(s.tenantId)).toBe("active");
  });

  it("deleted, then a late update or a late paid invoice for it: the salon stays read-only and the subscription ended", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    const t = nowSec();
    await hook("stripe", stripe("customer.subscription.deleted", stripeSubObject({ ...fs, status: "cancelled" }), t + 60));
    expect(await status(s.tenantId)).toBe("read_only");
    expect((await hook("stripe", stripe("customer.subscription.updated", stripeSubObject(fs), t + 30))).json().outcome).toBe("stale");
    await hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team"), t + 70));
    await hook("stripe", stripe("invoice.payment_failed", stripeInvoiceObject(fs, 7900, "open", "team"), t + 80));
    expect(await status(s.tenantId)).toBe("read_only");
    expect((await tb(s.tenantId))).toMatchObject({ restricted_reason: "cancelled", past_due_since: null });
    expect(await liveSub(s.tenantId)).toBeUndefined();
  });
});

describe("webhooks and salons", () => {
  it("forged metadata: another salon's id on an event for this customer is 200 handled:false TENANT_MISMATCH, on every event kind; neither salon changes", async () => {
    const a = await salon();
    const b = await salon();
    await subscribe(a, "team");
    await subscribe(b, "team");
    const fa = await fakeSubOf(a.tenantId);
    const forgedSub = stripeSubObject({ ...fa, tenantId: b.tenantId, status: "cancelled" });
    const forgedInv = stripeInvoiceObject({ ...fa, tenantId: b.tenantId }, 7900, "open", "team");
    const forgedCo = { id: uid("cs"), object: "checkout.session", mode: "subscription", customer: fa.customerId, subscription: fa.id, metadata: { tenantId: b.tenantId } };
    const snap = async (id: string) => ({
      status: await status(id),
      subs: (await allSubs(id)).map((r) => [r.provider_subscription_id, r.status, r.cancel_at_period_end, r.last_event_at?.toISOString()]),
      invoices: (await q(`SELECT provider_invoice_id, status FROM platform_invoices WHERE tenant_id = $1 ORDER BY provider_invoice_id`, [id])),
      tb: (({ past_due_since, restricted_since, restricted_reason, suspended_since }) => ({ past_due_since, restricted_since, restricted_reason, suspended_since }))(await tb(id)),
    });
    const before = [await snap(a.tenantId), await snap(b.tenantId)];
    for (const [type, obj] of [
      ["customer.subscription.deleted", forgedSub],
      ["invoice.payment_failed", forgedInv],
      ["checkout.session.completed", forgedCo],
    ] as const) {
      const r = await hook("stripe", stripe(type, obj as Record<string, unknown>));
      // Review item 19: answered 200 (so the provider stops retrying), nothing applied.
      expect([type, r.statusCode, r.json()]).toEqual([type, 200, { received: true, handled: false, reason: "TENANT_MISMATCH" }]);
    }
    const rz = await hook("razorpay", rzp("subscription.cancelled", { subscription: { entity: razorpaySubEntity({ ...fa, provider: "razorpay", tenantId: b.tenantId }) } }));
    // A Stripe customer id isn't a Razorpay one: no salon at all (acknowledged, nothing applied).
    expect(rz.json()).toEqual({ received: true, handled: false });
    expect([await status(a.tenantId), await status(b.tenantId)]).toEqual(["active", "active"]);
    expect([await snap(a.tenantId), await snap(b.tenantId)]).toEqual(before);
    expect((await fakeSubOf(a.tenantId)).status).toBe("active");
  });

  it("checkout.session.completed naming another salon's subscription id under this salon's customer: ignored, no row", async () => {
    const a = await salon();
    const b = await salon();
    await subscribe(b, "solo");
    const fb = await fakeSubOf(b.tenantId);
    await startCheckout(a, "team");
    const co = { id: uid("cs"), object: "checkout.session", mode: "subscription", customer: await customerOf(a.tenantId), subscription: fb.id, metadata: { tenantId: a.tenantId } };
    const r = await hook("stripe", stripe("checkout.session.completed", co));
    expect(r.statusCode).toBe(200);
    expect(r.json().handled).toBe(false);
    expect(await allSubs(a.tenantId)).toEqual([]);
    expect(await status(a.tenantId)).toBe("trial");
    expect((await liveSub(b.tenantId)).status).toBe("active");
  });

  it("unknown event types and a one-off payment checkout are acknowledged and change nothing", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    for (const type of ["invoice.created", "invoice.finalized", "charge.refunded", "customer.updated", "payment_intent.succeeded", "made.up"]) {
      const r = await hook("stripe", stripe(type, { id: uid("x"), object: "thing", customer: fs.customerId }));
      expect([type, r.statusCode, r.json()]).toEqual([type, 200, { received: true, handled: false }]);
    }
    const oneOff = await hook("stripe", stripe("checkout.session.completed", { id: uid("cs"), object: "checkout.session", mode: "payment", customer: fs.customerId }));
    expect(oneOff.json()).toEqual({ received: true, handled: false });
    for (const event of ["payment.captured", "order.paid", "subscription.made_up", "refund.processed"]) {
      const r = await hook("razorpay", rzp(event, { payment: { entity: { id: uid("pay"), customer_id: fs.customerId } } }));
      expect([event, r.statusCode, r.json().handled]).toEqual([event, 200, false]);
    }
    expect(await status(s.tenantId)).toBe("active");
  });
});

describe("Razorpay, every event handled", () => {
  it("authenticated, activated, updated, paused, resumed, pending, charged, halted, completed (and cancelled) move the salon as their status says", async () => {
    const s = await salon("Asia/Kolkata");
    await subscribe(s, "solo");
    const fs = await fakeSubOf(s.tenantId, "razorpay");
    let t = nowSec() + 100;
    const send = async (event: string, entityStatus: string, extra: Record<string, unknown> = {}) => {
      t += 10;
      const r = await hook("razorpay", rzp(event, { subscription: { entity: { ...razorpaySubEntity(fs, entityStatus), ...extra } } }, t));
      expect([event, r.statusCode]).toEqual([event, 200]);
      return r.json();
    };
    const payment = (st: string) => ({ entity: { id: uid("pay"), invoice_id: uid("inv"), amount: 3900, currency: "CAD", status: st } });
    const steps: [string, string, string, string][] = [];
    const note = async (event: string) => steps.push([event, await status(s.tenantId), (await liveSub(s.tenantId))?.status ?? "none", ""]);

    await send("subscription.authenticated", "authenticated");
    await note("subscription.authenticated");
    await send("subscription.activated", "active");
    await note("subscription.activated");
    expect((await send("subscription.updated", "active", { quantity: 2 })).outcome).toBe("applied");
    expect((await liveSub(s.tenantId)).quantity).toBe(2);
    await send("subscription.paused", "paused");
    await note("subscription.paused");
    await send("subscription.resumed", "active");
    await note("subscription.resumed");
    t += 10;
    await hook("razorpay", rzp("subscription.pending", { subscription: { entity: razorpaySubEntity(fs, "pending") }, payment: payment("failed") }, t));
    await note("subscription.pending");
    const open = (await invoices(s))[0];
    expect(open).toMatchObject({ status: "open", amount: "39.00", currency: "CAD" });
    t += 10;
    await hook("razorpay", rzp("subscription.charged", { subscription: { entity: razorpaySubEntity(fs, "active") }, payment: payment("captured") }, t));
    await note("subscription.charged");
    t += 10;
    await hook("razorpay", rzp("subscription.halted", { subscription: { entity: razorpaySubEntity(fs, "halted") }, payment: payment("failed") }, t));
    await note("subscription.halted");
    await send("subscription.completed", "completed");
    await note("subscription.completed");
    expect(steps.map(([e, st, sub]) => `${e}: ${st}/${sub}`)).toEqual([
      "subscription.authenticated: active/active",
      "subscription.activated: active/active",
      "subscription.paused: past_due/past_due",
      "subscription.resumed: active/active",
      "subscription.pending: past_due/past_due",
      "subscription.charged: active/active",
      "subscription.halted: past_due/past_due",
      "subscription.completed: read_only/none",
    ]);
    expect((await tb(s.tenantId)).restricted_reason).toBe("cancelled");

    const c = await salon("Asia/Kolkata");
    await subscribe(c, "solo");
    const fc = await fakeSubOf(c.tenantId, "razorpay");
    await hook("razorpay", rzp("subscription.cancelled", { subscription: { entity: razorpaySubEntity(fc, "cancelled") } }, nowSec() + 100));
    expect(await status(c.tenantId)).toBe("read_only");
  });
});

/* =================================================================================================== state */

describe("billing state", () => {
  it("an admin suspension survives a renewal, a Razorpay charge, a deleted subscription; checkout is refused while it lasts", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    await svc.setStatus(s.tenantId, { status: "suspended", reason: "chargeback" }, actor(s.userId));
    expect((await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: { provider: "stripe" } })).status).toBe(200);
    expect(await status(s.tenantId)).toBe("suspended");
    await hook("stripe", stripe("customer.subscription.updated", stripeSubObject({ ...fs, status: "active" }), nowSec()));
    expect(await status(s.tenantId)).toBe("suspended");
    // Cancelled at the period's end while suspended: still suspended (not read-only).
    await call(h, "POST", "/billing/cancel", { token: s.token });
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: { provider: "stripe" } });
    expect(await status(s.tenantId)).toBe("suspended");
    expect(await liveSub(s.tenantId)).toBeUndefined();
    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "team" } });
    expect([co.status, co.body.error.code]).toEqual([403, "ADMIN_SUSPENDED"]);
    // Lifted with the trial over and nothing live: read-only.
    await q(`UPDATE tenants SET trial_ends_at = now() - interval '1 day' WHERE id = $1`, [s.tenantId]);
    expect((await svc.setStatus(s.tenantId, { status: "active" }, actor(s.userId))).status).toBe("read_only");

    const i = await salon("Asia/Kolkata");
    await subscribe(i, "solo");
    const fi = await fakeSubOf(i.tenantId, "razorpay");
    await svc.setStatus(i.tenantId, { status: "suspended" }, actor(i.userId));
    await hook("razorpay", rzp("subscription.charged", { subscription: { entity: razorpaySubEntity(fi, "active") }, payment: { entity: { id: uid("pay"), amount: 3900, currency: "CAD" } } }, nowSec() + 50));
    expect(await status(i.tenantId)).toBe("suspended");
  });

  it("read-only after a cancellation: a late failure of the old subscription doesn't make it past due", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    await call(h, "POST", "/billing/cancel", { token: s.token });
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: {} });
    expect(await status(s.tenantId)).toBe("read_only");
    await hook("stripe", stripe("invoice.payment_failed", stripeInvoiceObject(fs, 7900, "open", "team"), nowSec() + 60));
    expect(await status(s.tenantId)).toBe("read_only");
    expect(await tb(s.tenantId)).toMatchObject({ restricted_reason: "cancelled", past_due_since: null, suspended_since: null });
  });

  it("cancel at the period's end, resume, and the renewal still charges and keeps the salon active", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    expect((await call(h, "POST", "/billing/cancel", { token: s.token })).body.subscription.cancelAtPeriodEnd).toBe(true);
    expect((await svc.fakeFor("stripe")!.sub(fs.id))!.cancelAtPeriodEnd).toBe(true);
    expect((await call(h, "POST", "/billing/resume", { token: s.token })).body.subscription.cancelAtPeriodEnd).toBe(false);
    expect((await svc.fakeFor("stripe")!.sub(fs.id))!.cancelAtPeriodEnd).toBe(false);
    const n = (await invoices(s)).length;
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: {} });
    expect(await status(s.tenantId)).toBe("active");
    expect(await liveSub(s.tenantId)).toMatchObject({ status: "active", cancel_at_period_end: false });
    expect(await invoices(s)).toHaveLength(n + 1);
    const audit = await q(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND action IN ('billing.cancelled', 'billing.resumed') ORDER BY created_at`, [s.tenantId]);
    expect(audit.map((a) => a.action)).toEqual(["billing.cancelled", "billing.resumed"]);
  });

  it("a downgrade waiting for the period's end, then an upgrade before it: the upgrade wins and the renewal keeps it (Stripe and Razorpay)", async () => {
    for (const tz of ["America/Toronto", "Asia/Kolkata"]) {
      const provider = tz === "Asia/Kolkata" ? "razorpay" : "stripe";
      const s = await salon(tz);
      await subscribe(s, "team");
      const down = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "solo" } });
      expect([provider, down.status, down.body.subscription?.pendingPlan?.code]).toEqual([provider, 200, "solo"]);
      const up = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "pro_ai" } });
      expect([provider, up.status, up.body.plan?.code, up.body.subscription?.pendingPlan]).toEqual([provider, 200, "pro_ai", null]);
      const fs = await fakeSubOf(s.tenantId, provider);
      expect([provider, fs.planCode, fs.scheduled]).toEqual([provider, "pro_ai", null]);
      await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: { provider } });
      expect([provider, await tenantPlan(s.tenantId), (await liveSub(s.tenantId)).pending_plan_id]).toEqual([provider, "pro_ai", null]);
    }
  });

  it("a yearly subscription can't go monthly, whatever the plan; a yearly downgrade waits for the year's end", async () => {
    const s = await salon();
    await subscribe(s, "pro_ai", "year");
    for (const planCode of ["team", "solo", "pro_ai"]) {
      const r = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode, interval: "month" } });
      expect([planCode, r.status, r.body.error?.code]).toEqual([planCode, 409, "YEARLY_LOCKED"]);
    }
    const down = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team", interval: "year" } });
    expect(down.body).toMatchObject({ plan: { code: "pro_ai" }, subscription: { interval: "year", pendingPlan: { code: "team" } } });
  });

  it("two checkouts opened before either was paid, both paid: one live subscription, the second is not applied", async () => {
    const s = await salon();
    const first = await startCheckout(s, "team");
    const second = await startCheckout(s, "solo");
    await pay(first);
    await pay(second);
    const subs = await allSubs(s.tenantId);
    expect(subs.filter((x) => x.status !== "cancelled")).toHaveLength(1);
    expect(await tenantPlan(s.tenantId)).toBe("team");
    expect((await q(`SELECT count(*)::int AS n FROM billing_events WHERE tenant_id = $1 AND type = 'checkout.session.completed' AND outcome = 'ignored'`, [s.tenantId]))[0].n).toBe(1);
    // And a third checkout is refused outright.
    const third = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "pro_ai" } });
    expect([third.status, third.body.error.code]).toEqual([409, "HAS_SUBSCRIPTION"]);
  });
});

/* =================================================================================================== enforcement */

type Route = { method: string; path: string; pub: boolean; userOnly: boolean; billing: boolean };
function allRoutes(): Route[] {
  const reflector = new Reflector();
  const seen = new Set<string>();
  const out: Route[] = [];
  const join = (...p: string[]) => `/${p.map((x) => x.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")}`;
  for (const mod of h.app.get(ModulesContainer).values()) {
    for (const w of mod.controllers.values()) {
      const cls = w.metatype as (new (...a: unknown[]) => unknown) | null;
      if (!cls) continue;
      const bases = ([] as string[]).concat(Reflect.getMetadata(PATH_METADATA, cls) ?? "");
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        const fn = (cls.prototype as Record<string, unknown>)[name];
        if (name === "constructor" || typeof fn !== "function") continue;
        const paths = Reflect.getMetadata(PATH_METADATA, fn);
        if (paths === undefined) continue;
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number]!;
        const targets = [fn as (...a: unknown[]) => unknown, cls];
        for (const base of bases)
          for (const p of ([] as string[]).concat(paths)) {
            const path = join(base, p).replace(/:[A-Za-z_]+/g, "00000000-0000-4000-8000-000000000000").replace(/\*/g, "x");
            if (seen.has(`${method} ${path}`)) continue;
            seen.add(`${method} ${path}`);
            out.push({
              method,
              path,
              pub: !!reflector.getAllAndOverride(IS_PUBLIC, targets),
              userOnly: !!reflector.getAllAndOverride(USER_ONLY, targets),
              billing: !!reflector.getAllAndOverride(BILLING_ACCESS, targets),
            });
          }
      }
    }
  }
  return out;
}
const send = (r: Route, token: string) =>
  call(h, r.method as "GET", r.path, { token, body: ["POST", "PUT", "PATCH"].includes(r.method) ? {} : undefined });

describe("read-only and suspended, on every route of the app", () => {
  it("read-only: every salon write on every controller is 402 TENANT_READ_ONLY; no read is 402", async () => {
    const s = await salon();
    await setTenantStatus(s.tenantId, "read_only", "trial_ended");
    const routes = allRoutes().filter((r) => !r.pub && !r.userOnly && !r.billing);
    expect(routes.length).toBeGreaterThan(150);
    const wrong: string[] = [];
    for (const r of routes) {
      const res = await send(r, s.token);
      const write = !["GET", "HEAD", "OPTIONS"].includes(r.method);
      if (write && (res.status !== 402 || res.body?.error?.code !== "TENANT_READ_ONLY")) wrong.push(`${r.method} ${r.path} → ${res.status}`);
      if (!write && res.status === 402) wrong.push(`${r.method} ${r.path} → 402 on a read`);
    }
    expect(wrong).toEqual([]);
    // Nothing was written by any of them.
    expect((await q(`SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1`, [s.tenantId]))[0].n).toBe(0);
  });

  it("suspended: every salon route but billing is 402 TENANT_SUSPENDED; billing, profile and sign-out still answer", async () => {
    const s = await salon();
    const m = await joinAs(h, s.token, "manager");
    await setTenantStatus(s.tenantId, "suspended");
    const routes = allRoutes();
    const wrong: string[] = [];
    for (const r of routes.filter((x) => !x.pub && !x.userOnly && !x.billing)) {
      const res = await send(r, s.token);
      if (res.status !== 402 || res.body?.error?.code !== "TENANT_SUSPENDED") wrong.push(`${r.method} ${r.path} → ${res.status}`);
    }
    expect(wrong).toEqual([]);
    const billing = routes.filter((r) => r.billing).map((r) => `${r.method} ${r.path}`);
    expect(billing).toEqual(expect.arrayContaining(["GET /billing/plans", "GET /billing/subscription", "POST /billing/checkout", "GET /billing/invoices"]));
    for (const r of routes.filter((x) => x.billing)) {
      const res = await send(r, s.token);
      expect([r.method, r.path, res.status === 402]).toEqual([r.method, r.path, false]);
    }
    // The manager: billing is 403 (owner only), not 402; their profile works; both sign out.
    expect((await call(h, "GET", "/billing/subscription", { token: m.token })).status).toBe(403);
    expect((await call(h, "GET", "/me", { token: m.token })).status).toBe(200);
    expect((await call(h, "POST", "/auth/logout", { cookie: m.cookie })).status).toBe(204);
    expect((await call(h, "POST", "/auth/logout", { cookie: s.cookie })).status).toBe(204);
  });

  it("public booking: a read-only salon shows its page but takes no booking (page, waitlist, WhatsApp/voice); a suspended one has no page", async () => {
    const s = await salon();
    const slug = (await q(`SELECT slug FROM tenants WHERE id = $1`, [s.tenantId]))[0].slug as string;
    const pub = h.app.get(PublicService);
    expect((await call(h, "GET", `/public/${slug}`)).body.salon.takesBookings).toBe(true);
    await setTenantStatus(s.tenantId, "read_only", "trial_ended");
    const page = await call(h, "GET", `/public/${slug}`);
    expect([page.status, page.body.salon.takesBookings]).toEqual([200, false]);
    await expect(pub.book(slug, {} as never, "203.0.113.50")).rejects.toMatchObject({ response: { code: "BOOKINGS_CLOSED" } });
    const wa = { phone: "+14165550177", name: "Pat", serviceIds: [], staffId: "any", startsAt: new Date().toISOString(), optInWhatsapp: false, optInWording: "" };
    await expect(pub.bookFromWhatsApp(s.tenantId, wa)).rejects.toMatchObject({ response: { code: "BOOKINGS_CLOSED" } });
    await expect(pub.bookFromWhatsApp(s.tenantId, { ...wa, source: "voice" })).rejects.toMatchObject({ response: { code: "BOOKINGS_CLOSED" } });
    await expect(pub.waitlistByPhone(s.tenantId, "+14165550177", "Pat", { serviceIds: [], staffId: "any", date: "2027-01-05", timePref: "any" as never, notes: null })).rejects.toMatchObject({
      response: { code: "BOOKINGS_CLOSED" },
    });
    await setTenantStatus(s.tenantId, "suspended");
    expect((await call(h, "GET", `/public/${slug}`)).status).toBe(404);
    await expect(pub.bookFromWhatsApp(s.tenantId, wa)).rejects.toMatchObject({ response: { code: "BOOKINGS_CLOSED" } });
  });
});

describe("plan limits at the boundary", () => {
  it("staff: n−1 → n is allowed, n+1 refused with the numbers; switching one back on at the limit is refused, below it allowed", async () => {
    const s = await salon();
    await putOnPlan(s.tenantId, await ownPlan({ staff: 3 }));
    const made: string[] = [];
    for (const name of ["A", "B", "C"]) {
      const r = await call(h, "POST", "/staff", { token: s.token, body: { name } });
      expect([name, r.status]).toEqual([name, 201]);
      made.push(r.body.id);
    }
    const over = await call(h, "POST", "/staff", { token: s.token, body: { name: "D" } });
    expect([over.status, over.body.error.code, over.body.error.details]).toEqual([403, "LIMIT_REACHED", { metric: "staff", used: 3, limit: 3 }]);
    expect(over.body.error.message).toBe("Your plan includes 3 active staff members: upgrade it in Settings → Billing to add more");
    const off = await call(h, "POST", "/staff", { token: s.token, body: { name: "Off", isActive: false } });
    expect(off.status).toBe(201);
    expect((await call(h, "PATCH", `/staff/${off.body.id}`, { token: s.token, body: { isActive: true } })).body.error?.code).toBe("LIMIT_REACHED");
    // An edit that doesn't switch anyone on still works at the limit.
    expect((await call(h, "PATCH", `/staff/${made[0]}`, { token: s.token, body: { name: "A renamed", isActive: true } })).status).toBe(200);
    expect((await call(h, "PATCH", `/staff/${made[0]}`, { token: s.token, body: { isActive: false } })).status).toBe(200);
    expect((await call(h, "PATCH", `/staff/${off.body.id}`, { token: s.token, body: { isActive: true } })).status).toBe(200);
    // A deleted one frees its place.
    expect((await call(h, "DELETE", `/staff/${made[1]}`, { token: s.token })).status).toBeLessThan(300);
    expect((await call(h, "POST", "/staff", { token: s.token, body: { name: "E" } })).status).toBe(201);
    expect((await usageOf(s, "staff")).used).toBe(3);
  });

  it("staff: eight creates at once with three places left: exactly three get in; three reactivations racing for two places: two", async () => {
    const s = await salon();
    await putOnPlan(s.tenantId, await ownPlan({ staff: 3 }));
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => call(h, "POST", "/staff", { token: s.token, body: { name: `Racer ${i}` } })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 201, 201, 403, 403, 403, 403, 403]);
    expect((await q(`SELECT count(*)::int AS n FROM staff WHERE tenant_id = $1 AND is_active AND deleted_at IS NULL`, [s.tenantId]))[0].n).toBe(3);

    const t = await salon();
    await putOnPlan(t.tenantId, await ownPlan({ staff: 2 }));
    const ids: string[] = [];
    for (const name of ["X", "Y", "Z"]) ids.push((await call(h, "POST", "/staff", { token: t.token, body: { name, isActive: false } })).body.id);
    const on = await Promise.all(ids.map((id) => call(h, "PATCH", `/staff/${id}`, { token: t.token, body: { isActive: true } })));
    expect(on.map((r) => r.status).sort()).toEqual([200, 200, 403]);
  });

  it("branches: up to the limit, inactive ones free, reactivating at the limit refused; four at once for one place: one", async () => {
    const s = await salon();
    await putOnPlan(s.tenantId, await ownPlan({ branches: 2 }));
    const body = (name: string, isActive = true) => ({ name, timezone: "America/Toronto", isActive });
    expect((await call(h, "POST", "/branches", { token: s.token, body: body("Second") })).status).toBe(201);
    const third = await call(h, "POST", "/branches", { token: s.token, body: body("Third") });
    expect([third.status, third.body.error.details]).toEqual([403, { metric: "branches", used: 2, limit: 2 }]);
    expect(third.body.error.message).toContain("Your plan includes 2 branches");
    const closed = await call(h, "POST", "/branches", { token: s.token, body: body("Closed", false) });
    expect(closed.status).toBe(201);
    expect((await call(h, "PATCH", `/branches/${closed.body.id}`, { token: s.token, body: { isActive: true } })).body.error?.code).toBe("LIMIT_REACHED");

    const r = await salon();
    await putOnPlan(r.tenantId, await ownPlan({ branches: 2 }));
    const rs = await Promise.all(["P", "Q", "R", "S"].map((n) => call(h, "POST", "/branches", { token: r.token, body: body(n) })));
    expect(rs.map((x) => x.status).sort()).toEqual([201, 403, 403, 403]);
  });

  it("a lowered limit keeps every branch and lets them be edited, but adding or switching one on is refused", async () => {
    const s = await salon();
    const code = await ownPlan({ branches: 3 });
    await putOnPlan(s.tenantId, code);
    const ids: string[] = [];
    for (const n of ["Two", "Three"]) ids.push((await call(h, "POST", "/branches", { token: s.token, body: { name: n, timezone: "America/Toronto" } })).body.id);
    await q(`UPDATE plans SET limits = '{"branches": 1}' WHERE code = $1`, [code]);
    const list = await call(h, "GET", "/branches", { token: s.token });
    expect(list.status).toBe(200);
    expect((await q(`SELECT count(*)::int AS n FROM branches WHERE tenant_id = $1 AND is_active AND deleted_at IS NULL`, [s.tenantId]))[0].n).toBe(3);
    expect((await call(h, "PATCH", `/branches/${ids[0]}`, { token: s.token, body: { name: "Two renamed" } })).status).toBe(200);
    const more = await call(h, "POST", "/branches", { token: s.token, body: { name: "Four", timezone: "America/Toronto" } });
    expect(more.body.error).toMatchObject({ code: "LIMIT_REACHED", details: { metric: "branches", used: 3, limit: 1 } });
    expect((await call(h, "PATCH", `/branches/${ids[1]}`, { token: s.token, body: { isActive: false } })).status).toBe(200);
    expect((await call(h, "PATCH", `/branches/${ids[1]}`, { token: s.token, body: { isActive: true } })).body.error?.code).toBe("LIMIT_REACHED");
  });

  it("texts: only sent ones count (not failed or queued, not last month's); a refused one retried later isn't counted twice", async () => {
    const s = await salon();
    const code = await ownPlan({ sms: 2 });
    await putOnPlan(s.tenantId, code);
    const notify = h.app.get(NotifyService);
    const add = () => withTenant(h.prisma, s.tenantId, (tx) => notify.add(tx, s.tenantId, { event: "test", channel: "sms", recipient: "+14165550142", dedupeKey: `t:${randomUUID()}`, body: "Hi" }));
    const a = (await add())!;
    expect((await notify.attempt(s.tenantId, a))?.status).toBe("sent");
    // Rows that never went out don't count, nor last month's.
    await q(
      `INSERT INTO notification_log (tenant_id, event, channel, recipient, dedupe_key, body, status, updated_at) VALUES
        ($1, 'x', 'sms', '+1', $2, 'f', 'failed', now()), ($1, 'x', 'sms', '+1', $3, 'q', 'queued', now())`,
      [s.tenantId, `f:${randomUUID()}`, `q:${randomUUID()}`],
    );
    await q(
      `INSERT INTO notification_log (tenant_id, event, channel, recipient, dedupe_key, body, status, sent_at, created_at, updated_at)
       VALUES ($1, 'x', 'sms', '+1', $2, 'old', 'sent', date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 hour', now() - interval '40 days', now())`,
      [s.tenantId, `o:${randomUUID()}`],
    );
    expect((await usageOf(s, "sms")).used).toBe(1);
    const b = (await add())!;
    expect((await notify.attempt(s.tenantId, b))?.status).toBe("sent");
    const c = (await add())!;
    expect(await notify.attempt(s.tenantId, c)).toMatchObject({ status: "failed" });
    expect((await usageOf(s, "sms")).used).toBe(2);
    // Retried by hand while still full: refused again, nothing counted.
    expect(await notify.attempt(s.tenantId, c, { byHand: true })).toMatchObject({ status: "failed" });
    expect((await usageOf(s, "sms")).used).toBe(2);
    // Room again (the plan raised): the retry goes, counted once; trying a sent one again does nothing.
    await q(`UPDATE plans SET limits = '{"sms": 3}' WHERE code = $1`, [code]);
    expect((await notify.attempt(s.tenantId, c, { byHand: true }))?.status).toBe("sent");
    expect(await notify.attempt(s.tenantId, c, { byHand: true })).toBeNull();
    expect(await notify.attempt(s.tenantId, a)).toBeNull();
    expect((await usageOf(s, "sms")).used).toBe(3);
  });

  it("WhatsApp: only billable conversations this month count; the same Meta message twice is one", async () => {
    const s = await salon();
    await putOnPlan(s.tenantId, await ownPlan({ whatsapp: 5 }));
    const ins = (id: string, billable: boolean, at = "now()") =>
      q(
        `INSERT INTO wa_message_costs (tenant_id, provider_message_id, category, meta_category, pricing_type, billable, at) VALUES ($1, $2, 'utility', 'utility', 'regular', $3, ${at})
         ON CONFLICT (tenant_id, provider_message_id) DO NOTHING`,
        [s.tenantId, id, billable],
      );
    await ins("wamid.1", true);
    await ins("wamid.1", true);
    await ins("wamid.2", false);
    await ins("wamid.3", true, "now() - interval '40 days'");
    expect(await usageOf(s, "whatsapp")).toMatchObject({ used: 1, included: 5, hardLimit: 5 });
  });

  it("AI minutes: each call's started minutes count; 9 of 10 used lets a call be queued, 10 of 10 refuses it", async () => {
    const s = await salon();
    await putOnPlan(s.tenantId, await ownPlan({ aiMinutes: 10 }));
    const client = async (phone: string) => (await q(`INSERT INTO clients (tenant_id, first_name, phone_e164) VALUES ($1, 'Pat', $2) RETURNING id`, [s.tenantId, phone]))[0].id as string;
    const c1 = await client("+14165550301");
    const c2 = await client("+14165550302");
    const callRow = (dir: string, by: string | null, secs: number, created = "now()") =>
      q(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, answered_by, duration_s, started_at, created_at) VALUES ($1, $2, '+14165550199', '+14165550100', 'twilio', 'completed', $3, $4, now(), ${created})`, [s.tenantId, dir, by, secs]);
    await callRow("outbound", null, 241); // 5 minutes (4:01 started)
    await callRow("inbound", "ai", 240); // 4 minutes
    await callRow("inbound", "human", 3600); // not the AI
    await callRow("inbound", "ai", 0); // nothing
    await callRow("outbound", null, 6000, "now() - interval '40 days'"); // last month
    expect((await usageOf(s, "aiMinutes")).used).toBe(9);
    const ok = await call(h, "POST", `/clients/${c1}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } });
    expect(ok.body?.error?.code).not.toBe("LIMIT_REACHED");
    expect(ok.status).toBeLessThan(500);
    await callRow("inbound", "ai", 1); // one started minute: 10
    const full = await call(h, "POST", `/clients/${c2}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } });
    expect([full.status, full.body.error?.code, full.body.error?.details]).toEqual([403, "LIMIT_REACHED", { metric: "aiMinutes", used: 10, limit: 10 }]);
  });
});

/* =================================================================================================== plan editing */

describe("plan editing", () => {
  let admin: Salon;
  beforeAll(async () => {
    admin = await salon();
  });
  const create = (o: Record<string, unknown> = {}) =>
    svc.createPlan({ code: uid("pl").toLowerCase().slice(0, 40), name: "QA Plan", currency: "USD", monthlyPrice: 50, limits: { staff: 5 }, active: false, ...o } as never, actor(admin.userId));

  it("two edits at once on the same plan: one wins, the other is 409 PLAN_CHANGED and leaves no trace", async () => {
    const { plan } = await create();
    const fake = svc.fakeFor("stripe")!;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = fake.createPrice.bind(fake);
    let calls = 0;
    const spy = jest.spyOn(fake, "createPrice").mockImplementation(async (i) => {
      if (++calls === 1) await gate;
      return original(i);
    });
    try {
      // A reads the plan and is making its provider prices; B renames it meanwhile.
      const a = svc.updatePlan(plan.id, { monthlyPrice: 60 }, actor(admin.userId));
      await new Promise((r) => setTimeout(r, 50));
      const b = await svc.updatePlan(plan.id, { name: "Renamed meanwhile" }, actor(admin.userId));
      expect(b.plan.name).toBe("Renamed meanwhile");
      release();
      await expect(a).rejects.toMatchObject({ response: { code: "PLAN_CHANGED" } });
    } finally {
      spy.mockRestore();
    }
    const now = (await svc.adminPlans()).find((p) => p.id === plan.id)!;
    expect(now).toMatchObject({ name: "Renamed meanwhile", priceMonthly: "50.00", priceHistory: [] });
    expect(now.providerPlanIds).toEqual(plan.providerPlanIds);
    const audit = await q(`SELECT diff FROM audit_logs WHERE action = 'admin.plan.updated' AND entity_id = $1`, [plan.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0].diff).toMatchObject({ before: { name: "QA Plan" }, after: { name: "Renamed meanwhile" } });
  });

  it("ten edits fired at once: each is applied or PLAN_CHANGED, never lost silently; one audit row per success", async () => {
    const { plan } = await create();
    const rs = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => svc.updatePlan(plan.id, { sort: i + 1 }, actor(admin.userId))));
    const ok = rs.filter((r) => r.status === "fulfilled");
    const bad = rs.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(bad.map((r) => r.reason?.response?.code).every((c) => c === "PLAN_CHANGED")).toBe(true);
    expect((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.plan.updated' AND entity_id = $1`, [plan.id]))[0].n).toBe(ok.length);
  });

  it("the same new code twice at once: one plan, the other 409 PLAN_CODE_TAKEN", async () => {
    const code = uid("dup").toLowerCase().slice(0, 40);
    const rs = await Promise.allSettled([create({ code }), create({ code })]);
    expect(rs.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((rs.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.response.code).toBe("PLAN_CODE_TAKEN");
    expect((await q(`SELECT count(*)::int AS n FROM plans WHERE code = $1`, [code]))[0].n).toBe(1);
    expect((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.plan.created' AND diff->>'plan' = $1`, [code]))[0].n).toBe(1);
  });

  it("refuses bad input with 400 VALIDATION_ERROR and writes nothing", async () => {
    const { plan } = await create();
    const bad: [string, Record<string, unknown>][] = [
      ["negative", { monthlyPrice: -1 }],
      ["three decimals", { monthlyPrice: 10.005 }],
      ["too big", { monthlyPrice: 100_000.01 }],
      ["huge", { monthlyPrice: 1e15 }],
      ["NaN", { monthlyPrice: Number.NaN }],
      ["Infinity", { monthlyPrice: Number.POSITIVE_INFINITY }],
      ["a string", { monthlyPrice: "60" }],
      ["yearly negative", { yearlyPrice: -5 }],
      ["zero", { monthlyPrice: 0 }],
      ["yearly zero", { yearlyPrice: 0 }],
      ["half a cent", { monthlyPrice: 0.005 }],
      ["unknown limit", { limits: { seats: 3 } }],
      ["negative limit", { limits: { staff: -1 } }],
      ["decimal limit", { limits: { staff: 1.5 } }],
      ["unknown field", { currency: "CAD" }],
      ["features", { features: { ai: true } }],
      ["blank name", { name: " " }],
      ["nothing", {}],
    ];
    const outcomes: string[] = [];
    for (const [what, input] of bad) {
      try {
        await svc.updatePlan(plan.id, input as never, actor(admin.userId));
        outcomes.push(`${what}: accepted`);
      } catch (e: any) {
        outcomes.push(`${what}: ${e?.response?.code ?? e}`);
      }
    }
    expect(outcomes).toEqual(bad.map(([w]) => `${w}: VALIDATION_ERROR`));
    for (const [what, input] of [
      ["negative", { monthlyPrice: -1 }],
      ["upper-case code", { code: "QA_Upper" }],
      ["unknown currency shape", { currency: "cad" }],
      ["zero price", { monthlyPrice: 0 }],
      ["zero yearly", { yearlyPrice: 0 }],
      ["unknown limit", { limits: { seats: 1 } }],
    ] as const) {
      await expect(create(input as Record<string, unknown>)).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
      void what;
    }
    await expect(create({ code: "solo" })).rejects.toMatchObject({ response: { code: "PLAN_CODE_TAKEN" } });
    expect((await q(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.plan.updated' AND entity_id = $1`, [plan.id]))[0].n).toBe(0);
    // Two-decimal prices that floating point makes awkward are fine; 0.01 is the smallest (review item D: 0 is refused).
    for (const p of [19.99, 0.07, 4.35, 1.1, 99_999.99, 100_000, 0.01]) {
      const r = await svc.updatePlan(plan.id, { monthlyPrice: p }, actor(admin.userId));
      expect([p, r.plan.priceMonthly]).toEqual([p, p.toFixed(2)]);
    }
  });

  it("currencies: a plan made in JPY (or XTS, or lower-case usd) is 400 and not stored; CAD, USD and INR are made; an edit can't change the currency", async () => {
    // Review item 18: two-decimal currencies the providers bill in only (JPY has no minor unit, so ÷100 would be wrong).
    for (const currency of ["JPY", "XTS", "usd", "EUR", ""]) {
      const code = uid("cur").toLowerCase().slice(0, 40);
      await expect(create({ code, currency })).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
      expect([currency, (await q(`SELECT count(*)::int AS n FROM plans WHERE code = $1`, [code]))[0].n]).toEqual([currency, 0]);
    }
    for (const currency of ["CAD", "USD", "INR"]) expect((await create({ currency })).plan.currency).toBe(currency);
    const { plan } = await create({ currency: "USD" });
    await expect(svc.updatePlan(plan.id, { currency: "JPY" } as never, actor(admin.userId))).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
    await expect(svc.updatePlan(plan.id, { currency: "JPY", monthlyPrice: 5000 } as never, actor(admin.userId))).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
    expect((await q(`SELECT currency, price_monthly::text AS p FROM plans WHERE id = $1`, [plan.id]))[0]).toEqual({ currency: "USD", p: "50.00" });
  });

  it("yearly: by hand survives a monthly change; null with a new monthly in the same call follows the new monthly; setting the same number makes no price", async () => {
    const { plan } = await create({ monthlyPrice: 30 });
    expect((await svc.updatePlan(plan.id, { yearlyPrice: 250 }, actor(admin.userId))).plan).toMatchObject({ priceYearly: "250.00", yearlyPriceSet: true });
    expect((await svc.updatePlan(plan.id, { monthlyPrice: 35 }, actor(admin.userId))).plan).toMatchObject({ priceMonthly: "35.00", priceYearly: "250.00" });
    const both = await svc.updatePlan(plan.id, { monthlyPrice: 40, yearlyPrice: null }, actor(admin.userId));
    expect(both.plan).toMatchObject({ priceMonthly: "40.00", priceYearly: "400.00", yearlyPriceSet: false });
    expect(both.newPrices.map((p) => `${p.provider}:${p.interval}:${p.amount}`).sort()).toEqual(["razorpay:month:40.00", "razorpay:year:400.00", "stripe:month:40.00", "stripe:year:400.00"]);
    const same = await svc.updatePlan(plan.id, { yearlyPrice: 400 }, actor(admin.userId));
    expect(same).toMatchObject({ newPrices: [], plan: { priceYearly: "400.00", yearlyPriceSet: true } });
    // Now set by hand at 10×: a monthly change no longer moves it.
    expect((await svc.updatePlan(plan.id, { monthlyPrice: 45 }, actor(admin.userId))).plan.priceYearly).toBe("400.00");
  });

  it("the audit row has before and after for limits and on-sale too", async () => {
    const { plan } = await create({ limits: { staff: 5, sms: 100 } });
    await svc.updatePlan(plan.id, { limits: { sms: null }, active: true }, actor(admin.userId));
    const a = (await q(`SELECT user_id, ip, diff FROM audit_logs WHERE action = 'admin.plan.updated' AND entity_id = $1`, [plan.id]))[0];
    expect(a).toMatchObject({ user_id: admin.userId, ip: "198.51.100.16" });
    expect(a.diff.before).toMatchObject({ limits: { staff: 5, sms: 100 }, active: false });
    expect(a.diff.after).toMatchObject({ limits: { staff: 5, sms: null }, active: true });
    expect(a.diff.newPrices).toBeUndefined();
    await svc.updatePlan(plan.id, { active: false }, actor(admin.userId));
  });

  it("a grandfathered salon keeps its price through add-on changes and renewals; changing interval moves it to today's price", async () => {
    const { plan } = await create({ monthlyPrice: 50, limits: { staff: 5, sms: 10 }, features: { ai: false, perLocation: false, extra: {}, packs: { sms: { size: 100, price: 5 } } }, active: true });
    const s = await salon();
    await q(`UPDATE tenants SET currency = 'USD' WHERE id = $1`, [s.tenantId]);
    await subscribe(s, plan.code);
    const before = await liveSub(s.tenantId);
    await svc.updatePlan(plan.id, { monthlyPrice: 65 }, actor(admin.userId));
    const packs = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 2 } });
    expect(packs.status).toBe(200);
    expect(packs.body.subscription.price).toEqual({ amount: "50.00", currency: "USD", grandfathered: true });
    const fs = await fakeSubOf(s.tenantId);
    expect([fs.priceId, fs.amount, fs.addons]).toEqual([before.provider_price_id, 5000, { [`price_fake_${plan.code}_sms_month`]: 2 }]);
    expect((await liveSub(s.tenantId)).provider_price_id).toBe(before.provider_price_id);
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/renew`, { body: {} });
    expect((await invoices(s))[0].amount).toBe("50.00");
    expect(await svc.recurringMonthly(s.tenantId)).toMatchObject({ plan: { amount: "50.00", grandfathered: true }, extras: [{ metric: "sms", quantity: 2, monthly: "10.00" }], total: "60.00" });
    // Choosing the same plan again: 409, the price is kept (decision: moving to the new price isn't offered).
    expect((await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: plan.code } })).body.error.code).toBe("SAME_PLAN");
    // Monthly → yearly: today's yearly price, no longer grandfathered.
    const yr = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: plan.code, interval: "year" } });
    expect(yr.status).toBe(200);
    expect(yr.body.subscription.price).toEqual({ amount: "650.00", currency: "USD", grandfathered: false });
    await svc.updatePlan(plan.id, { active: false }, actor(admin.userId));
  });
});

/* =================================================================================================== money */

describe("invoices, tax and money", () => {
  it("takes the provider's total, tax (total − total excluding tax) and subtotal; lists it; the PDF opens", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    const inv = { ...stripeInvoiceObject(fs, 7900, "paid", "Team (month)"), subtotal: 7900, total: 8927, total_excluding_tax: 7900, amount_paid: 8927 };
    await hook("stripe", stripe("invoice.paid", inv, nowSec() + 5));
    const row = (await invoices(s)).find((i) => i.amount === "89.27");
    expect(row).toMatchObject({ status: "paid", currency: "CAD", subtotal: "79.00", tax: "10.27", amount: "89.27" });
    expect(row.number).toMatch(/^SC-\d{6}$/);
    const pdf = await h.app.inject({ method: "GET", url: `/api/v1/billing/invoices/${row.id}/pdf`, headers: { authorization: `Bearer ${s.token}` } });
    expect([pdf.statusCode, pdf.headers["content-type"], pdf.rawPayload.subarray(0, 5).toString()]).toEqual([200, "application/pdf", "%PDF-"]);
    // A discount (total excluding tax above the total) never makes negative tax.
    const disc = { ...stripeInvoiceObject(fs, 5000, "paid", "Team (month)"), subtotal: 7900, total: 5000, total_excluding_tax: 5000 };
    await hook("stripe", stripe("invoice.paid", disc, nowSec() + 6));
    expect((await invoices(s)).find((i) => i.amount === "50.00")).toMatchObject({ subtotal: "79.00", tax: "0.00" });
    // Numbers are unique and grow.
    const numbers = (await invoices(s)).map((i) => i.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("an unpaid invoice is listed open and its PDF opens; it becomes the same row, paid, when paid", async () => {
    const s = await salon();
    await subscribe(s, "solo");
    const fs = await fakeSubOf(s.tenantId);
    const inv = stripeInvoiceObject(fs, 3900, "open", "Solo (month)");
    await hook("stripe", stripe("invoice.payment_failed", inv, nowSec() + 5));
    const open = (await invoices(s))[0];
    expect(open).toMatchObject({ status: "open", paidAt: null, amount: "39.00" });
    const pdf = await h.app.inject({ method: "GET", url: `/api/v1/billing/invoices/${open.id}/pdf`, headers: { authorization: `Bearer ${s.token}` } });
    expect(pdf.statusCode).toBe(200);
    await hook("stripe", stripe("invoice.paid", { ...inv, status: "paid" }, nowSec() + 6));
    const after = (await invoices(s)).find((i) => i.id === open.id);
    expect(after).toMatchObject({ status: "paid", number: open.number });
    expect(after.paidAt).toBeTruthy();
  });

  it("minor units: Razorpay paise become rupees; a Stripe currency is stored upper-case", async () => {
    const s = await salon("Asia/Kolkata");
    await subscribe(s, "solo");
    const fs = await fakeSubOf(s.tenantId, "razorpay");
    await hook("razorpay", rzp("subscription.charged", { subscription: { entity: razorpaySubEntity(fs) }, payment: { entity: { id: uid("pay"), invoice_id: uid("inv"), amount: 1234567, currency: "INR" } } }, nowSec() + 5));
    expect((await invoices(s))[0]).toMatchObject({ currency: "INR", amount: "12345.67", subtotal: "12345.67", tax: "0.00" });
  });
});

/* =================================================================================================== review fixes */

// Probes of Dev A's review fixes (p16-devA-decisions.md, "Review"), each a corner billing-review.spec.ts doesn't take.
describe("review fixes, at their edges", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const renew = (subId: string, fail = false, provider = "stripe") => call(h, "POST", `/dev/billing/subscriptions/${subId}/renew`, { body: { provider, fail } });
  const audits = async (tenantId: string, action: string) => q(`SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = $2`, [tenantId, action]);

  it("item 1: a deletion delivered at once with older updates (late) and a newer paid invoice: cancelled every time (3 salons)", async () => {
    const salons = [await salon(), await salon(), await salon()];
    for (const s of salons) await subscribe(s, "team");
    await Promise.all(
      salons.map(async (s) => {
        const fs = await fakeSubOf(s.tenantId);
        const t = nowSec() + 30;
        await Promise.all([
          // Stripe sends nothing about a subscription after its deletion but its last invoices: the updates are older.
          hook("stripe", stripe("customer.subscription.updated", stripeSubObject({ ...fs, status: "past_due" }), t - 1)),
          hook("stripe", stripe("customer.subscription.deleted", stripeSubObject({ ...fs, status: "cancelled" }), t)),
          hook("stripe", stripe("customer.subscription.updated", stripeSubObject(fs), t - 3)),
          hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team"), t + 4)),
          hook("stripe", stripe("customer.subscription.updated", stripeSubObject({ ...fs, cancelAtPeriodEnd: true }), t - 2)),
        ]);
      }),
    );
    for (const s of salons) {
      expect([await status(s.tenantId), (await allSubs(s.tenantId)).map((r) => r.status), (await tb(s.tenantId)).restricted_reason]).toEqual(["read_only", ["cancelled"], "cancelled"]);
    }
  });

  it("item 1 (Razorpay): subscription.cancelled with an activated and a charged of the same second, at once: cancelled every time", async () => {
    const salons = [await salon("Asia/Kolkata"), await salon("Asia/Kolkata"), await salon("Asia/Kolkata")];
    for (const s of salons) await subscribe(s, "solo");
    await Promise.all(
      salons.map(async (s) => {
        const fs = await fakeSubOf(s.tenantId, "razorpay");
        const t = nowSec() + 30;
        await Promise.all([
          hook("razorpay", rzp("subscription.activated", { subscription: { entity: razorpaySubEntity(fs, "active") } }, t)),
          hook("razorpay", rzp("subscription.cancelled", { subscription: { entity: razorpaySubEntity({ ...fs, status: "cancelled" }) } }, t)),
          hook("razorpay", rzp("subscription.charged", { subscription: { entity: razorpaySubEntity(fs, "active") }, payment: { entity: { id: uid("pay"), amount: 3900, currency: "INR" } } }, t)),
        ]);
      }),
    );
    for (const s of salons) expect([await status(s.tenantId), (await allSubs(s.tenantId)).map((r) => r.status)]).toEqual(["read_only", ["cancelled"]]);
  });

  it("item 4: past due, prorations and a one-off paid (two at once) don't lift it; the open renewal paid by any route (no open invoice left) does", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSubOf(s.tenantId);
    expect((await renew(fs.id, true)).status).toBe(200);
    expect(await status(s.tenantId)).toBe("past_due");
    const open = (await q(`SELECT provider_invoice_id, amount FROM platform_invoices WHERE tenant_id = $1 AND status = 'open'`, [s.tenantId]))[0];
    const t = nowSec() + 5;
    const rs = await Promise.all([
      hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 150, "paid", "proration", "subscription_update"), t)),
      hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 250, "paid", "proration", "subscription_update"), t)),
    ]);
    expect(rs.map((r) => r.json().outcome)).toEqual(["applied", "applied"]);
    await hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, 500, "paid", "one-off", "manual"), t + 1));
    expect(await status(s.tenantId)).toBe("past_due");
    expect((await tb(s.tenantId)).past_due_since).not.toBeNull();
    // The open renewal itself, paid out of band (billing_reason manual): nothing open is left, so the salon is active.
    const amt = Math.round(Number(open.amount) * 100);
    await hook("stripe", stripe("invoice.paid", stripeInvoiceObject(fs, amt, "paid", "team", "manual", open.provider_invoice_id), t + 2));
    expect(await status(s.tenantId)).toBe("active");
    expect(await q(`SELECT 1 FROM platform_invoices WHERE tenant_id = $1 AND status = 'open'`, [s.tenantId])).toEqual([]);
  });

  it("item 4: add-ons while past due: a decrease (to 0) is refused too, nothing changes here or at the provider; paid, it goes through", async () => {
    const s = await salon();
    await subscribe(s, "team");
    await q(`UPDATE plans SET features = jsonb_set(features, '{packs}', '{"sms": {"size": 100, "price": 5}}') WHERE code = 'team'`);
    try {
      expect((await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 2 } })).status).toBe(200);
      const fs = await fakeSubOf(s.tenantId);
      await renew(fs.id, true);
      expect(await status(s.tenantId)).toBe("past_due");
      for (const packs of [0, 1, 3]) {
        const r = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs } });
        expect([packs, r.status, r.body.error?.code]).toEqual([packs, 409, "PAST_DUE"]);
      }
      expect((await q(`SELECT packs, period_packs FROM billing_addons WHERE tenant_id = $1`, [s.tenantId]))[0]).toEqual({ packs: 2, period_packs: 2 });
      // (Team's extra-staff item is there at 0: items() keeps known add-on prices at quantity 0.)
      expect(Object.fromEntries(Object.entries((await fakeSubOf(s.tenantId)).addons).filter(([, n]) => n > 0))).toEqual({ price_fake_team_sms_month: 2 });
      expect(await audits(s.tenantId, "billing.addons_changed")).toHaveLength(1);
      await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/pay`, { body: { provider: "stripe" } });
      expect(await status(s.tenantId)).toBe("active");
      expect((await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 0 } })).status).toBe(200);
    } finally {
      await q(`UPDATE plans SET features = jsonb_set(features, '{packs}', '{}') WHERE code = 'team'`);
    }
  });

  it("item 7: the same Razorpay body under four new event ids at once: applied once, one invoice", async () => {
    const r = await salon("Asia/Kolkata");
    await subscribe(r, "solo");
    const fs = await fakeSubOf(r.tenantId, "razorpay");
    const before = (await invoices(r)).length;
    const payload = { subscription: { entity: razorpaySubEntity(fs) }, payment: { entity: { id: uid("pay"), invoice_id: uid("inv"), amount: 3900, currency: "INR" } } };
    const t = nowSec() + 10;
    const rs = await Promise.all([1, 2, 3, 4].map((i) => hook("razorpay", rzp("subscription.charged", payload, t, `${uid("evt")}_${i}`))));
    expect(rs.map((x) => x.statusCode)).toEqual([200, 200, 200, 200]);
    expect(rs.filter((x) => x.json().outcome === "applied")).toHaveLength(1);
    expect(rs.filter((x) => x.json().duplicate === true)).toHaveLength(3);
    expect((await invoices(r)).length).toBe(before + 1);
  });

  it("item 8: Team bought with 5 active staff: the 2 extra staff are pushed when the subscription turns active", async () => {
    const s = await salon();
    for (const name of ["A", "B", "C", "D", "E"]) expect((await call(h, "POST", "/staff", { token: s.token, body: { name } })).status).toBe(201);
    await subscribe(s, "team");
    for (let i = 0; i < 30 && !(await liveSub(s.tenantId)).synced; i++) await wait(100);
    expect((await liveSub(s.tenantId)).synced).toMatchObject({ quantity: 1, staff: 2 });
    expect((await fakeSubOf(s.tenantId)).addons).toEqual({ price_fake_team_staff_month: 2 });
    expect(await svc.recurringMonthly(s.tenantId)).toMatchObject({ extras: [{ metric: "staff", quantity: 2 }] });
  });

  it("item 9: per-location plan, 3 locations paid then 1: the allowance stays at 3 locations until the period ends", async () => {
    const s = await salon();
    await subscribe(s, "pro_ai");
    const fs = await fakeSubOf(s.tenantId);
    const t = nowSec();
    expect((await hook("stripe", stripe("customer.subscription.updated", stripeSubObject({ ...fs, quantity: 3 }), t + 1))).json().outcome).toBe("applied");
    expect((await hook("stripe", stripe("customer.subscription.updated", stripeSubObject({ ...fs, quantity: 1 }), t + 2))).json().outcome).toBe("applied");
    expect((await liveSub(s.tenantId))).toMatchObject({ quantity: 1, period_quantity: 3 });
    expect((await usageOf(s, "sms")).included).toBe(2500 * 3);
    expect((await usageOf(s, "aiMinutes")).included).toBe(500 * 3);
    // The renewal (a new period, billed for 1 location): from now on 1. Its events must be newer than the ones above.
    await h.redis.set(`devbill:sub:${fs.id}`, JSON.stringify({ ...(await fakeSubOf(s.tenantId)), quantity: 1 }), "KEEPTTL");
    while (nowSec() <= t + 2) await wait(200);
    expect((await renew(fs.id)).status).toBe(200);
    expect((await liveSub(s.tenantId))).toMatchObject({ quantity: 1, period_quantity: 1 });
    expect((await usageOf(s, "sms")).included).toBe(2500);
  });

  it("item 10: both checkouts paid at the same moment: one live subscription, the other a duplicate cancelled at the provider and audited once", async () => {
    const s = await salon();
    const one = await startCheckout(s, "team");
    const two = await startCheckout(s, "solo");
    const rs = await Promise.all([one, two].map((p) => h.app.inject({ method: "GET", url: `${p}/pay` })));
    expect(rs.map((r) => r.statusCode)).toEqual([303, 303]);
    const subs = await allSubs(s.tenantId);
    expect(subs).toHaveLength(2);
    const live = subs.filter((x) => x.status !== "cancelled");
    const dup = subs.filter((x) => x.duplicate_at !== null);
    expect([live.length, dup.length, dup[0]?.status]).toEqual([1, 1, "cancelled"]);
    expect((await svc.fakeFor("stripe")!.sub(dup[0].provider_subscription_id))!.status).toBe("cancelled");
    const a = await audits(s.tenantId, "billing.duplicate_subscription");
    expect(a).toHaveLength(1);
    expect(a[0].diff).toMatchObject({ subscriptionId: dup[0].provider_subscription_id });
    expect(await status(s.tenantId)).toBe("active");
    // The plan is the live subscription's.
    const livePlan = (await q(`SELECT code FROM plans WHERE id = $1`, [live[0].plan_id]))[0].code;
    expect(await tenantPlan(s.tenantId)).toBe(livePlan);
    // The duplicate's renewal invoice, if one came, is ignored.
    const dfs = makeSub({ customerId: await customerOf(s.tenantId), tenantId: s.tenantId, id: dup[0].provider_subscription_id });
    expect((await hook("stripe", stripe("invoice.payment_failed", stripeInvoiceObject(dfs, 3900, "open", "solo"), nowSec() + 5))).json().outcome).toBe("ignored");
    expect(await status(s.tenantId)).toBe("active");
  });

  it("item 12: suspended: a client's SMS isn't sent; the team's notice goes; probe: a call link texted to a caller who isn't a client yet is held too", async () => {
    const s = await salon();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Sue", lastName: "Spended", phone: "+14165550199" } });
    expect(c.status).toBe(201);
    await setTenantStatus(s.tenantId, "suspended");
    const notify = h.app.get(NotifyService);
    const ids = await withTenant(h.prisma, s.tenantId, async (tx) => [
      await notify.add(tx, s.tenantId, { event: "booking_reminder", channel: "sms", recipient: "+14165550199", dedupeKey: `su-client-${s.tenantId}`, body: "x", clientId: c.body.id }),
      // EventsService.callLink writes clientId: c?.id ?? null: a caller not on file gets the text with no client id.
      await notify.add(tx, s.tenantId, { event: "call_link", channel: "sms", recipient: "+14165550123", dedupeKey: `su-noid-${s.tenantId}`, body: "x" }),
      await notify.add(tx, s.tenantId, { event: "staff_notice", channel: "email", recipient: "team@example.com", dedupeKey: `su-team-${s.tenantId}`, body: "x" }),
    ]);
    expect(await notify.attempt(s.tenantId, ids[0]!, { once: true })).toMatchObject({ status: "failed", error: expect.stringContaining("suspended") });
    const team = await notify.attempt(s.tenantId, ids[2]!, { once: true });
    expect(team?.error ?? "").not.toContain("suspended");
    const noId = await notify.attempt(s.tenantId, ids[1]!, { once: true });
    expect(noId).toMatchObject({ status: "failed", error: expect.stringContaining("suspended") });
  });

  it("item 12: WhatsApp: no AI reply while suspended (on trial the AI answers)", async () => {
    const { WaAiService } = await import("../src/modules/ai/wa-ai.service");
    const s = await salon();
    const ai = h.app.get(WaAiService) as unknown as { answer: (...a: unknown[]) => Promise<void>; onInbound: (...a: unknown[]) => Promise<void> };
    await q(`INSERT INTO wa_accounts (tenant_id, phone_number_id, waba_id, display_number, status, ai_replies) VALUES ($1, $2, 'waba_su', '+15550003333', 'connected', true)`, [s.tenantId, `pn_su_${s.tenantId.slice(0, 8)}`]);
    const spy = jest.spyOn(ai, "answer").mockResolvedValue(undefined);
    const touch = jest.spyOn(ai as unknown as { touch: () => Promise<boolean> }, "touch").mockResolvedValue(false);
    const msg = { id: "wamid.su", from: "15550004444", type: "text", text: "open tomorrow?" };
    const conv = "00000000-0000-0000-0000-000000000000";
    try {
      await ai.onInbound(s.tenantId, conv, msg);
      expect(spy).toHaveBeenCalledTimes(1);
      await setTenantStatus(s.tenantId, "suspended");
      await ai.onInbound(s.tenantId, conv, msg);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      touch.mockRestore();
    }
  });

  it("item 24: two more salons made at once by an owner on trial: both start read-only (trial_ended); the first keeps its trial; a new owner gets one", async () => {
    const s = await salon();
    const rs = await Promise.all(["Second chair", "Third chair"].map((businessName) => call(h, "POST", "/tenants", { token: s.token, body: { businessName, timezone: "America/Toronto" } })));
    expect(rs.map((r) => r.status)).toEqual([201, 201]);
    for (const r of rs) {
      const id = r.body.tenant.id as string;
      expect([await status(id), (await tb(id))?.restricted_reason]).toEqual(["read_only", "trial_ended"]);
    }
    expect(await status(s.tenantId)).toBe("trial");
    const fresh = await salon();
    expect(await status(fresh.tenantId)).toBe("trial");
  });
});

/* =================================================================================================== access */

describe("access", () => {
  it("the PDF and invoices are owner-only (403 for manager, receptionist, staff), 404 for another salon's id or a made-up one, and still open while suspended", async () => {
    const s = await salon();
    await subscribe(s, "solo");
    const inv = (await invoices(s))[0];
    for (const role of ["manager", "receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      for (const url of [`/billing/invoices/${inv.id}/pdf`, "/billing/invoices", "/billing/subscription"])
        expect([role, url, (await call(h, "GET", url, { token: m.token })).status]).toEqual([role, url, 403]);
      expect([role, (await call(h, "PUT", "/billing/addons", { token: m.token, body: { metric: "sms", packs: 0 } })).status]).toEqual([role, 403]);
    }
    const other = await salon();
    await subscribe(other, "solo");
    expect((await call(h, "GET", `/billing/invoices/${inv.id}/pdf`, { token: other.token })).status).toBe(404);
    expect((await call(h, "GET", `/billing/invoices/${randomUUID()}/pdf`, { token: s.token })).status).toBe(404);
    await setTenantStatus(s.tenantId, "suspended");
    const pdf = await h.app.inject({ method: "GET", url: `/api/v1/billing/invoices/${inv.id}/pdf`, headers: { authorization: `Bearer ${s.token}` } });
    expect(pdf.statusCode).toBe(200);
    expect((await call(h, "GET", "/billing/invoices", { token: s.token })).body.data).toHaveLength(1);
  });

  it("/dev/billing: unknown checkouts and subscriptions are 404; a paid checkout can't be paid twice", async () => {
    expect((await call(h, "GET", "/dev/billing/cs_fake_nothing")).status).toBe(404);
    expect((await call(h, "POST", "/dev/billing/subscriptions/sub_fake_nothing/renew", { body: {} })).status).toBe(404);
    expect((await call(h, "POST", "/dev/billing/subscriptions/sub_fake_nothing/pay", { body: { provider: "razorpay" } })).status).toBe(404);
    const s = await salon();
    const path = await startCheckout(s, "solo");
    await pay(path);
    const again = await h.app.inject({ method: "GET", url: `${path}/pay` });
    expect([again.statusCode, again.headers.location]).toEqual([303, path]);
    expect(await allSubs(s.tenantId)).toHaveLength(1);
    expect(await invoices(s)).toHaveLength(1);
  });

  it("live mode: /dev/billing is 404, events signed with the fake secrets are refused, the configured secret is accepted", async () => {
    const live = await openHarness({ BILLING_MODE: "live", BILLING_STRIPE_WEBHOOK_SECRET: "whsec_qa16aLiveSecret00" });
    try {
      expect((await call(live, "GET", "/dev/billing/cs_fake_x")).status).toBe(404);
      expect((await call(live, "POST", "/dev/billing/subscriptions/sub_fake_x/renew", { body: {} })).status).toBe(404);
      expect((await call(live, "POST", "/dev/billing/subscriptions/sub_fake_x/pay", { body: {} })).status).toBe(404);
      const inject = (provider: string, ev: { body: Buffer; headers: Record<string, string> }) => live.app.inject({ method: "POST", url: `/api/v1/webhooks/${provider}`, headers: ev.headers, payload: ev.body });
      expect((await inject("stripe", signedStripeEvent(SECRET, "customer.created", { id: "cus_x" }))).statusCode).toBe(400);
      expect((await inject("stripe", signedStripeEvent("whsec_qa16aLiveSecret00", "customer.created", { id: "cus_x" }))).statusCode).toBe(200);
      // No Razorpay secret configured: nothing is accepted.
      expect((await inject("razorpay", signedRazorpayEvent(RZP, "subscription.charged", {}))).statusCode).toBe(400);
      // Checkout without provider keys: refused, not a fake page.
      const r = await register(live, { timezone: "America/Toronto" });
      const co = await call(live, "POST", "/billing/checkout", { token: r.token, body: { planCode: "solo" } });
      expect([409, 503]).toContain(co.status);
    } finally {
      await live.close();
    }
  });

  it("production refuses BILLING_MODE=fake at start-up", () => {
    expect(() => testEnv({ NODE_ENV: "production", BILLING_MODE: "fake" })).toThrow("BILLING_MODE=fake is for development and tests only");
  });
});
