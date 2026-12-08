// The deposit adapters without a network: request shapes, webhook parsing, minor units; and the PAYMENTS_MODE rule.
import { createHmac } from "node:crypto";
import { readEnv } from "../src/env";
import { razorpayEvent, stripeEvent } from "../src/modules/payments/fake";
import {
  fromMinor,
  RazorpayDeposits,
  StripeDeposits,
  toMinor,
} from "../src/modules/payments/providers";

const SECRETS = {
  JWT_ACCESS_SECRET: "x".repeat(32),
  REFRESH_TOKEN_PEPPER: "y".repeat(32),
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
};
const base = { DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", ...SECRETS };
const sess = {
  id: "cs_test_1",
  amountCents: 2550,
  currency: "CAD",
  tenantId: "t-1",
  appointmentId: "00000000-0000-4000-8000-000000000001",
  reference: "A00042",
};

describe("PAYMENTS_MODE", () => {
  it("is fake outside production and live in production; fake is refused in production", () => {
    expect(readEnv({ ...base, NODE_ENV: "development" }).PAYMENTS_MODE).toBe("fake");
    expect(readEnv({ ...base, NODE_ENV: "production", CAPTCHA_PROVIDER: "none" }).PAYMENTS_MODE).toBe("live");
    expect(readEnv({ ...base, NODE_ENV: "development", PAYMENTS_MODE: "live" }).PAYMENTS_MODE).toBe(
      "live",
    );
    expect(() => readEnv({ ...base, NODE_ENV: "production", CAPTCHA_PROVIDER: "none", PAYMENTS_MODE: "fake" })).toThrow(
      /development and tests only/,
    );
  });
});

describe("minor units", () => {
  it("are cents for CAD and INR, whole units for zero-decimal currencies", () => {
    expect(toMinor(2550, "CAD")).toBe(2550);
    expect(toMinor(2550, "inr")).toBe(2550);
    expect(toMinor(150000, "JPY")).toBe(1500);
    expect(fromMinor(1500, "JPY")).toBe(150000);
    expect(fromMinor(2550, "CAD")).toBe(2550);
  });
});

describe("Stripe webhooks", () => {
  const stripe = new StripeDeposits();
  const cfg = { secretKey: "sk_test_abcdefgh", webhookSecret: "whsec_unit123456" };

  it("reads a paid checkout: booking, salon, payment intent, amount", () => {
    const ev = stripeEvent(cfg.webhookSecret, sess, "checkout.session.completed", "pi_123");
    expect(stripe.parseWebhook(cfg, ev.body, ev.headers)).toMatchObject({
      kind: "paid",
      checkoutId: "cs_test_1",
      appointmentId: sess.appointmentId,
      tenantId: "t-1",
      paymentId: "pi_123",
      amountCents: 2550,
      currency: "CAD",
    });
    const expired = stripeEvent(cfg.webhookSecret, sess, "checkout.session.expired");
    expect(stripe.parseWebhook(cfg, expired.body, expired.headers).kind).toBe("expired");
  });

  it("ignores other events, and refuses a wrong secret, a changed body or a missing header", () => {
    const other = Buffer.from(
      JSON.stringify({
        id: "evt_1",
        object: "event",
        type: "customer.created",
        data: { object: {} },
      }),
    );
    const signed = stripeEvent(cfg.webhookSecret, sess);
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", cfg.webhookSecret)
      .update(`${t}.${other.toString()}`)
      .digest("hex");
    expect(stripe.parseWebhook(cfg, other, { "stripe-signature": `t=${t},v1=${v1}` }).kind).toBe(
      "ignored",
    );
    expect(() =>
      stripe.parseWebhook(
        { ...cfg, webhookSecret: "whsec_other12345" },
        signed.body,
        signed.headers,
      ),
    ).toThrow(/signature/);
    expect(() =>
      stripe.parseWebhook(
        cfg,
        Buffer.from(signed.body.toString().replace("2550", "1")),
        signed.headers,
      ),
    ).toThrow(/signature/);
    expect(() => stripe.parseWebhook(cfg, signed.body, {})).toThrow(/signature/);
  });
});

describe("Razorpay", () => {
  const rz = new RazorpayDeposits();
  const cfg = { keyId: "rzp_test_abcdefgh", keySecret: "s3cr3t-key", webhookSecret: "hook-secret" };
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it("makes a payment link with basic auth, paise, an expiry, notes and the return URL", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: "plink_1", short_url: "https://rzp.io/i/abc" }), {
        status: 200,
      }),
    );
    const expiresAt = new Date("2026-12-08T10:31:00Z");
    const out = await rz.createCheckout(cfg, {
      ...sess,
      key: `deposit-${sess.appointmentId}`,
      currency: "INR",
      description: "Deposit for Cut at Glow (A00042)",
      customer: { name: "Ann", email: "ann@example.com", phone: "+919800000001" },
      successUrl: "https://book.example/manage/A00042?paid=1",
      cancelUrl: "https://book.example/manage/A00042?paid=0",
      expiresAt,
    });
    expect(out).toEqual({ id: "plink_1", url: "https://rzp.io/i/abc" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.razorpay.com/v1/payment_links");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from("rzp_test_abcdefgh:s3cr3t-key").toString("base64")}`,
    );
    expect(JSON.parse(init.body)).toMatchObject({
      amount: 2550,
      currency: "INR",
      accept_partial: false,
      expire_by: Math.floor(expiresAt.getTime() / 1000),
      reference_id: "A00042-00000000",
      customer: { name: "Ann", email: "ann@example.com", contact: "+919800000001" },
      notify: { sms: false, email: false },
      notes: { tenantId: "t-1", appointmentId: sess.appointmentId, ref: "A00042" },
      callback_url: "https://book.example/manage/A00042?paid=1",
      callback_method: "get",
    });
  });

  it("refunds by payment id in paise, cancels links, and reports provider errors as 503", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "rfnd_1", status: "processed" }), { status: 200 }),
    );
    expect(await rz.refund(cfg, "pay_9", 5000, "INR")).toEqual({
      id: "rfnd_1",
      status: "processed",
    });
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.razorpay.com/v1/payments/pay_9/refund");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ amount: 5000 });

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await rz.cancelCheckout(cfg, "plink_1");
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://api.razorpay.com/v1/payment_links/plink_1/cancel",
    );

    fetchMock.mockResolvedValueOnce(
      new Response('{"error":{"code":"BAD_REQUEST_ERROR"}}', { status: 401 }),
    );
    await expect(rz.check(cfg)).rejects.toMatchObject({ status: 503 });
  });

  it("reads payment_link.paid and .expired webhooks signed with the hex HMAC, and refuses others", () => {
    const paid = razorpayEvent(
      cfg.webhookSecret,
      { ...sess, id: "plink_1", currency: "INR" },
      "payment_link.paid",
      "pay_77",
    );
    expect(rz.parseWebhook(cfg, paid.body, paid.headers)).toMatchObject({
      kind: "paid",
      checkoutId: "plink_1",
      appointmentId: sess.appointmentId,
      paymentId: "pay_77",
      amountCents: 2550,
      currency: "INR",
    });
    const expired = razorpayEvent(
      cfg.webhookSecret,
      { ...sess, id: "plink_1", currency: "INR" },
      "payment_link.expired",
    );
    expect(rz.parseWebhook(cfg, expired.body, expired.headers).kind).toBe("expired");
    expect(() =>
      rz.parseWebhook({ ...cfg, webhookSecret: "other" }, paid.body, paid.headers),
    ).toThrow(/signature/);
    expect(() => rz.parseWebhook(cfg, paid.body, {})).toThrow(/signature/);
  });
});
