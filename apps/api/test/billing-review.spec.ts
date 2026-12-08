// Phase 16 (Dev A): the billing code review's fixes, one test (or more) per item (p16-devA-decisions.md, "Review").
// Items 2, 11, 17, 22 are the worker's (apps/worker/test/billing-review.spec.ts), 21 the web's (app/query.test.ts), the
// voice side of 12 the voice service's (apps/voice/test/billing-ai.spec.ts), the providers' own calls (9, 14, 3)
// billing-providers.unit.spec.ts.
import { type Tx, withTenant } from "@salon/db";
import { BillingService, invoiceDoc } from "../src/modules/billing/billing.service";
import { type FakeSub, razorpaySubEntity, signedRazorpayEvent, signedStripeEvent, stripeInvoiceObject, stripeSubObject } from "../src/modules/billing/fake";
import { clientFacing, NotifyService } from "../src/modules/messaging/notify.service";
import { WaAiService } from "../src/modules/ai/wa-ai.service";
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
const nowSec = () => Math.floor(Date.now() / 1000);
const salon = async (timezone = "America/Toronto") => {
  const r = await register(h, { timezone });
  return { token: r.token as string, tenantId: r.body.tenant.id as string, userId: r.body.user.id as string };
};
async function checkout(s: { token: string }, planCode: string) {
  const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode } });
  expect(co.status).toBe(200);
  return new URL(co.body.url).pathname;
}
async function subscribe(s: { token: string }, planCode: string) {
  const pay = await h.app.inject({ method: "GET", url: `${await checkout(s, planCode)}/pay` });
  expect(pay.statusCode).toBe(303);
}
const hook = (provider: string, ev: { body: Buffer; headers: Record<string, string> }) =>
  h.app.inject({ method: "POST", url: `/api/v1/webhooks/${provider}`, headers: ev.headers, payload: ev.body });
const live = async (tenantId: string) => (await q(`SELECT * FROM subscriptions WHERE tenant_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1`, [tenantId]))[0];
const status = async (tenantId: string) => (await q(`SELECT status FROM tenants WHERE id = $1`, [tenantId]))[0].status as string;
const fakeSub = async (tenantId: string, provider: "stripe" | "razorpay" = "stripe") => (await svc.fakeFor(provider)!.sub((await live(tenantId)).provider_subscription_id))!;
const renew = (subId: string, fail = false, provider = "stripe") => call(h, "POST", `/dev/billing/subscriptions/${subId}/renew`, { body: { provider, fail } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A Stripe subscription the salon's customer pays, made by hand (not in the stand-in). */
const handSub = (base: FakeSub, id: string): FakeSub => ({ ...base, id, addons: {}, scheduled: null, status: "active" });

describe("item 1: cancelled is final", () => {
  it("equal timestamps, deletion first: the update after it is stale; the salon stays read-only", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const t = nowSec() + 30;
    expect((await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.deleted", stripeSubObject({ ...fs, status: "cancelled" }), t))).json().outcome).toBe("applied");
    expect((await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject(fs), t))).json().outcome).toBe("stale");
    // Later too: nothing but another deletion is looked at.
    expect((await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject(fs), t + 60))).json().outcome).toBe("stale");
    expect(await status(s.tenantId)).toBe("read_only");
    expect(await live(s.tenantId)).toBeUndefined();
  });

  it("equal timestamps, update first: the deletion still applies", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const t = nowSec() + 30;
    expect((await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject(fs), t))).json().outcome).toBe("applied");
    expect((await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.deleted", stripeSubObject({ ...fs, status: "cancelled" }), t))).json().outcome).toBe("applied");
    expect(await status(s.tenantId)).toBe("read_only");
  });

  it("delivered all at once (update, deletion, a paid invoice, a failure): it ends cancelled and read-only every time", async () => {
    const salons = await Promise.all([salon(), salon(), salon()]);
    for (const s of salons) await subscribe(s, "team");
    await Promise.all(
      salons.map(async (s) => {
        const fs = await fakeSub(s.tenantId);
        const t = nowSec() + 30;
        await Promise.all([
          hook("stripe", signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject(fs), t)),
          hook("stripe", signedStripeEvent(SECRET, "customer.subscription.deleted", stripeSubObject({ ...fs, status: "cancelled" }), t)),
          hook("stripe", signedStripeEvent(SECRET, "invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team"), t)),
          hook("stripe", signedStripeEvent(SECRET, "customer.subscription.updated", stripeSubObject({ ...fs, status: "active" }), t)),
        ]);
      }),
    );
    for (const s of salons) {
      expect(await status(s.tenantId)).toBe("read_only");
      expect((await q(`SELECT status FROM subscriptions WHERE tenant_id = $1`, [s.tenantId])).map((r) => r.status)).toEqual(["cancelled"]);
    }
  });
});

describe("item A: checkout.session.completed and customer.subscription.created together", () => {
  it("six salons, both events at once: every one ends active on its plan with one subscription", async () => {
    const salons = await Promise.all(Array.from({ length: 6 }, () => salon()));
    await Promise.all(
      salons.map(async (s, i) => {
        await checkout(s, "team"); // makes the salon's customer
        const cust = (await q(`SELECT provider_customer_id FROM tenant_billing WHERE tenant_id = $1`, [s.tenantId]))[0].provider_customer_id as string;
        const start = nowSec();
        const fs: FakeSub = { id: `sub_handA${i}_${s.tenantId.slice(0, 8)}`, provider: "stripe", customerId: cust, tenantId: s.tenantId, planCode: "team", interval: "month", priceId: "price_fake_team_month", quantity: 1, amount: 7900, currency: "CAD", addons: {}, periodStart: start, periodEnd: start + 30 * 86400, cancelAtPeriodEnd: false, status: "active", scheduled: null };
        await Promise.all([
          hook("stripe", signedStripeEvent(SECRET, "checkout.session.completed", { id: `cs_${i}`, object: "checkout.session", mode: "subscription", customer: cust, subscription: fs.id, metadata: { tenantId: s.tenantId } }, start)),
          hook("stripe", signedStripeEvent(SECRET, "customer.subscription.created", stripeSubObject(fs), start)),
        ]);
      }),
    );
    for (const s of salons) {
      expect(await status(s.tenantId)).toBe("active");
      const rows = await q(`SELECT status FROM subscriptions WHERE tenant_id = $1`, [s.tenantId]);
      expect(rows.map((r) => r.status)).toEqual(["active"]);
    }
  });

  it("an incomplete row whose invoice is paid is active (the invoice before the subscription's own events)", async () => {
    const s = await salon();
    await checkout(s, "team");
    const cust = (await q(`SELECT provider_customer_id FROM tenant_billing WHERE tenant_id = $1`, [s.tenantId]))[0].provider_customer_id as string;
    const start = nowSec();
    const fs: FakeSub = { id: `sub_inv_${s.tenantId.slice(0, 8)}`, provider: "stripe", customerId: cust, tenantId: s.tenantId, planCode: "team", interval: "month", priceId: "price_fake_team_month", quantity: 1, amount: 7900, currency: "CAD", addons: {}, periodStart: start, periodEnd: start + 30 * 86400, cancelAtPeriodEnd: false, status: "active", scheduled: null };
    expect((await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team", "subscription_create"), start))).json().outcome).toBe("applied");
    expect((await live(s.tenantId)).status).toBe("active");
    expect(await status(s.tenantId)).toBe("active");
  });
});

describe("item B: a signed Stripe event with no data object", () => {
  it("is answered 200, not applied", async () => {
    const payload = JSON.stringify({ id: "evt_nodata", object: "event", type: "customer.subscription.updated", created: nowSec() });
    const Stripe = (await import("stripe")).default;
    const sig = new Stripe("sk_test_signing_only").webhooks.generateTestHeaderString({ payload, secret: SECRET });
    const r = await h.app.inject({ method: "POST", url: "/api/v1/webhooks/stripe", headers: { "stripe-signature": sig, "content-type": "application/json" }, payload });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ received: true, handled: false });
  });
});

describe("item C: a failure older than a payment", () => {
  it("makes no open invoice row and leaves the salon active", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const t = nowSec();
    await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", stripeInvoiceObject(fs, 7900, "paid", "team"), t + 90));
    const old = stripeInvoiceObject(fs, 7900, "open", "team");
    expect((await hook("stripe", signedStripeEvent(SECRET, "invoice.payment_failed", old, t + 80))).json().outcome).toBe("stale");
    expect(await q(`SELECT 1 FROM platform_invoices WHERE tenant_id = $1 AND provider_invoice_id = $2`, [s.tenantId, old.id])).toEqual([]);
    expect(await status(s.tenantId)).toBe("active");
  });
});

describe("item 3: paying when past due, read-only or suspended", () => {
  it("POST /billing/portal from a suspended salon: the local portal pays the open invoice and the salon is active again", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    expect((await renew(fs.id, true)).status).toBe(200);
    expect(await status(s.tenantId)).toBe("past_due");
    // Checkout while past due points to the portal, not 409.
    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "solo" } });
    expect(co.status).toBe(200);
    expect(co.body).toMatchObject({ portal: true, url: expect.stringContaining("/dev/billing/portal/") });
    await q(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [s.tenantId]);
    await q(`UPDATE tenant_billing SET restricted_since = now(), restricted_reason = 'payment_failed', suspended_since = now() WHERE tenant_id = $1`, [s.tenantId]);
    await h.redis.del(...(await h.redis.keys(`mc:${s.tenantId}:*`)), "none");
    const p = await call(h, "POST", "/billing/portal", { token: s.token });
    expect(p.status).toBe(200);
    expect(p.body.provider).toBe("stripe");
    const path = new URL(p.body.url).pathname;
    const page = await h.app.inject({ method: "GET", url: path });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('id="pay"');
    const pay = await h.app.inject({ method: "GET", url: `${path}/pay` });
    expect(pay.statusCode).toBe(303);
    expect(await status(s.tenantId)).toBe("active");
    expect(await q(`SELECT status FROM platform_invoices WHERE tenant_id = $1 AND status = 'open'`, [s.tenantId])).toEqual([]);
    // The same invoice was paid (one failed renewal, one row), not a new one.
    expect((await q(`SELECT count(*)::int AS n FROM platform_invoices WHERE tenant_id = $1`, [s.tenantId]))[0].n).toBe(2);
  });

  it("Razorpay has no portal: url null; a salon with nothing to pay is 409 NO_SUBSCRIPTION", async () => {
    const r = await salon("Asia/Kolkata");
    expect((await call(h, "POST", "/billing/portal", { token: r.token })).body.code ?? (await call(h, "POST", "/billing/portal", { token: r.token })).body.error?.code).toBe("NO_SUBSCRIPTION");
    await subscribe(r, "solo");
    const p = await call(h, "POST", "/billing/portal", { token: r.token });
    expect(p.status).toBe(200);
    expect(p.body).toEqual({ url: null, provider: "razorpay" });
  });
});

describe("item 4: what lifts past due", () => {
  it("a small paid one-off (a proration) while the renewal is unpaid changes nothing; add-ons are refused while past due", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    await renew(fs.id, true);
    expect(await status(s.tenantId)).toBe("past_due");
    const small = stripeInvoiceObject(fs, 150, "paid", "proration", "subscription_update");
    expect((await hook("stripe", signedStripeEvent(SECRET, "invoice.paid", small, nowSec() + 5))).json().outcome).toBe("applied");
    expect(await status(s.tenantId)).toBe("past_due");
    const add = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 1 } });
    expect([add.status, add.body.error?.code]).toEqual([409, "PAST_DUE"]);
    // The renewal itself paid: back to active.
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/pay`, { body: { provider: "stripe" } });
    expect(await status(s.tenantId)).toBe("active");
  });
});

describe("item 5: Razorpay finds the salon by the subscription its checkout made", () => {
  it("stores the subscription id at checkout; the webhooks' customer is Razorpay's own, never ours", async () => {
    const r = await salon("Asia/Kolkata");
    const path = await checkout(r, "solo");
    const subId = path.split("/").pop()!;
    const tb = (await q(`SELECT provider_customer_id, pending_subscription_ids FROM tenant_billing WHERE tenant_id = $1`, [r.tenantId]))[0];
    expect(tb.pending_subscription_ids).toEqual([subId]);
    await h.app.inject({ method: "GET", url: `${path}/pay` });
    expect(await status(r.tenantId)).toBe("active");
    const row = await live(r.tenantId);
    expect(row.provider_subscription_id).toBe(subId);
    expect(row.provider_customer_id).toMatch(/^cust_fake_/);
    expect(row.provider_customer_id).not.toBe(tb.provider_customer_id);
  });
});

describe("item 6: add-on items", () => {
  it("Razorpay: packs are refused up front (409 PROVIDER_UNSUPPORTED); live mode: no add-on price is needed while none is used", async () => {
    const r = await salon("Asia/Kolkata");
    await subscribe(r, "solo");
    await q(`UPDATE plans SET features = jsonb_set(features, '{packs}', '{"sms": {"size": 500, "price": 9}}') WHERE code = 'solo'`);
    try {
      const add = await call(h, "PUT", "/billing/addons", { token: r.token, body: { metric: "sms", packs: 1 } });
      expect([add.status, add.body.error?.code]).toEqual([409, "PROVIDER_UNSUPPORTED"]);
    } finally {
      await q(`UPDATE plans SET features = jsonb_set(features, '{packs}', '{}') WHERE code = 'solo'`);
    }
    const lh = await openHarness({ BILLING_MODE: "live", BILLING_STRIPE_WEBHOOK_SECRET: "whsec_devAReviewLive000" });
    try {
      const ls = lh.app.get(BillingService) as unknown as { items(tx: Tx, t: string, p: unknown, pr: string, i: string): Promise<{ items: unknown[]; quantity: number }> };
      const s = await salon();
      const team = (await q(`SELECT * FROM plans WHERE code = 'team'`))[0];
      const plan = { ...team, providerPlanIds: { stripe: { month: "price_live_team" } }, priceMonthly: team.price_monthly, priceYearly: team.price_yearly };
      // Team bills extra staff, but the salon has none over the plan: no add-on price is looked up (none is set).
      const got = await withTenant(lh.prisma, s.tenantId, (tx) => ls.items(tx, s.tenantId, plan, "stripe", "month"));
      expect(got).toMatchObject({ items: [], quantity: 1 });
    } finally {
      await lh.close();
    }
  });
});

describe("item 7: Razorpay replays", () => {
  it("the same body under another event id (or none) is a duplicate; an event a day older than the newest applied is stale", async () => {
    const r = await salon("Asia/Kolkata");
    await subscribe(r, "solo");
    const fs = await fakeSub(r.tenantId, "razorpay");
    const t = nowSec() + 10;
    const payload = { subscription: { entity: razorpaySubEntity(fs) }, payment: { entity: { id: `pay_rv_${r.tenantId.slice(0, 6)}`, amount: 3900, currency: "INR" } } };
    const first = signedRazorpayEvent(RZP, "subscription.charged", payload, t, `evt_a_${r.tenantId.slice(0, 6)}`);
    expect((await hook("razorpay", first)).json().outcome).toBe("applied");
    const again = signedRazorpayEvent(RZP, "subscription.charged", payload, t, `evt_b_${r.tenantId.slice(0, 6)}`);
    expect((await hook("razorpay", again)).json()).toMatchObject({ duplicate: true });
    const { "x-razorpay-event-id": _drop, ...noId } = again.headers;
    expect((await hook("razorpay", { body: again.body, headers: noId })).json()).toMatchObject({ duplicate: true });
    const old = signedRazorpayEvent(RZP, "subscription.halted", { subscription: { entity: razorpaySubEntity(fs, "halted") } }, t - 2 * 86400);
    expect((await hook("razorpay", old)).json().outcome).toBe("stale");
    expect(await status(r.tenantId)).toBe("active");
  });
});

describe("item 8: extras pushed when the subscription first becomes live", () => {
  it("Razorpay (no checkout.session.completed): the quantities are pushed on activation", async () => {
    const r = await salon("Asia/Kolkata");
    await subscribe(r, "solo");
    for (let i = 0; i < 20 && !(await live(r.tenantId)).synced; i++) await wait(100);
    expect((await live(r.tenantId)).synced).toEqual({ quantity: 1 });
  });
});

describe("item 9: decreases at the period's end", () => {
  it("packs: the allowance keeps the most paid this period; a new period counts the new number", async () => {
    const s = await salon();
    await subscribe(s, "team");
    await q(`UPDATE plans SET features = jsonb_set(features, '{packs}', '{"sms": {"size": 100, "price": 5}}') WHERE code = 'team'`);
    try {
      expect((await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 3 } })).status).toBe(200);
      const down = await call(h, "PUT", "/billing/addons", { token: s.token, body: { metric: "sms", packs: 1 } });
      expect(down.status).toBe(200);
      expect(down.body.usage.find((u: { metric: string }) => u.metric === "sms").included).toBe(500 + 300);
      expect((await q(`SELECT packs, period_packs FROM billing_addons WHERE tenant_id = $1`, [s.tenantId]))[0]).toEqual({ packs: 1, period_packs: 3 });
      await renew((await fakeSub(s.tenantId)).id);
      expect((await q(`SELECT packs, period_packs FROM billing_addons WHERE tenant_id = $1`, [s.tenantId]))[0]).toEqual({ packs: 1, period_packs: 1 });
    } finally {
      await q(`UPDATE plans SET features = jsonb_set(features, '{packs}', '{}') WHERE code = 'team'`);
    }
  });
});

describe("item 10: a second paid subscription", () => {
  it("is cancelled at the provider at once, audited, shown to the admin; its invoices are ignored", async () => {
    const s = await salon();
    const one = await checkout(s, "team");
    const two = await checkout(s, "solo");
    await h.app.inject({ method: "GET", url: `${one}/pay` });
    await h.app.inject({ method: "GET", url: `${two}/pay` });
    const subs = await q(`SELECT provider_subscription_id, status, duplicate_at FROM subscriptions WHERE tenant_id = $1 ORDER BY created_at`, [s.tenantId]);
    expect(subs.map((x) => [x.status, x.duplicate_at !== null])).toEqual([["active", false], ["cancelled", true]]);
    const dup = subs[1].provider_subscription_id as string;
    expect((await svc.fakeFor("stripe")!.sub(dup))!.status).toBe("cancelled");
    expect((await q(`SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'billing.duplicate_subscription'`, [s.tenantId]))[0].diff).toMatchObject({ subscriptionId: dup, refund: "by hand" });
    expect((await svc.summaryFor(s.tenantId)).duplicates).toEqual([{ provider: "stripe", subscriptionId: dup, at: expect.any(String) }]);
    expect(await status(s.tenantId)).toBe("active");
    expect((await live(s.tenantId)).provider_subscription_id).not.toBe(dup);
  });

  it("an invoice of a subscription that isn't the salon's live one is ignored", async () => {
    const s = await salon();
    await subscribe(s, "team");
    const fs = await fakeSub(s.tenantId);
    const other = handSub(fs, `sub_other_${s.tenantId.slice(0, 8)}`);
    await q(`INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, status) VALUES ($1, 'stripe', $2, 'cancelled')`, [s.tenantId, other.id]);
    const r = await hook("stripe", signedStripeEvent(SECRET, "invoice.payment_failed", stripeInvoiceObject(other, 100, "open", "x"), nowSec() + 5));
    expect(r.json().outcome).toBe("ignored");
    expect(await status(s.tenantId)).toBe("active");
  });
});

describe("item 12: read-only sends nothing to clients", () => {
  it("a client's message is not sent (logged why); the team's notice still goes", async () => {
    const s = await salon();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Ada", lastName: "Reader", email: `ada_${s.tenantId.slice(0, 8)}@example.com` } });
    expect(c.status).toBe(201);
    await q(`UPDATE tenants SET status = 'read_only' WHERE id = $1`, [s.tenantId]);
    const notify = h.app.get(NotifyService);
    const ids = await withTenant(h.prisma, s.tenantId, async (tx) => [
      await notify.add(tx, s.tenantId, { event: "booking_confirmed", channel: "email", recipient: "ada@example.com", dedupeKey: `ro-client-${s.tenantId}`, body: "x", clientId: c.body.id }),
      await notify.add(tx, s.tenantId, { event: "staff_notice", channel: "email", recipient: "team@example.com", dedupeKey: `ro-team-${s.tenantId}`, body: "x" }),
    ]);
    const client = await notify.attempt(s.tenantId, ids[0]!, { once: true });
    expect(client).toMatchObject({ status: "failed", error: expect.stringContaining("read-only") });
    const team = await notify.attempt(s.tenantId, ids[1]!, { once: true });
    expect(team?.error ?? "").not.toContain("read-only");
  });

  it("decided by audience, not client id: a call link to a caller not on file is held; a team notice about a client goes", async () => {
    const s = await salon();
    const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Cal", lastName: "Ler", phone: "+14165550177" } });
    await q(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [s.tenantId]);
    const notify = h.app.get(NotifyService);
    const ids = await withTenant(h.prisma, s.tenantId, async (tx) => [
      await notify.add(tx, s.tenantId, { event: "call_link", channel: "sms", recipient: "+14165550123", dedupeKey: `aud-link-${s.tenantId}`, body: "x" }),
      await notify.add(tx, s.tenantId, { event: "inbox_reply", channel: "sms", recipient: "+14165550124", dedupeKey: `aud-inbox-${s.tenantId}`, body: "x" }),
      await notify.add(tx, s.tenantId, { event: "new_booking", channel: "email", recipient: "owner@example.com", dedupeKey: `aud-team-${s.tenantId}`, body: "x", clientId: c.body.id }),
    ]);
    for (const id of ids.slice(0, 2)) expect(await notify.attempt(s.tenantId, id!, { once: true })).toMatchObject({ status: "failed", error: expect.stringContaining("suspended") });
    expect((await notify.attempt(s.tenantId, ids[2]!, { once: true }))?.error ?? "").not.toContain("suspended");
  });

  it("clientFacing: every client-audience template event, marketing, untemplated client messages; not team events", () => {
    for (const e of ["call_link", "missed_call", "booking_confirmed", "payment_receipt", "campaign", "inbox_reply", "payment_link", "channel_test"]) expect([e, clientFacing(e, null)]).toEqual([e, true]);
    for (const e of ["new_booking", "low_stock", "daily_summary", "staff_schedule"]) expect([e, clientFacing(e, "c1")]).toEqual([e, false]);
    expect(clientFacing("something_else", "c1")).toBe(true);
    expect(clientFacing("something_else", null)).toBe(false);
  });

  it("WhatsApp: no AI reply while read-only", async () => {
    const s = await salon();
    const ai = h.app.get(WaAiService) as unknown as { available: boolean; answer: (...a: unknown[]) => Promise<void>; onInbound: WaAiService["onInbound"] };
    await q(`INSERT INTO wa_accounts (tenant_id, phone_number_id, waba_id, display_number, status, ai_replies) VALUES ($1, $2, 'waba_ro', '+15550001111', 'connected', true)`, [s.tenantId, `pn_ro_${s.tenantId.slice(0, 8)}`]);
    const spy = jest.spyOn(ai, "answer").mockResolvedValue(undefined);
    const touch = jest.spyOn(ai as unknown as { touch: () => Promise<boolean> }, "touch").mockResolvedValue(false);
    const msg = { id: "wamid.ro", from: "15550002222", type: "text", text: "can I book?" } as never;
    const conv = "00000000-0000-0000-0000-000000000000";
    try {
      // On trial the AI answers (the control), read-only it doesn't.
      await ai.onInbound(s.tenantId, conv, msg);
      expect(spy).toHaveBeenCalledTimes(1);
      await q(`UPDATE tenants SET status = 'read_only' WHERE id = $1`, [s.tenantId]);
      await ai.onInbound(s.tenantId, conv, msg);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      touch.mockRestore();
    }
  });
});

describe("item 13: AI minutes", () => {
  it("browser test calls and machine-answered outbound calls aren't counted; each other call's started minute is", async () => {
    const s = await salon();
    const ins = (direction: string, provider: string, answeredBy: string | null, dur: number) =>
      q(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, answered_by, duration_s) VALUES ($1, $2::"Direction", 'a', 'b', $3::"PhoneProvider", 'completed', $4, $5)`, [s.tenantId, direction, provider, answeredBy, dur]);
    await ins("inbound", "browser", "ai", 600);
    await ins("outbound", "twilio", "machine", 90);
    await ins("inbound", "twilio", "ai", 61);
    await ins("outbound", "twilio", "human", 30);
    const sum = await call(h, "GET", "/billing/subscription", { token: s.token });
    expect(sum.body.usage.find((u: { metric: string }) => u.metric === "aiMinutes").used).toBe(2 + 1);
  });
});

describe("item 14: upgrades only once paid", () => {
  it("a declined card leaves the plan as it was (409 PAYMENT_DECLINED) and writes no audit row", async () => {
    const s = await salon();
    await subscribe(s, "solo");
    const fs = await fakeSub(s.tenantId);
    expect((await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/card`, { body: { provider: "stripe", fails: true } })).status).toBe(200);
    const up = await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } });
    expect([up.status, up.body.error?.code]).toEqual([409, "PAYMENT_DECLINED"]);
    expect((await q(`SELECT p.code FROM tenants t JOIN plans p ON p.id = t.plan_id WHERE t.id = $1`, [s.tenantId]))[0].code).toBe("solo");
    expect(await q(`SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'billing.plan_changed'`, [s.tenantId])).toEqual([]);
    await call(h, "POST", `/dev/billing/subscriptions/${fs.id}/card`, { body: { provider: "stripe", fails: false } });
    expect((await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } })).status).toBe(200);
    expect(await q(`SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'billing.plan_changed'`, [s.tenantId])).toHaveLength(1);
  });
});

describe("item 15: undoing a downgrade", () => {
  it("sends back the price paid before it (a grandfathered one), not today's", async () => {
    const s = await salon();
    await subscribe(s, "team");
    for (let i = 0; i < 30 && !(await live(s.tenantId)).synced; i++) await wait(100); // the checkout's own sync done
    const fs = await fakeSub(s.tenantId);
    // Bought before a price change: the stand-in and the row both carry the old price.
    await h.redis.set(`devbill:sub:${fs.id}`, JSON.stringify({ ...fs, priceId: "price_old_team_month" }), "KEEPTTL");
    await q(`UPDATE subscriptions SET provider_price_id = 'price_old_team_month' WHERE provider_subscription_id = $1`, [fs.id]);
    const spy = jest.spyOn(svc.fakeFor("stripe")!, "changePlan");
    try {
      expect((await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "solo" } })).status).toBe(200);
      expect((await live(s.tenantId)).pending_from_price_id).toBe("price_old_team_month");
      expect((await call(h, "POST", "/billing/change-plan", { token: s.token, body: { planCode: "team" } })).status).toBe(200);
      expect(spy.mock.calls.at(-1)![0]).toMatchObject({ priceId: "price_old_team_month", when: "period_end" });
      expect((await live(s.tenantId)).pending_from_price_id).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("item 16: the PDF's discount", () => {
  it("adds a Discount line (subtotal − total before tax) when there is one", () => {
    const base = { number: "SC-1", status: "paid", currency: "CAD", issuedAt: new Date("2026-12-01"), paidAt: new Date("2026-12-01"), periodStart: null, periodEnd: null, lines: [], provider: "stripe" };
    const doc = invoiceDoc("Salon CRM", { name: "Glow", locale: "en", country: "CA" }, { ...base, subtotal: "100.00", tax: "5.00", amount: "95.00" });
    expect(doc.totals.map((r) => r.label)).toEqual(["Subtotal", "Discount", "Tax", "Total"]);
    expect(doc.totals[1]!.value).toMatch(/^-.*10\.00/);
    const none = invoiceDoc("Salon CRM", { name: "Glow", locale: "en", country: "CA" }, { ...base, subtotal: "100.00", tax: "0", amount: "100.00" });
    expect(none.totals.map((r) => r.label)).toEqual(["Subtotal", "Total"]);
  });
});

describe("items 18 and D: plan currencies and prices", () => {
  it("only CAD, USD and INR; a price of 0 is refused", async () => {
    const actor = { userId: (await salon()).userId, ip: null };
    await expect(svc.createPlan({ code: `jpy_${Date.now().toString(36)}`, name: "Yen", currency: "JPY" as "CAD", monthlyPrice: 5000, limits: {} }, actor)).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
    await expect(svc.createPlan({ code: `free_${Date.now().toString(36)}`, name: "Free", currency: "USD", monthlyPrice: 0, limits: {} }, actor)).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
    const solo = (await q(`SELECT id FROM plans WHERE code = 'solo'`))[0].id as string;
    await expect(svc.updatePlan(solo, { monthlyPrice: 0 }, actor)).rejects.toMatchObject({ response: { code: "VALIDATION_ERROR" } });
  });
});

describe("item 19: TENANT_MISMATCH", () => {
  it("is answered 200 handled:false and nothing is applied", async () => {
    const a = await salon();
    const b = await salon();
    await subscribe(a, "team");
    const fa = await fakeSub(a.tenantId);
    const r = await hook("stripe", signedStripeEvent(SECRET, "customer.subscription.deleted", stripeSubObject({ ...fa, tenantId: b.tenantId, status: "cancelled" })));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ received: true, handled: false, reason: "TENANT_MISMATCH" });
    expect(await status(a.tenantId)).toBe("active");
  });
});

describe("item 23: grants", () => {
  it("app_billing_scan isn't app_user's; app_plan_subscribers (counts only) is", async () => {
    const r = await q(`SELECT has_function_privilege('app_user', 'app_billing_scan(uuid, int)', 'EXECUTE') AS scan, has_function_privilege('app_user', 'app_plan_subscribers(uuid)', 'EXECUTE') AS subs`);
    expect(r[0]).toEqual({ scan: false, subs: true });
    await expect(h.prisma.$queryRaw`SELECT * FROM app_billing_scan(NULL::uuid, 1)`).rejects.toThrow(/permission denied/);
  });
});

describe("item 24: one free trial per owner", () => {
  it("a second salon starts read-only with no trial; its billing answers, writes are 402", async () => {
    const s = await salon();
    const second = await call(h, "POST", "/tenants", { token: s.token, body: { businessName: "Second chair", timezone: "America/Toronto" } });
    expect(second.status).toBe(201);
    const id = second.body.tenant.id as string;
    expect(await status(id)).toBe("read_only");
    expect((await q(`SELECT restricted_reason FROM tenant_billing WHERE tenant_id = $1`, [id]))[0].restricted_reason).toBe("trial_ended");
    const tok = second.body.accessToken as string;
    expect((await call(h, "GET", "/billing/plans", { token: tok })).status).toBe(200);
    expect((await call(h, "POST", "/billing/checkout", { token: tok, body: { planCode: "solo" } })).status).toBe(200);
    expect((await call(h, "POST", "/clients", { token: tok, body: { firstName: "No", lastName: "Trial" } })).status).toBe(402);
    expect((await q(`SELECT trial_used_at IS NOT NULL AS used FROM users WHERE id = $1`, [s.userId]))[0].used).toBe(true);
  });
});

describe("item 25: lifting a past-due salon", () => {
  it("restarts the grace period from now, recorded in the audit row", async () => {
    const s = await salon();
    await subscribe(s, "team");
    await renew((await fakeSub(s.tenantId)).id, true);
    await q(`UPDATE tenant_billing SET past_due_since = now() - interval '6 days' WHERE tenant_id = $1`, [s.tenantId]);
    const before = Date.now();
    const out = await svc.setStatus(s.tenantId, { status: "active" }, { userId: s.userId, ip: null });
    expect(out.status).toBe("past_due");
    expect(new Date(out.dunning.pastDueSince!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    const a = (await q(`SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.billing.status_changed' ORDER BY created_at DESC LIMIT 1`, [s.tenantId]))[0];
    expect(a.diff).toMatchObject({ graceRestartedAt: expect.any(String) });
  });
});

describe("item 11: the 'suspended on' date", () => {
  it("day 14 from the first failure; after a long gap, never sooner than 3 days after it became read-only", async () => {
    const s = await salon();
    await q(`UPDATE tenants SET status = 'read_only' WHERE id = $1`, [s.tenantId]);
    await q(`INSERT INTO tenant_billing (tenant_id, past_due_since, restricted_since, restricted_reason) VALUES ($1, '2027-05-01T00:00:00Z', '2027-05-08T00:00:00Z', 'payment_failed')
             ON CONFLICT (tenant_id) DO UPDATE SET past_due_since = EXCLUDED.past_due_since, restricted_since = EXCLUDED.restricted_since, restricted_reason = EXCLUDED.restricted_reason`, [s.tenantId]);
    expect((await svc.summaryFor(s.tenantId)).dunning.suspendsAt).toBe("2027-05-15T00:00:00.000Z");
    await q(`UPDATE tenant_billing SET restricted_since = '2027-05-31T00:00:00Z' WHERE tenant_id = $1`, [s.tenantId]);
    expect((await svc.summaryFor(s.tenantId)).dunning.suspendsAt).toBe("2027-06-03T00:00:00.000Z");
  });
});

describe("item 17: the API's re-sync job", () => {
  it("a billing-sync job pushes the salon's quantities and records them", async () => {
    const s = await salon();
    await subscribe(s, "team");
    await q(`UPDATE subscriptions SET synced = NULL WHERE tenant_id = $1`, [s.tenantId]);
    const q2 = (svc as unknown as { syncQ: { queue: { add: (n: string, d: unknown) => Promise<unknown> } } }).syncQ;
    await q2.queue.add("sync", { tenantId: s.tenantId });
    for (let i = 0; i < 30 && !(await live(s.tenantId)).synced; i++) await wait(100);
    expect((await live(s.tenantId)).synced).toEqual({ quantity: 1, staff: 0 });
  });
});
