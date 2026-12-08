// Adapted from the voice-agent repo's payments module (apps/api/src/modules/payments: payment-provider.interface.ts,
// stripe.provider.ts, razorpay.provider.ts). Here each salon has its own account, so the keys come per call.
import { createHmac } from "node:crypto";
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import type { PaymentProviderName } from "@salon/shared";
import Stripe from "stripe";
import { safeEqual } from "../../common/crypto";

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
}
export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}
export type ProviderConfig = StripeConfig | RazorpayConfig;

export interface CheckoutInput {
  /** In cents (two decimals), whatever the currency; converted to the provider's unit here. */
  amountCents: number;
  currency: string;
  description: string;
  reference: string;
  tenantId: string;
  /** What is paid for: a booking's deposit, or what a sale still owes ("Pay balance", review log #61). */
  appointmentId?: string;
  saleId?: string;
  /** Unique per checkout: the provider's idempotency key (Stripe) or reference (Razorpay) is made from it. */
  key: string;
  customer: { name: string; email: string | null; phone: string | null };
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
}
export interface Checkout {
  id: string;
  url: string;
}
/** A verified webhook, reduced to what a deposit needs. */
export interface DepositEvent {
  id: string;
  kind: "paid" | "expired" | "ignored";
  checkoutId: string | null;
  appointmentId: string | null;
  saleId: string | null;
  tenantId: string | null;
  paymentId: string | null;
  amountCents: number | null;
  currency: string | null;
}
export interface Refund {
  id: string;
  status: string;
}

export interface DepositProvider {
  readonly name: PaymentProviderName;
  /** Live mode: a cheap call that fails on a wrong key. */
  check(cfg: ProviderConfig): Promise<void>;
  createCheckout(cfg: ProviderConfig, input: CheckoutInput): Promise<Checkout>;
  /** Best effort: stop a checkout from being paid (the hold was released). */
  cancelCheckout(cfg: ProviderConfig, checkoutId: string): Promise<void>;
  refund(
    cfg: ProviderConfig,
    paymentId: string,
    amountCents: number,
    currency: string,
  ): Promise<Refund>;
  /** Throws 400 INVALID_SIGNATURE unless the body was signed with the salon's webhook secret. */
  parseWebhook(
    cfg: ProviderConfig,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): DepositEvent;
}

/** Currencies the providers count in whole units (no cents). */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
export const toMinor = (cents: number, currency: string) =>
  ZERO_DECIMAL.has(currency.toUpperCase()) ? Math.round(cents / 100) : cents;
export const fromMinor = (minor: number, currency: string) =>
  ZERO_DECIMAL.has(currency.toUpperCase()) ? minor * 100 : minor;

const badSignature = () =>
  new BadRequestException({
    code: "INVALID_SIGNATURE",
    message: "Webhook signature doesn't match",
  });
const header = (h: Record<string, string | string[] | undefined>, name: string) => {
  const v = h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

/* ------------------------------------------------------------------ Stripe */

export class StripeDeposits implements DepositProvider {
  readonly name = "stripe" as const;

  private client(cfg: ProviderConfig) {
    // The agent repo's settings: two network retries, 10 s timeout.
    return new Stripe((cfg as StripeConfig).secretKey, { maxNetworkRetries: 2, timeout: 10_000 });
  }

  async check(cfg: ProviderConfig) {
    await this.client(cfg).balance.retrieve();
  }

  async createCheckout(cfg: ProviderConfig, i: CheckoutInput): Promise<Checkout> {
    const metadata = { tenantId: i.tenantId, ...(i.appointmentId ? { appointmentId: i.appointmentId } : {}), ...(i.saleId ? { saleId: i.saleId } : {}), ref: i.reference };
    const s = await this.client(cfg).checkout.sessions.create(
      {
        mode: "payment",
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: i.currency.toLowerCase(),
              unit_amount: toMinor(i.amountCents, i.currency),
              product_data: { name: i.description },
            },
          },
        ],
        client_reference_id: i.appointmentId ?? i.saleId,
        ...(i.customer.email ? { customer_email: i.customer.email } : {}),
        metadata,
        payment_intent_data: { metadata, description: i.description },
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
        expires_at: Math.floor(i.expiresAt.getTime() / 1000),
      },
      // One checkout per booking (or link): a retried call gets the same session back.
      { idempotencyKey: i.key },
    );
    if (!s.url)
      throw new ServiceUnavailableException({
        code: "PAYMENT_PROVIDER",
        message: "Stripe did not return a checkout link",
      });
    return { id: s.id, url: s.url };
  }

  async cancelCheckout(cfg: ProviderConfig, checkoutId: string) {
    await this.client(cfg).checkout.sessions.expire(checkoutId);
  }

  async refund(
    cfg: ProviderConfig,
    paymentId: string,
    amountCents: number,
    currency: string,
  ): Promise<Refund> {
    const r = await this.client(cfg).refunds.create(
      {
        payment_intent: paymentId,
        amount: toMinor(amountCents, currency),
        reason: "requested_by_customer",
      },
      { idempotencyKey: `refund-${paymentId}` },
    );
    return { id: r.id, status: r.status ?? "pending" };
  }

  parseWebhook(
    cfg: ProviderConfig,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): DepositEvent {
    const sig = header(headers, "stripe-signature");
    if (!sig) throw badSignature();
    let event: Stripe.Event;
    try {
      // The agent repo's tolerance: 5 minutes.
      event = this.client(cfg).webhooks.constructEvent(
        raw,
        sig,
        (cfg as StripeConfig).webhookSecret,
        300,
      );
    } catch {
      throw badSignature();
    }
    const base = {
      id: event.id,
      checkoutId: null,
      appointmentId: null,
      saleId: null,
      tenantId: null,
      paymentId: null,
      amountCents: null,
      currency: null,
    };
    if (!event.type.startsWith("checkout.session.")) return { ...base, kind: "ignored" };
    const s = event.data.object as Stripe.Checkout.Session;
    const meta = obj(s.metadata);
    const currency = s.currency ? s.currency.toUpperCase() : null;
    const paid =
      (event.type === "checkout.session.completed" && s.payment_status === "paid") ||
      event.type === "checkout.session.async_payment_succeeded";
    const kind = paid ? "paid" : event.type === "checkout.session.expired" ? "expired" : "ignored";
    return {
      ...base,
      kind,
      checkoutId: s.id,
      appointmentId: str(meta.appointmentId) ?? (str(meta.saleId) ? null : str(s.client_reference_id)),
      saleId: str(meta.saleId),
      tenantId: str(meta.tenantId),
      paymentId:
        typeof s.payment_intent === "string" ? s.payment_intent : (s.payment_intent?.id ?? null),
      amountCents: s.amount_total != null && currency ? fromMinor(s.amount_total, currency) : null,
      currency,
    };
  }
}

/* ---------------------------------------------------------------- Razorpay */

export class RazorpayDeposits implements DepositProvider {
  readonly name = "razorpay" as const;

  /** The agent repo's request(): basic auth with the key id and secret, JSON in and out. */
  private async request(
    cfg: ProviderConfig,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) {
    const c = cfg as RazorpayConfig;
    const res = await fetch(`https://api.razorpay.com${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${c.keyId}:${c.keySecret}`).toString("base64")}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok)
      throw new ServiceUnavailableException({
        code: "PAYMENT_PROVIDER",
        message: `Razorpay answered ${res.status}: ${text.slice(0, 200)}`,
      });
    return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async check(cfg: ProviderConfig) {
    await this.request(cfg, "GET", "/v1/payments?count=1");
  }

  async createCheckout(cfg: ProviderConfig, i: CheckoutInput): Promise<Checkout> {
    const link = await this.request(cfg, "POST", "/v1/payment_links", {
      amount: toMinor(i.amountCents, i.currency),
      currency: i.currency.toUpperCase(),
      accept_partial: false,
      description: i.description.slice(0, 2048),
      // Unique per account and at most 40 characters.
      reference_id: `${i.reference}-${i.appointmentId ? i.appointmentId.slice(0, 8) : i.key.slice(-8)}`.slice(0, 40),
      expire_by: Math.floor(i.expiresAt.getTime() / 1000),
      customer: {
        name: i.customer.name,
        ...(i.customer.email ? { email: i.customer.email } : {}),
        ...(i.customer.phone ? { contact: i.customer.phone } : {}),
      },
      notify: { sms: false, email: false },
      reminder_enable: false,
      notes: { tenantId: i.tenantId, ...(i.appointmentId ? { appointmentId: i.appointmentId } : {}), ...(i.saleId ? { saleId: i.saleId } : {}), ref: i.reference },
      callback_url: i.successUrl,
      callback_method: "get",
    });
    const id = str(link.id);
    const url = str(link.short_url);
    if (!id || !url)
      throw new ServiceUnavailableException({
        code: "PAYMENT_PROVIDER",
        message: "Razorpay did not return a payment link",
      });
    return { id, url };
  }

  async cancelCheckout(cfg: ProviderConfig, checkoutId: string) {
    await this.request(cfg, "POST", `/v1/payment_links/${encodeURIComponent(checkoutId)}/cancel`);
  }

  async refund(
    cfg: ProviderConfig,
    paymentId: string,
    amountCents: number,
    currency: string,
  ): Promise<Refund> {
    const r = await this.request(
      cfg,
      "POST",
      `/v1/payments/${encodeURIComponent(paymentId)}/refund`,
      { amount: toMinor(amountCents, currency) },
    );
    return { id: str(r.id) ?? `rfnd_${paymentId}`, status: str(r.status) ?? "processed" };
  }

  parseWebhook(
    cfg: ProviderConfig,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): DepositEvent {
    const sig = header(headers, "x-razorpay-signature");
    // The agent repo's check: HMAC-SHA256 of the raw body with the webhook secret, hex, compared in constant time.
    const expected = createHmac("sha256", (cfg as RazorpayConfig).webhookSecret)
      .update(raw)
      .digest("hex");
    if (!sig || !safeEqual(sig, expected)) throw badSignature();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw badSignature();
    }
    const type = str(body.event) ?? "";
    const payload = obj(body.payload);
    const link = obj(obj(payload.payment_link).entity);
    const payment = obj(obj(payload.payment).entity);
    const notes = obj(link.notes);
    const currency = str(payment.currency) ?? str(link.currency);
    const amount = num(payment.amount) ?? num(link.amount);
    const kind =
      type === "payment_link.paid"
        ? "paid"
        : type === "payment_link.expired" || type === "payment_link.cancelled"
          ? "expired"
          : "ignored";
    return {
      id:
        header(headers, "x-razorpay-event-id") ??
        `${type}:${str(link.id) ?? ""}:${str(payment.id) ?? ""}`,
      kind,
      checkoutId: str(link.id),
      appointmentId: str(notes.appointmentId),
      saleId: str(notes.saleId),
      tenantId: str(notes.tenantId),
      paymentId: str(payment.id),
      amountCents: amount != null && currency ? fromMinor(amount, currency) : null,
      currency: currency ? currency.toUpperCase() : null,
    };
  }
}
