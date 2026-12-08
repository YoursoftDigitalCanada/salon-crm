// The platform's billing providers (Phase 16, Dev A): Stripe Billing first (Canada), Razorpay Subscriptions for India,
// behind one interface (PLAN.md §0 "SaaS billing"). Adapted from the voice-agent repo's payments module
// (apps/api/src/modules/payments/providers/{payment-provider.interface,stripe.provider,razorpay.provider}.ts) and its
// billing module (billing/{subscription,stripe-webhook}.service.ts): the same calls and settings (Checkout Session in
// subscription mode with the tenant in metadata, proration_behavior "always_invoice" on a plan change, cancel at the
// period's end, add-on items synced by quantity, Razorpay's subscription links and event names). Unlike the salons' own
// payments (../payments/providers.ts), these use the platform's keys (BILLING_* env). Only the webhook checks run in
// tests: the network calls are replaced by the local stand-in (fake.ts) when BILLING_MODE=fake.
import { createHmac } from "node:crypto";
import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { BillingInterval, BillingProviderName } from "@salon/shared";
import Stripe from "stripe";
import { safeEqual } from "../../common/crypto";

export type ProviderSubStatus = "trialing" | "active" | "past_due" | "cancelled" | "incomplete";

/** A provider's subscription, reduced to what billing needs. */
export interface ProviderSubscription {
  id: string;
  customerId: string | null;
  status: ProviderSubStatus;
  /** The plan's price (Stripe price id / Razorpay plan id) and its quantity (branches on a per-location plan). */
  priceId: string | null;
  quantity: number;
  /** Every item: the plan's and the add-ons'. */
  items: { priceId: string; quantity: number }[];
  interval: BillingInterval | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  cancelledAt: Date | null;
  /** What we put in the metadata (Stripe) / notes (Razorpay) when we made it. */
  tenantId: string | null;
  planCode: string | null;
}

export interface ProviderInvoice {
  id: string;
  number: string | null;
  status: "draft" | "open" | "paid" | "void" | "uncollectible";
  currency: string;
  /** Minor units (cents / paise). */
  subtotal: number;
  tax: number;
  total: number;
  periodStart: Date | null;
  periodEnd: Date | null;
  hostedUrl: string | null;
  lines: { description: string; quantity: number; amount: number }[];
  /**
   * Why it was raised (Stripe's billing_reason: subscription_create, subscription_cycle, subscription_update, manual…);
   * Razorpay's charged / pending events are the subscription's own cycle charge ("subscription_cycle").
   */
  billingReason: string | null;
}

export type BillingEventKind = "checkout_completed" | "subscription" | "subscription_deleted" | "invoice_paid" | "invoice_failed" | "ignored";

/** A verified webhook event, normalised. */
export interface BillingEvent {
  id: string;
  /** Razorpay: the replay key made from the body (event, entity, payment, created_at); null for Stripe (its id is in the body). */
  bodyKey: string | null;
  provider: BillingProviderName;
  type: string;
  kind: BillingEventKind;
  created: Date;
  customerId: string | null;
  subscriptionId: string | null;
  /** The salon we named in the metadata / notes (checked against the customer's salon before anything is applied). */
  tenantId: string | null;
  subscription: ProviderSubscription | null;
  invoice: ProviderInvoice | null;
  /** Why a signed event was ignored, for the log (review item B). */
  note?: string;
}

export interface CheckoutRequest {
  tenantId: string;
  customerId: string;
  priceId: string;
  quantity: number;
  planCode: string;
  interval: BillingInterval;
  successUrl: string;
  cancelUrl: string;
  /** For the stand-in's page: what the first invoice comes to (minor units) and in which currency. */
  amount: number;
  currency: string;
  /** One checkout per click: the provider's idempotency key. */
  key: string;
}

export interface BillingProvider {
  readonly name: BillingProviderName;
  createCustomer(i: { tenantId: string; email: string; name: string }): Promise<{ id: string }>;
  /** subscriptionId: the provider subscription the checkout already made (Razorpay), else null (Stripe makes it on payment). */
  createCheckout(i: CheckoutRequest): Promise<{ id: string; url: string; subscriptionId: string | null }>;
  /**
   * A new plan price: "now" (upgrade, prorated and invoiced at once) or at the period's end (downgrade). applied false:
   * the upgrade's payment didn't go through and the subscription was left as it was (Stripe pending_if_incomplete).
   */
  changePlan(i: { subscriptionId: string; currentPriceId: string | null; priceId: string; quantity: number; planCode: string; interval: BillingInterval; when: "now" | "period_end"; amount: number; currency: string }): Promise<{ applied: boolean }>;
  /** Ends a subscription at once (a second paid subscription; refunded by hand, never automatically). */
  cancelNow(subscriptionId: string): Promise<void>;
  /** The provider's page where the salon pays an open invoice and changes its card; url null where there is none. */
  portal(i: { customerId: string | null; subscriptionId: string | null; returnUrl: string }): Promise<{ url: string | null }>;
  /** The items' quantities (0 removes one): increases prorated and invoiced now, decreases from the next period, no credit. */
  syncAddons(i: { subscriptionId: string; items: { priceId: string; quantity: number }[]; plan: { priceId: string; quantity: number } }): Promise<void>;
  setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean): Promise<void>;
  /**
   * A new recurring price for a plan (super-admin price change): providers' prices can't be edited in place, so each
   * change makes a new one; salons on the old one keep it. previousPriceId: the plan's price until now (Stripe puts the
   * new price on the same product), if any.
   */
  createPrice(i: PriceRequest): Promise<{ id: string }>;
  /** Throws 400 INVALID_SIGNATURE unless signed with the platform's webhook secret. */
  parseWebhook(raw: Buffer, headers: Record<string, string | string[] | undefined>): BillingEvent;
}

export interface PriceRequest {
  planCode: string;
  planName: string;
  interval: BillingInterval;
  /** In major units (39.00). */
  amount: number;
  currency: string;
  previousPriceId: string | null;
}

export interface StripeBillingConfig {
  secretKey: string;
  webhookSecret: string;
}
export interface RazorpayBillingConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}

export const badSignature = () => new BadRequestException({ code: "INVALID_SIGNATURE", message: "Webhook signature doesn't match" });
const header = (h: Record<string, string | string[] | undefined>, name: string) => {
  const v = h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const sec = (v: unknown) => (num(v) ? new Date(num(v)! * 1000) : null);
const idOf = (v: unknown) => str(v) ?? str(obj(v).id);
const interval = (v: unknown): BillingInterval | null => (v === "month" || v === "year" ? v : null);

/* ------------------------------------------------------------------ Stripe */

/** Stripe's subscription statuses → ours (the agent's normalizeStatus; paused and unpaid count as past due). */
function stripeStatus(s: string): ProviderSubStatus {
  if (s === "trialing" || s === "active" || s === "past_due" || s === "incomplete") return s;
  if (s === "unpaid" || s === "paused") return "past_due";
  if (s === "canceled" || s === "incomplete_expired") return "cancelled";
  return "incomplete";
}

/** A Stripe Subscription object (customer.subscription.* events) → ProviderSubscription. */
export function stripeSubscription(raw: unknown): ProviderSubscription {
  const s = obj(raw);
  const items = arr(obj(s.items).data).map(obj);
  const first = items[0] ?? {};
  const meta = obj(s.metadata);
  // Since API version 2025-03-31 the period is on each item, not the subscription (the agent's subscriptionPeriod()).
  const start = num(s.current_period_start) ?? num(first.current_period_start);
  const end = num(s.current_period_end) ?? num(first.current_period_end);
  return {
    id: str(s.id) ?? "",
    customerId: idOf(s.customer),
    status: stripeStatus(str(s.status) ?? ""),
    priceId: idOf(first.price),
    quantity: num(first.quantity) ?? 1,
    items: items.map((i) => ({ priceId: idOf(i.price) ?? "", quantity: num(i.quantity) ?? 1 })).filter((i) => i.priceId),
    interval: interval(meta.interval) ?? interval(obj(obj(first.price).recurring).interval),
    periodStart: sec(start),
    periodEnd: sec(end),
    cancelAtPeriodEnd: s.cancel_at_period_end === true,
    cancelledAt: sec(s.canceled_at),
    tenantId: str(meta.tenantId),
    planCode: str(meta.plan),
  };
}

/** A Stripe Invoice object (invoice.* events) → ProviderInvoice. Tax: total − total_excluding_tax (Stripe Tax is off). */
export function stripeInvoice(raw: unknown): ProviderInvoice {
  const i = obj(raw);
  const lines = arr(obj(i.lines).data).map(obj);
  const period = obj(lines[0]?.period);
  const total = num(i.total) ?? 0;
  const excl = num(i.total_excluding_tax);
  const status = str(i.status);
  return {
    id: str(i.id) ?? "",
    number: str(i.number),
    status: status === "draft" || status === "open" || status === "paid" || status === "void" || status === "uncollectible" ? status : "open",
    currency: (str(i.currency) ?? "cad").toUpperCase(),
    subtotal: num(i.subtotal) ?? total,
    tax: excl === null ? 0 : Math.max(0, total - excl),
    total,
    periodStart: sec(period.start),
    periodEnd: sec(period.end),
    hostedUrl: str(i.hosted_invoice_url),
    lines: lines.map((l) => ({ description: str(l.description) ?? "", quantity: num(l.quantity) ?? 1, amount: num(l.amount) ?? 0 })),
    billingReason: str(i.billing_reason),
  };
}

export class StripeBilling implements BillingProvider {
  readonly name = "stripe" as const;
  constructor(private readonly cfg: StripeBillingConfig) {}

  private get client() {
    if (!this.cfg.secretKey) throw new ServiceUnavailableException({ code: "BILLING_NOT_CONFIGURED", message: "Billing isn't set up yet" });
    // The agent repo's settings: two network retries, 10 s timeout.
    return new Stripe(this.cfg.secretKey, { maxNetworkRetries: 2, timeout: 10_000 });
  }

  async createCustomer(i: { tenantId: string; email: string; name: string }) {
    const c = await this.client.customers.create({ email: i.email, name: i.name, metadata: { tenantId: i.tenantId } }, { idempotencyKey: `billing-customer-${i.tenantId}` });
    return { id: c.id };
  }

  async createCheckout(i: CheckoutRequest) {
    const metadata = { tenantId: i.tenantId, plan: i.planCode, interval: i.interval };
    const s = await this.client.checkout.sessions.create(
      {
        mode: "subscription",
        customer: i.customerId,
        client_reference_id: i.tenantId,
        line_items: [{ price: i.priceId, quantity: i.quantity }],
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
        allow_promotion_codes: true,
        metadata,
        subscription_data: { metadata },
      },
      { idempotencyKey: i.key },
    );
    if (!s.url) throw new ServiceUnavailableException({ code: "PAYMENT_PROVIDER", message: "Stripe did not return a checkout link" });
    return { id: s.id, url: s.url, subscriptionId: null };
  }

  async changePlan(i: Parameters<BillingProvider["changePlan"]>[0]) {
    const current = await this.client.subscriptions.retrieve(i.subscriptionId);
    const item = current.items.data.find((x) => x.price.id === i.currentPriceId) ?? current.items.data[0];
    if (!item) throw new ServiceUnavailableException({ code: "PAYMENT_PROVIDER", message: "The subscription has no plan item" });
    const updated = await this.client.subscriptions.update(i.subscriptionId, {
      items: [{ id: item.id, price: i.priceId, quantity: i.quantity }],
      // Upgrade: prorated and invoiced at once (the agent's "always_invoice"). Downgrade: no proration, so the new
      // price is first charged at the next renewal; the app keeps the old plan's limits until then (to be confirmed:
      // Subscription Schedules would also hold the old price in Stripe until the period ends).
      proration_behavior: i.when === "now" ? "always_invoice" : "none",
      // Upgrade (review item 14): Stripe's pending updates: the new price applies only once its invoice is paid; if the
      // payment fails the subscription stays as it was (pending_update set, expiring by itself).
      ...(i.when === "now" ? { payment_behavior: "pending_if_incomplete" as const } : {}),
      metadata: { ...current.metadata, plan: i.planCode, interval: i.interval },
    });
    return { applied: !updated.pending_update };
  }

  async cancelNow(subscriptionId: string) {
    // DELETE /v1/subscriptions/:id: ends it now; no proration credit (refunds are made by hand in the dashboard).
    await this.client.subscriptions.cancel(subscriptionId);
  }

  async portal(i: { customerId: string | null; subscriptionId?: string | null; returnUrl: string }) {
    // The Customer Portal (POST /v1/billing_portal/sessions): pay open invoices, change the card. Its default
    // configuration must be saved in the Stripe dashboard first (GO_LIVE.md).
    if (!i.customerId) return { url: null };
    const s = await this.client.billingPortal.sessions.create({ customer: i.customerId, return_url: i.returnUrl });
    return { url: s.url };
  }

  async syncAddons(i: Parameters<BillingProvider["syncAddons"]>[0]) {
    const sub = await this.client.subscriptions.retrieve(i.subscriptionId);
    // The agent's syncSubscriptionAddon: update, create or delete one item per add-on price, prorated.
    // Review item 9: an increase is prorated and invoiced now; a decrease (or removal) gives no credit and is billed
    // from the next period (proration "none"); the salon keeps the higher allowance until then.
    const how = (from: number, to: number) => (to > from ? "always_invoice" : "none") as "always_invoice" | "none";
    for (const want of i.items) {
      const existing = sub.items.data.find((x) => x.price.id === want.priceId);
      if (want.quantity <= 0) {
        if (existing) await this.client.subscriptionItems.del(existing.id, { proration_behavior: "none" });
      } else if (existing) {
        if (existing.quantity !== want.quantity) await this.client.subscriptionItems.update(existing.id, { quantity: want.quantity, proration_behavior: how(existing.quantity ?? 0, want.quantity) });
      } else {
        await this.client.subscriptionItems.create({ subscription: i.subscriptionId, price: want.priceId, quantity: want.quantity, proration_behavior: "always_invoice" });
      }
    }
    const base = sub.items.data.find((x) => x.price.id === i.plan.priceId);
    if (base && base.quantity !== i.plan.quantity) await this.client.subscriptionItems.update(base.id, { quantity: i.plan.quantity, proration_behavior: how(base.quantity ?? 0, i.plan.quantity) });
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean) {
    await this.client.subscriptions.update(subscriptionId, { cancel_at_period_end: cancel });
  }

  async createPrice(i: PriceRequest) {
    // A Price on the plan's Product (the old price's, so the dashboard keeps one product per plan); the first one makes
    // the product. Amount in the currency's minor unit (CAD/INR: 100). Recurring per month or year.
    const metadata = { plan: i.planCode, interval: i.interval };
    const unit_amount = Math.round(i.amount * 100);
    const recurring = { interval: i.interval };
    const currency = i.currency.toLowerCase();
    let product: string | null = null;
    if (i.previousPriceId) {
      const old = await this.client.prices.retrieve(i.previousPriceId);
      product = typeof old.product === "string" ? old.product : old.product.id;
    }
    const p = product
      ? await this.client.prices.create({ product, currency, unit_amount, recurring, metadata })
      : await this.client.prices.create({ product_data: { name: i.planName, metadata: { plan: i.planCode } }, currency, unit_amount, recurring, metadata });
    return { id: p.id };
  }

  parseWebhook(raw: Buffer, headers: Record<string, string | string[] | undefined>): BillingEvent {
    const sig = header(headers, "stripe-signature");
    if (!sig || !this.cfg.webhookSecret) throw badSignature();
    let event: Stripe.Event;
    try {
      // Signature check only (no network): any key will do for the client; the agent's tolerance, 5 minutes.
      event = new Stripe(this.cfg.secretKey || "sk_test_signing_only").webhooks.constructEvent(raw, sig, this.cfg.webhookSecret, 300);
    } catch {
      throw badSignature();
    }
    // A signed event with no data object (review item B) is answered as ignored, never a 500.
    const o = obj(obj((event as { data?: unknown }).data).object);
    const base = { id: event.id, bodyKey: null, provider: this.name, type: event.type, created: new Date(event.created * 1000), subscription: null, invoice: null };
    if (!Object.keys(o).length) return { ...base, kind: "ignored", customerId: null, subscriptionId: null, tenantId: null, note: "no data object: ignored" };
    switch (event.type) {
      case "checkout.session.completed": {
        if (o.mode !== "subscription") return { ...base, kind: "ignored", customerId: null, subscriptionId: null, tenantId: null };
        return { ...base, kind: "checkout_completed", customerId: idOf(o.customer), subscriptionId: idOf(o.subscription), tenantId: str(obj(o.metadata).tenantId) ?? str(o.client_reference_id) };
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const s = stripeSubscription(o);
        return { ...base, kind: event.type === "customer.subscription.deleted" ? "subscription_deleted" : "subscription", customerId: s.customerId, subscriptionId: s.id, tenantId: s.tenantId, subscription: s };
      }
      case "invoice.paid":
      case "invoice.payment_failed": {
        const parent = obj(obj(o.parent).subscription_details);
        // Since 2025-03-31 the subscription is under parent.subscription_details (older versions: invoice.subscription).
        const subscriptionId = idOf(parent.subscription) ?? idOf(o.subscription);
        return {
          ...base,
          kind: event.type === "invoice.paid" ? "invoice_paid" : "invoice_failed",
          customerId: idOf(o.customer),
          subscriptionId,
          tenantId: str(obj(parent.metadata).tenantId),
          invoice: stripeInvoice(o),
        };
      }
      default:
        return { ...base, kind: "ignored", customerId: null, subscriptionId: null, tenantId: null };
    }
  }
}

/* ---------------------------------------------------------------- Razorpay */

/** Razorpay subscription statuses → ours (the agent's normalizeStatus). */
function razorpayStatus(s: string): ProviderSubStatus {
  if (s === "active" || s === "authenticated") return "active";
  if (s === "pending" || s === "halted" || s === "paused") return "past_due";
  if (s === "cancelled" || s === "completed" || s === "expired") return "cancelled";
  return "incomplete";
}

/** A Razorpay subscription entity → ProviderSubscription (notes carry our tenant, plan and interval). */
export function razorpaySubscription(raw: unknown): ProviderSubscription {
  const s = obj(raw);
  const notes = obj(s.notes);
  const plan = str(s.plan_id);
  const quantity = num(s.quantity) ?? 1;
  return {
    id: str(s.id) ?? "",
    customerId: str(s.customer_id),
    status: razorpayStatus(str(s.status) ?? ""),
    priceId: plan,
    quantity,
    items: plan ? [{ priceId: plan, quantity }] : [],
    interval: interval(notes.interval),
    periodStart: sec(s.current_start),
    periodEnd: sec(s.current_end),
    cancelAtPeriodEnd: s.cancel_at_cycle_end === true || s.cancel_at_cycle_end === 1,
    cancelledAt: sec(s.ended_at),
    tenantId: str(notes.tenantId),
    planCode: str(notes.plan),
  };
}

/** Which Razorpay events we act on (the agent's normalizeWebhookType, by Razorpay's own names). */
const RAZORPAY_KINDS: Record<string, BillingEventKind> = {
  "subscription.authenticated": "subscription",
  "subscription.activated": "subscription",
  "subscription.updated": "subscription",
  "subscription.resumed": "subscription",
  "subscription.paused": "subscription",
  "subscription.charged": "invoice_paid",
  "subscription.pending": "invoice_failed",
  "subscription.halted": "invoice_failed",
  "subscription.cancelled": "subscription_deleted",
  "subscription.completed": "subscription_deleted",
};

export class RazorpayBilling implements BillingProvider {
  readonly name = "razorpay" as const;
  constructor(private readonly cfg: RazorpayBillingConfig) {}

  /** The agent repo's request(): basic auth with the key id and secret, JSON in and out. */
  private async request(method: string, path: string, body?: Record<string, unknown>) {
    if (!this.cfg.keyId || !this.cfg.keySecret) throw new ServiceUnavailableException({ code: "BILLING_NOT_CONFIGURED", message: "Billing isn't set up yet" });
    const res = await fetch(`https://api.razorpay.com${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.cfg.keyId}:${this.cfg.keySecret}`).toString("base64")}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ServiceUnavailableException({ code: "PAYMENT_PROVIDER", message: `Razorpay answered ${res.status}: ${text.slice(0, 200)}` });
    return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async createCustomer(i: { tenantId: string; email: string; name: string }) {
    const c = await this.request("POST", "/v1/customers", { name: i.name.slice(0, 50), email: i.email, fail_existing: "0", notes: { tenantId: i.tenantId } });
    const id = str(c.id);
    if (!id) throw new ServiceUnavailableException({ code: "PAYMENT_PROVIDER", message: "Razorpay did not return a customer" });
    return { id };
  }

  async createCheckout(i: CheckoutRequest) {
    // The agent's createCheckoutSession: a subscription whose short_url is the page that takes the mandate (UPI autopay
    // or card). total_count: the agent's 1200 monthly cycles; 100 yearly ones (Razorpay needs a count; to be confirmed).
    const s = await this.request("POST", "/v1/subscriptions", {
      plan_id: i.priceId,
      total_count: i.interval === "year" ? 100 : 1200,
      quantity: i.quantity,
      customer_notify: 1,
      notes: { tenantId: i.tenantId, plan: i.planCode, interval: i.interval, billingCustomerId: i.customerId },
    });
    const id = str(s.id);
    const url = str(s.short_url);
    if (!id || !url) throw new ServiceUnavailableException({ code: "PAYMENT_PROVIDER", message: "Razorpay did not return a subscription link" });
    // The subscription exists from now (status "created"); its webhooks carry a customer id Razorpay makes when the
    // customer authorises it, so the salon is found by this id (review item 5).
    return { id, url, subscriptionId: id };
  }

  async changePlan(i: Parameters<BillingProvider["changePlan"]>[0]) {
    // The agent sends schedule_change_at "now"; a downgrade waits for the cycle's end ("cycle_end", to be confirmed).
    await this.request("PATCH", `/v1/subscriptions/${encodeURIComponent(i.subscriptionId)}`, {
      plan_id: i.priceId,
      quantity: i.quantity,
      schedule_change_at: i.when === "now" ? "now" : "cycle_end",
      customer_notify: 1,
    });
    return { applied: true };
  }

  async cancelNow(subscriptionId: string) {
    await this.request("POST", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, { cancel_at_cycle_end: 0 });
  }

  async portal() {
    // Razorpay has no customer portal, and its docs don't say the subscription's short_url pays a pending or halted
    // subscription (to be confirmed): none; the Billing page shows the open invoice and asks to contact support.
    return { url: null };
  }

  async syncAddons(i: Parameters<BillingProvider["syncAddons"]>[0]) {
    // The agent: "Razorpay recurring add-on sync is not enabled yet". Removing (0) is a no-op; buying is refused.
    if (i.items.some((x) => x.quantity > 0))
      throw new ConflictException({ code: "PROVIDER_UNSUPPORTED", message: "Add-on packs can't be bought with Razorpay yet" });
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean) {
    // Razorpay cancels at the cycle's end with cancel_at_cycle_end; it has no call that takes a cancellation back (to be
    // confirmed), so resuming is refused and the salon subscribes again after the period.
    if (!cancel) throw new ConflictException({ code: "PROVIDER_UNSUPPORTED", message: "A Razorpay cancellation can't be taken back: subscribe again when the period ends" });
    await this.request("POST", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, { cancel_at_cycle_end: 1 });
  }

  async createPrice(i: PriceRequest) {
    // Razorpay's Plans API: a plan per price, billed every 1 month or 1 year; amount in paise. The body is Razorpay's
    // documented one, not the agent's (it has no plan creation): to be confirmed in test mode before going live.
    const p = await this.request("POST", "/v1/plans", {
      period: i.interval === "year" ? "yearly" : "monthly",
      interval: 1,
      item: { name: i.planName.slice(0, 100), amount: Math.round(i.amount * 100), currency: i.currency },
      notes: { plan: i.planCode, interval: i.interval },
    });
    const id = str(p.id);
    if (!id) throw new ServiceUnavailableException({ code: "PAYMENT_PROVIDER", message: "Razorpay did not return a plan" });
    return { id };
  }

  parseWebhook(raw: Buffer, headers: Record<string, string | string[] | undefined>): BillingEvent {
    const sig = header(headers, "x-razorpay-signature");
    // The agent repo's check: HMAC-SHA256 of the raw body with the webhook secret, hex, compared in constant time.
    if (!sig || !this.cfg.webhookSecret) throw badSignature();
    const expected = createHmac("sha256", this.cfg.webhookSecret).update(raw).digest("hex");
    if (!safeEqual(sig, expected)) throw badSignature();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw badSignature();
    }
    const type = str(body.event) ?? "";
    const payload = obj(body.payload);
    const subRaw = obj(payload.subscription).entity;
    const payment = obj(obj(payload.payment).entity);
    const sub = subRaw ? razorpaySubscription(subRaw) : null;
    const kind = RAZORPAY_KINDS[type] ?? "ignored";
    const created = sec(body.created_at) ?? new Date();
    // Razorpay sends the event's id in X-Razorpay-Event-Id (the same header Phase 8 reads). A replay is also caught by a
    // key from the body (review item 7): the header isn't signed, the body is.
    const bodyKey = `${type}:${sub?.id ?? ""}:${str(payment.id) ?? ""}:${num(body.created_at) ?? ""}`;
    const id = header(headers, "x-razorpay-event-id") ?? bodyKey;
    let invoice: ProviderInvoice | null = null;
    if ((kind === "invoice_paid" || kind === "invoice_failed") && (str(payment.id) || sub)) {
      // The agent's invoiceFromPayment: the payment is the invoice (Razorpay's invoice entity isn't in these events).
      const amount = num(payment.amount) ?? 0;
      invoice = {
        id: str(payment.invoice_id) ?? str(payment.id) ?? `${sub?.id ?? "sub"}:${created.getTime()}`,
        number: null,
        status: kind === "invoice_paid" ? "paid" : "open",
        currency: (str(payment.currency) ?? "INR").toUpperCase(),
        subtotal: amount,
        tax: 0,
        total: amount,
        periodStart: sub?.periodStart ?? null,
        periodEnd: sub?.periodEnd ?? null,
        hostedUrl: null,
        lines: [{ description: sub?.planCode ?? "Subscription", quantity: sub?.quantity ?? 1, amount }],
        billingReason: "subscription_cycle",
      };
    }
    return {
      id,
      bodyKey,
      provider: this.name,
      type,
      kind,
      created,
      customerId: sub?.customerId ?? str(payment.customer_id),
      subscriptionId: sub?.id ?? str(payment.subscription_id),
      tenantId: sub?.tenantId ?? str(obj(payment.notes).tenantId),
      subscription: sub,
      invoice,
    };
  }
}
