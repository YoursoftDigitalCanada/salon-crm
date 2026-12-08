import { createHmac } from "node:crypto";
import type { PaymentProviderName } from "@salon/shared";
import type { Redis } from "ioredis";
import Stripe from "stripe";
import { randomToken } from "../../common/crypto";
import type {
  Checkout,
  CheckoutInput,
  DepositEvent,
  DepositProvider,
  ProviderConfig,
  Refund,
} from "./providers";
import { toMinor } from "./providers";

/** A checkout made in fake mode, kept in Redis for the local pay page. */
export interface FakeSession extends CheckoutInput {
  id: string;
  provider: PaymentProviderName;
  state: "open" | "paid" | "cancelled";
}
const KEY = (id: string) => `devpay:${id}`;
export const FAKE_REFUNDS = "devpay:refunds";

/**
 * PAYMENTS_MODE=fake: no network. Checkouts are local pages (GET /dev/pay/:id) and refunds are only recorded; webhooks
 * are still signed with the salon's own secret in the provider's format and checked by the real adapter, so the
 * verification code is the one that runs live.
 */
export class FakeDeposits implements DepositProvider {
  constructor(
    private readonly real: DepositProvider,
    private readonly redis: Redis,
    private readonly payUrl: (id: string) => string,
  ) {}

  get name() {
    return this.real.name;
  }

  async check() {}

  async createCheckout(_cfg: ProviderConfig, input: CheckoutInput): Promise<Checkout> {
    const id = `${this.real.name === "stripe" ? "cs_fake" : "plink_fake"}_${randomToken(12)}`;
    const s: FakeSession = { ...input, id, provider: this.real.name, state: "open" };
    await this.redis.set(KEY(id), JSON.stringify(s), "EX", 6 * 3600);
    return { id, url: this.payUrl(id) };
  }

  async cancelCheckout(_cfg: ProviderConfig, checkoutId: string) {
    const s = await fakeSession(this.redis, checkoutId);
    if (s && s.state === "open")
      await this.redis.set(
        KEY(checkoutId),
        JSON.stringify({ ...s, state: "cancelled" }),
        "KEEPTTL",
      );
  }

  async refund(
    _cfg: ProviderConfig,
    paymentId: string,
    amountCents: number,
    currency: string,
  ): Promise<Refund> {
    const id = `re_fake_${randomToken(9)}`;
    await this.redis.lpush(
      FAKE_REFUNDS,
      JSON.stringify({ id, paymentId, amountCents, currency, at: new Date().toISOString() }),
    );
    await this.redis.ltrim(FAKE_REFUNDS, 0, 499);
    return { id, status: "succeeded" };
  }

  parseWebhook(
    cfg: ProviderConfig,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): DepositEvent {
    return this.real.parseWebhook(cfg, raw, headers);
  }
}

export async function fakeSession(redis: Redis, id: string): Promise<FakeSession | null> {
  const raw = await redis.get(KEY(id));
  return raw ? (JSON.parse(raw) as FakeSession) : null;
}

export async function markFakeSession(redis: Redis, s: FakeSession, state: FakeSession["state"]) {
  await redis.set(KEY(s.id), JSON.stringify({ ...s, state }), "KEEPTTL");
}

/** A Stripe `checkout.session.*` event for a session, signed the way Stripe signs (`Stripe-Signature: t=…,v1=…`). */
export function stripeEvent(
  webhookSecret: string,
  s: {
    id: string;
    amountCents: number;
    currency: string;
    tenantId: string;
    appointmentId?: string;
    saleId?: string;
    reference: string;
  },
  type: "checkout.session.completed" | "checkout.session.expired" = "checkout.session.completed",
  paymentIntent = `pi_fake_${randomToken(9)}`,
) {
  const paid = type === "checkout.session.completed";
  const payload = JSON.stringify({
    id: `evt_fake_${randomToken(9)}`,
    object: "event",
    type,
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: s.id,
        object: "checkout.session",
        mode: "payment",
        status: paid ? "complete" : "expired",
        payment_status: paid ? "paid" : "unpaid",
        payment_intent: paid ? paymentIntent : null,
        amount_total: toMinor(s.amountCents, s.currency),
        currency: s.currency.toLowerCase(),
        client_reference_id: s.appointmentId ?? s.saleId,
        metadata: { tenantId: s.tenantId, ...(s.appointmentId ? { appointmentId: s.appointmentId } : {}), ...(s.saleId ? { saleId: s.saleId } : {}), ref: s.reference },
      },
    },
  });
  const signature = new Stripe("sk_test_signing_only").webhooks.generateTestHeaderString({
    payload,
    secret: webhookSecret,
  });
  return {
    body: Buffer.from(payload),
    headers: { "stripe-signature": signature, "content-type": "application/json" },
  };
}

/** A Razorpay `payment_link.*` event, signed the way Razorpay signs (`X-Razorpay-Signature`: hex HMAC of the body). */
export function razorpayEvent(
  webhookSecret: string,
  s: {
    id: string;
    amountCents: number;
    currency: string;
    tenantId: string;
    appointmentId?: string;
    saleId?: string;
    reference: string;
  },
  type: "payment_link.paid" | "payment_link.expired" = "payment_link.paid",
  paymentId = `pay_fake_${randomToken(9)}`,
) {
  const amount = toMinor(s.amountCents, s.currency);
  const notes = { tenantId: s.tenantId, ...(s.appointmentId ? { appointmentId: s.appointmentId } : {}), ...(s.saleId ? { saleId: s.saleId } : {}), ref: s.reference };
  const payload = JSON.stringify({
    entity: "event",
    event: type,
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment_link: {
        entity: {
          id: s.id,
          amount,
          currency: s.currency.toUpperCase(),
          status: type === "payment_link.paid" ? "paid" : "expired",
          notes,
        },
      },
      ...(type === "payment_link.paid"
        ? {
            payment: {
              entity: {
                id: paymentId,
                amount,
                currency: s.currency.toUpperCase(),
                status: "captured",
                notes,
              },
            },
          }
        : {}),
    },
  });
  const signature = createHmac("sha256", webhookSecret).update(payload).digest("hex");
  return {
    body: Buffer.from(payload),
    headers: {
      "x-razorpay-signature": signature,
      "x-razorpay-event-id": `evt_fake_${randomToken(9)}`,
      "content-type": "application/json",
    },
  };
}
