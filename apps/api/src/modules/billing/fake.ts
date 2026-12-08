// BILLING_MODE=fake (Phase 16, Dev A): the platform's Stripe / Razorpay played locally, as PAYMENTS_MODE=fake plays the
// salons' own (../payments/fake.ts). No network: customers, checkouts and subscriptions live in Redis; every change
// is answered the way the provider answers it, with its webhook events, signed with the platform's webhook secret in
// the provider's own format and sent through the real webhook path (so the signature checks that run live run here).
// Test-only controls (renew a period, fail a renewal, retry it) are at /dev/billing (billing.controller.ts).
import { createHmac, randomBytes } from "node:crypto";
import type { BillingInterval, BillingProviderName } from "@salon/shared";
import type { Redis } from "ioredis";
import Stripe from "stripe";
import { randomToken } from "../../common/crypto";
import type { BillingProvider, CheckoutRequest, PriceRequest } from "./providers";

const TTL = 60 * 24 * 3600;
const CO = (id: string) => `devbill:co:${id}`;
const SUB = (id: string) => `devbill:sub:${id}`;
const PORTAL = (id: string) => `devbill:portal:${id}`;

export interface FakePortal {
  id: string;
  provider: BillingProviderName;
  subscriptionId: string | null;
  returnUrl: string;
}

export interface FakeCheckout extends CheckoutRequest {
  id: string;
  provider: BillingProviderName;
  state: "open" | "paid";
}

export interface FakeSub {
  id: string;
  provider: BillingProviderName;
  customerId: string;
  tenantId: string;
  planCode: string;
  interval: BillingInterval;
  priceId: string;
  quantity: number;
  /** Minor units charged each period for the plan item. */
  amount: number;
  currency: string;
  addons: Record<string, number>;
  periodStart: number;
  periodEnd: number;
  cancelAtPeriodEnd: boolean;
  status: "active" | "past_due" | "cancelled";
  /** Razorpay keeps the old plan until the cycle ends (schedule_change_at cycle_end). */
  scheduled: { priceId: string; quantity: number; planCode: string; interval: BillingInterval; amount: number } | null;
  /** Stripe: the renewal invoice that failed, paid later through the portal or a retry (the same invoice). */
  openInvoice?: { id: string; amount: number; description: string } | null;
  /** Test control: the card on file declines (an upgrade's pending update is then not applied). */
  cardFails?: boolean;
}

/** Sends a signed event body through the real webhook handler. */
export type Deliver = (provider: BillingProviderName, body: Buffer, headers: Record<string, string>) => Promise<unknown>;

const nowSec = () => Math.floor(Date.now() / 1000);
/** One period on from `from` (seconds), in UTC calendar months / years. */
export function addInterval(from: number, interval: BillingInterval): number {
  const d = new Date(from * 1000);
  if (interval === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return Math.floor(d.getTime() / 1000);
}

/* ------------------------------------------------------------ signed events */

/** A Stripe event, signed the way Stripe signs (`Stripe-Signature: t=…,v1=…`). */
export function signedStripeEvent(secret: string, type: string, object: Record<string, unknown>, created = nowSec(), id = `evt_fake_${randomToken(9)}`) {
  const payload = JSON.stringify({ id, object: "event", type, created, data: { object } });
  const signature = new Stripe("sk_test_signing_only").webhooks.generateTestHeaderString({ payload, secret });
  return { body: Buffer.from(payload), headers: { "stripe-signature": signature, "content-type": "application/json" } };
}

/** A Razorpay event, signed the way Razorpay signs (`X-Razorpay-Signature`: hex HMAC-SHA256 of the body). */
export function signedRazorpayEvent(secret: string, event: string, payload: Record<string, unknown>, created = nowSec(), id = `evt_fake_${randomToken(9)}`) {
  const body = JSON.stringify({ entity: "event", event, contains: Object.keys(payload), created_at: created, payload });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return { body: Buffer.from(body), headers: { "x-razorpay-signature": signature, "x-razorpay-event-id": id, "content-type": "application/json" } };
}

/** The Stripe Subscription object for a fake subscription (API version 2025-03-31+: the period is on the items). */
export function stripeSubObject(s: FakeSub): Record<string, unknown> {
  const item = (price: string, quantity: number) => ({
    id: `si_${price}`.slice(0, 60),
    object: "subscription_item",
    price: { id: price, object: "price", recurring: { interval: s.interval } },
    quantity,
    current_period_start: s.periodStart,
    current_period_end: s.periodEnd,
  });
  return {
    id: s.id,
    object: "subscription",
    customer: s.customerId,
    status: s.status === "cancelled" ? "canceled" : s.status,
    cancel_at_period_end: s.cancelAtPeriodEnd,
    canceled_at: s.status === "cancelled" ? nowSec() : null,
    metadata: { tenantId: s.tenantId, plan: s.planCode, interval: s.interval },
    items: { object: "list", data: [item(s.priceId, s.quantity), ...Object.entries(s.addons).filter(([, q]) => q > 0).map(([p, q]) => item(p, q))] },
  };
}

/** A Stripe Invoice object for a fake subscription's charge. */
export function stripeInvoiceObject(s: FakeSub, amount: number, status: "paid" | "open", description: string, billingReason = "subscription_cycle", id = `in_fake_${randomToken(9)}`) {
  return {
    id,
    billing_reason: billingReason,
    object: "invoice",
    number: null,
    status,
    customer: s.customerId,
    currency: s.currency.toLowerCase(),
    subtotal: amount,
    total: amount,
    total_excluding_tax: amount,
    amount_paid: status === "paid" ? amount : 0,
    hosted_invoice_url: null,
    parent: { type: "subscription_details", subscription_details: { subscription: s.id, metadata: { tenantId: s.tenantId, plan: s.planCode } } },
    lines: { object: "list", data: [{ description, quantity: s.quantity, amount, period: { start: s.periodStart, end: s.periodEnd } }] },
  };
}

/** The Razorpay subscription entity for a fake subscription. */
export function razorpaySubEntity(s: FakeSub, status?: string): Record<string, unknown> {
  return {
    id: s.id,
    entity: "subscription",
    plan_id: s.priceId,
    customer_id: s.customerId,
    status: status ?? (s.status === "cancelled" ? "cancelled" : s.status === "past_due" ? "pending" : "active"),
    current_start: s.periodStart,
    current_end: s.periodEnd,
    ended_at: s.status === "cancelled" ? nowSec() : null,
    quantity: s.quantity,
    cancel_at_cycle_end: s.cancelAtPeriodEnd,
    notes: { tenantId: s.tenantId, plan: s.planCode, interval: s.interval },
  };
}

/* ---------------------------------------------------------------- stand-in */

export class FakeBilling implements BillingProvider {
  /** Set by BillingService once it exists (it receives the events this sends). */
  deliver: Deliver = async () => undefined;

  constructor(
    private readonly real: BillingProvider,
    private readonly redis: Redis,
    private readonly secret: string,
    private readonly checkoutUrl: (id: string) => string,
  ) {}

  get name() {
    return this.real.name;
  }

  parseWebhook(raw: Buffer, headers: Record<string, string | string[] | undefined>) {
    return this.real.parseWebhook(raw, headers);
  }

  async createCustomer() {
    return { id: `${this.name === "stripe" ? "cus" : "cust"}_fake_${randomToken(10)}` };
  }

  async createCheckout(i: CheckoutRequest) {
    // Razorpay makes the subscription at once (status "created") and its link is the subscription's short_url; Stripe
    // makes a Checkout Session and the subscription only when it is paid.
    const id = `${this.name === "stripe" ? "cs" : "sub"}_fake_${randomToken(12)}`;
    const c: FakeCheckout = { ...i, id, provider: this.name, state: "open" };
    await this.redis.set(CO(id), JSON.stringify(c), "EX", 6 * 3600);
    return { id, url: this.checkoutUrl(id), subscriptionId: this.name === "razorpay" ? id : null };
  }

  /** The stand-in for Stripe's Customer Portal: a local page that pays the open invoice. Razorpay has none (as live). */
  async portal(i: { customerId: string | null; subscriptionId: string | null; returnUrl: string }) {
    if (this.name === "razorpay") return { url: null };
    const id = `bps_fake_${randomToken(12)}`;
    const p: FakePortal = { id, provider: this.name, subscriptionId: i.subscriptionId, returnUrl: i.returnUrl };
    await this.redis.set(PORTAL(id), JSON.stringify(p), "EX", 3600);
    return { url: this.checkoutUrl(`portal/${id}`) };
  }

  async portalSession(id: string): Promise<FakePortal | null> {
    const raw = await this.redis.get(PORTAL(id));
    return raw ? (JSON.parse(raw) as FakePortal) : null;
  }

  /** Ends the subscription now, and says so (Stripe customer.subscription.deleted / Razorpay subscription.cancelled). */
  async cancelNow(subscriptionId: string) {
    const s = await this.sub(subscriptionId);
    if (!s || s.status === "cancelled") return;
    s.status = "cancelled";
    s.cancelAtPeriodEnd = false;
    await this.save(s);
    if (this.name === "stripe") await this.stripe("customer.subscription.deleted", stripeSubObject(s));
    else await this.razorpay("subscription.cancelled", { subscription: { entity: razorpaySubEntity(s) } });
  }

  /** Test control: the card on file declines from now (or works again). */
  async setCard(subscriptionId: string, fails: boolean): Promise<FakeSub | null> {
    const s = await this.sub(subscriptionId);
    if (!s) return null;
    s.cardFails = fails;
    await this.save(s);
    return s;
  }

  async checkout(id: string): Promise<FakeCheckout | null> {
    const raw = await this.redis.get(CO(id));
    return raw ? (JSON.parse(raw) as FakeCheckout) : null;
  }

  async sub(id: string): Promise<FakeSub | null> {
    const raw = await this.redis.get(SUB(id));
    return raw ? (JSON.parse(raw) as FakeSub) : null;
  }

  private async save(s: FakeSub) {
    await this.redis.set(SUB(s.id), JSON.stringify(s), "EX", TTL);
  }

  private async send(e: { body: Buffer; headers: Record<string, string> }) {
    await this.deliver(this.name, e.body, e.headers);
  }

  private stripe(type: string, object: Record<string, unknown>) {
    return this.send(signedStripeEvent(this.secret, type, object));
  }

  private razorpay(event: string, payload: Record<string, unknown>) {
    return this.send(signedRazorpayEvent(this.secret, event, payload));
  }

  private async charged(s: FakeSub, amount: number, description: string, reason = "subscription_cycle", invoiceId?: string) {
    if (this.name === "stripe") await this.stripe("invoice.paid", stripeInvoiceObject(s, amount, "paid", description, reason, invoiceId));
    else
      await this.razorpay("subscription.charged", {
        subscription: { entity: razorpaySubEntity(s) },
        payment: { entity: { id: `pay_fake_${randomToken(9)}`, invoice_id: `inv_fake_${randomToken(9)}`, amount, currency: s.currency, status: "captured", customer_id: s.customerId } },
      });
  }

  private async updated(s: FakeSub, razorpayEvent = "subscription.updated") {
    if (this.name === "stripe") await this.stripe("customer.subscription.updated", stripeSubObject(s));
    else await this.razorpay(razorpayEvent, { subscription: { entity: razorpaySubEntity(s) } });
  }

  /** The local checkout page's Pay: the provider makes the subscription, charges the first period and says so. */
  async completeCheckout(id: string): Promise<FakeCheckout | null> {
    const c = await this.checkout(id);
    if (!c || c.state !== "open") return c;
    await this.redis.set(CO(id), JSON.stringify({ ...c, state: "paid" }), "KEEPTTL");
    const start = nowSec();
    const s: FakeSub = {
      // Razorpay: the subscription the checkout made; its customer is one Razorpay makes now, never ours (review item 5).
      id: this.name === "razorpay" ? c.id : `sub_fake_${randomToken(12)}`,
      provider: this.name,
      customerId: this.name === "razorpay" ? `cust_fake_${randomToken(10)}` : c.customerId,
      tenantId: c.tenantId,
      planCode: c.planCode,
      interval: c.interval,
      priceId: c.priceId,
      quantity: c.quantity,
      amount: c.amount,
      currency: c.currency,
      addons: {},
      periodStart: start,
      periodEnd: addInterval(start, c.interval),
      cancelAtPeriodEnd: false,
      status: "active",
      scheduled: null,
    };
    await this.save(s);
    if (this.name === "stripe") {
      await this.stripe("checkout.session.completed", {
        id: c.id,
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        customer: c.customerId,
        subscription: s.id,
        client_reference_id: c.tenantId,
        metadata: { tenantId: c.tenantId, plan: c.planCode, interval: c.interval },
      });
      await this.stripe("customer.subscription.created", stripeSubObject(s));
    } else {
      await this.razorpay("subscription.activated", { subscription: { entity: razorpaySubEntity(s) } });
    }
    await this.charged(s, s.amount, `${c.planCode} (${c.interval})`, "subscription_create");
    return { ...c, state: "paid" };
  }

  async changePlan(i: Parameters<BillingProvider["changePlan"]>[0]) {
    const s = await this.sub(i.subscriptionId);
    if (!s) return { applied: true };
    if (this.name === "razorpay" && i.when === "period_end") {
      s.scheduled = { priceId: i.priceId, quantity: i.quantity, planCode: i.planCode, interval: i.interval, amount: i.amount };
      await this.save(s);
      return { applied: true };
    }
    // Stripe's pending update (payment_behavior pending_if_incomplete): a declined card leaves the subscription as it was.
    if (this.name === "stripe" && i.when === "now" && s.cardFails) return { applied: false };
    const before = s.amount;
    const fraction = Math.max(0, Math.min(1, (s.periodEnd - nowSec()) / Math.max(1, s.periodEnd - s.periodStart)));
    const newInterval = i.interval !== s.interval;
    Object.assign(s, { priceId: i.priceId, quantity: i.quantity, planCode: i.planCode, amount: i.amount, scheduled: null });
    if (newInterval) {
      // A new interval starts a new billing period at once (Stripe resets the billing cycle anchor).
      s.interval = i.interval;
      s.periodStart = nowSec();
      s.periodEnd = addInterval(s.periodStart, i.interval);
    }
    await this.save(s);
    await this.updated(s);
    // Upgrade: Stripe invoices the prorated difference at once ("always_invoice").
    if (i.when === "now") await this.charged(s, newInterval ? i.amount : Math.max(0, Math.round((i.amount - before) * fraction)), `${i.planCode} (prorated)`, "subscription_update");
    return { applied: true };
  }

  async syncAddons(i: Parameters<BillingProvider["syncAddons"]>[0]) {
    const s = await this.sub(i.subscriptionId);
    if (!s) return;
    if (this.name === "razorpay") return this.real.syncAddons(i);
    for (const it of i.items) s.addons[it.priceId] = it.quantity;
    if (i.plan.priceId === s.priceId) s.quantity = i.plan.quantity;
    await this.save(s);
    await this.updated(s);
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean) {
    if (this.name === "razorpay" && !cancel) return this.real.setCancelAtPeriodEnd(subscriptionId, cancel);
    const s = await this.sub(subscriptionId);
    if (!s) return;
    s.cancelAtPeriodEnd = cancel;
    await this.save(s);
    await this.updated(s);
  }

  /** A stand-in price id (letters, digits and _ only, as plans.provider_plan_ids allows); nothing is sent anywhere. */
  async createPrice(i: PriceRequest) {
    return { id: `${this.name === "stripe" ? "price" : "plan"}_fake_${i.planCode}_${i.interval}_${randomBytes(5).toString("hex")}` };
  }

  /**
   * Test control: the period ends. A subscription set to cancel ends; otherwise the next period starts and is charged,
   * or (fail) the charge fails and the subscription goes past due, as the provider's automatic renewal does.
   */
  async renew(subscriptionId: string, fail = false): Promise<FakeSub | null> {
    const s = await this.sub(subscriptionId);
    if (!s || s.status === "cancelled") return s;
    if (s.cancelAtPeriodEnd) {
      s.status = "cancelled";
      await this.save(s);
      if (this.name === "stripe") await this.stripe("customer.subscription.deleted", stripeSubObject(s));
      else await this.razorpay("subscription.cancelled", { subscription: { entity: razorpaySubEntity(s) } });
      return s;
    }
    if (s.scheduled) {
      Object.assign(s, { priceId: s.scheduled.priceId, quantity: s.scheduled.quantity, planCode: s.scheduled.planCode, interval: s.scheduled.interval, amount: s.scheduled.amount });
      s.scheduled = null;
    }
    s.periodStart = s.periodEnd;
    s.periodEnd = addInterval(s.periodStart, s.interval);
    if (fail) {
      s.status = "past_due";
      await this.save(s);
      if (this.name === "stripe") {
        s.openInvoice = { id: `in_fake_${randomToken(9)}`, amount: s.amount, description: `${s.planCode} (${s.interval})` };
        await this.save(s);
        await this.stripe("invoice.payment_failed", stripeInvoiceObject(s, s.amount, "open", s.openInvoice.description, "subscription_cycle", s.openInvoice.id));
        await this.updated(s);
      } else {
        await this.razorpay("subscription.pending", {
          subscription: { entity: razorpaySubEntity(s, "pending") },
          payment: { entity: { id: `pay_fake_${randomToken(9)}`, amount: s.amount, currency: s.currency, status: "failed", customer_id: s.customerId } },
        });
      }
      return s;
    }
    s.status = "active";
    await this.save(s);
    await this.updated(s, "subscription.updated");
    await this.charged(s, s.amount, `${s.planCode} (${s.interval})`);
    return s;
  }

  /** Test control: a past-due subscription's retry (or a new card) succeeds. */
  async paySucceeds(subscriptionId: string): Promise<FakeSub | null> {
    const s = await this.sub(subscriptionId);
    if (!s || s.status !== "past_due") return s;
    s.status = "active";
    // Stripe: the same renewal invoice is paid (not a new one).
    const open = s.openInvoice ?? null;
    s.openInvoice = null;
    s.cardFails = false;
    await this.save(s);
    await this.charged(s, open?.amount ?? s.amount, open?.description ?? `${s.planCode} (${s.interval})`, "subscription_cycle", open?.id);
    await this.updated(s);
    return s;
  }
}
