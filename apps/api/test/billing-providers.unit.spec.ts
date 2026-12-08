// Phase 16 (Dev A), billing review: what the live adapters send (no network: the Stripe client is replaced). Items 3
// (Customer Portal), 9 (decreases without proration), 10 (cancel now), 14 (upgrades as pending updates), 7 (Razorpay's
// body key), 4 (billing_reason), B (a signed event with no data).
import { createHmac } from "node:crypto";
import { RazorpayBilling, StripeBilling } from "../src/modules/billing/providers";

function stripeWith(client: unknown) {
  const s = new StripeBilling({ secretKey: "sk_test_unit", webhookSecret: "whsec_unit" });
  Object.defineProperty(s, "client", { get: () => client });
  return s;
}

describe("StripeBilling", () => {
  it("an upgrade is a pending update (applied only once paid); a downgrade isn't prorated", async () => {
    let pending: unknown = null;
    const update = jest.fn(async (_id: string, _p: Record<string, unknown>) => ({ pending_update: pending }));
    const s = stripeWith({ subscriptions: { retrieve: async () => ({ metadata: {}, items: { data: [{ id: "si_1", price: { id: "price_a" } }] } }), update } });
    const req = { subscriptionId: "sub_1", currentPriceId: "price_a", priceId: "price_b", quantity: 1, planCode: "team", interval: "month" as const, amount: 1, currency: "CAD" };
    expect(await s.changePlan({ ...req, when: "now" })).toEqual({ applied: true });
    expect(update.mock.calls[0]![1]).toMatchObject({ payment_behavior: "pending_if_incomplete", proration_behavior: "always_invoice" });
    pending = { expires_at: 1 };
    expect(await s.changePlan({ ...req, when: "now" })).toEqual({ applied: false });
    await s.changePlan({ ...req, when: "period_end" });
    expect(update.mock.calls[2]![1]).toMatchObject({ proration_behavior: "none" });
    expect(update.mock.calls[2]![1]).not.toHaveProperty("payment_behavior");
  });

  it("quantities: increases prorated now, decreases and removals from the next period", async () => {
    const upd = jest.fn(async () => ({}));
    const del = jest.fn(async () => ({}));
    const create = jest.fn(async () => ({}));
    const s = stripeWith({
      subscriptions: { retrieve: async () => ({ items: { data: [{ id: "si_plan", price: { id: "price_plan" }, quantity: 2 }, { id: "si_staff", price: { id: "price_staff" }, quantity: 3 }, { id: "si_sms", price: { id: "price_sms" }, quantity: 1 }] } }) },
      subscriptionItems: { update: upd, del, create },
    });
    await s.syncAddons({ subscriptionId: "sub_1", items: [{ priceId: "price_staff", quantity: 1 }, { priceId: "price_sms", quantity: 0 }, { priceId: "price_wa", quantity: 2 }], plan: { priceId: "price_plan", quantity: 3 } });
    expect(upd).toHaveBeenCalledWith("si_staff", { quantity: 1, proration_behavior: "none" });
    expect(del).toHaveBeenCalledWith("si_sms", { proration_behavior: "none" });
    expect(create).toHaveBeenCalledWith({ subscription: "sub_1", price: "price_wa", quantity: 2, proration_behavior: "always_invoice" });
    expect(upd).toHaveBeenCalledWith("si_plan", { quantity: 3, proration_behavior: "always_invoice" });
  });

  it("the Customer Portal session and cancelling now", async () => {
    const sessions = jest.fn(async () => ({ url: "https://billing.stripe.com/p/session/x" }));
    const cancel = jest.fn(async () => ({}));
    const s = stripeWith({ billingPortal: { sessions: { create: sessions } }, subscriptions: { cancel } });
    expect(await s.portal({ customerId: "cus_1", subscriptionId: "sub_1", returnUrl: "https://app/settings/billing" })).toEqual({ url: "https://billing.stripe.com/p/session/x" });
    expect(sessions).toHaveBeenCalledWith({ customer: "cus_1", return_url: "https://app/settings/billing" });
    expect(await s.portal({ customerId: null, subscriptionId: null, returnUrl: "x" })).toEqual({ url: null });
    await s.cancelNow("sub_2");
    expect(cancel).toHaveBeenCalledWith("sub_2");
  });

  it("reads billing_reason; a signed event with no data object is ignored with a note", async () => {
    const Stripe = (await import("stripe")).default;
    const s = new StripeBilling({ secretKey: "", webhookSecret: "whsec_unit" });
    const sign = (payload: string) => ({ "stripe-signature": new Stripe("sk_test_signing_only").webhooks.generateTestHeaderString({ payload, secret: "whsec_unit" }) });
    const inv = JSON.stringify({ id: "evt_1", object: "event", type: "invoice.paid", created: 1, data: { object: { id: "in_1", billing_reason: "subscription_update", customer: "cus_1", total: 100 } } });
    expect(s.parseWebhook(Buffer.from(inv), sign(inv)).invoice?.billingReason).toBe("subscription_update");
    const none = JSON.stringify({ id: "evt_2", object: "event", type: "invoice.paid", created: 1 });
    expect(s.parseWebhook(Buffer.from(none), sign(none))).toMatchObject({ kind: "ignored", note: expect.stringContaining("no data") });
  });
});

describe("RazorpayBilling", () => {
  it("a replay key from the body; the checkout's subscription id is returned", async () => {
    const r = new RazorpayBilling({ keyId: "k", keySecret: "s", webhookSecret: "rzp_unit" });
    const body = JSON.stringify({ event: "subscription.charged", created_at: 1700000000, payload: { subscription: { entity: { id: "sub_9", status: "active" } }, payment: { entity: { id: "pay_9", amount: 100 } } } });
    const sig = createHmac("sha256", "rzp_unit").update(body).digest("hex");
    const e = r.parseWebhook(Buffer.from(body), { "x-razorpay-signature": sig });
    expect(e.bodyKey).toBe("subscription.charged:sub_9:pay_9:1700000000");
    expect(e.id).toBe(e.bodyKey);
    expect(e.invoice?.billingReason).toBe("subscription_cycle");
    expect(r.parseWebhook(Buffer.from(body), { "x-razorpay-signature": sig, "x-razorpay-event-id": "evt_h" }).id).toBe("evt_h");
    Object.defineProperty(r, "request", { value: async () => ({ id: "sub_new", short_url: "https://rzp.io/i/x" }) });
    expect(await r.createCheckout({ tenantId: "t", customerId: "cust_ours", priceId: "plan_1", quantity: 1, planCode: "solo", interval: "month", successUrl: "", cancelUrl: "", amount: 1, currency: "INR", key: "k" })).toEqual({ id: "sub_new", url: "https://rzp.io/i/x", subscriptionId: "sub_new" });
    expect(await r.portal()).toEqual({ url: null });
  });
});
