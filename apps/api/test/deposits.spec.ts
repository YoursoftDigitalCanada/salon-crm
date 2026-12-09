// Booking deposits on the salon's own Stripe or Razorpay account (PLAN.md §0 "Booking deposits", Phase 7): Settings →
// Payments, the held booking, the provider's checkout (played locally in PAYMENTS_MODE=fake), the signed webhook, the
// release of unpaid holds, and refunds.
import { createHmac } from "node:crypto";
import { localToInstant, minutesOf } from "@salon/domain";
import { razorpayEvent, stripeEvent } from "../src/modules/payments/fake";
import { PaymentsService } from "../src/modules/payments/payments.service";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, joinAs, openHarness, waitForMail } from "./support";

let h: Harness;
let payments: PaymentsService;
beforeAll(async () => {
  h = await openHarness();
  payments = h.app.get(PaymentsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const toronto = (date: string, hhmm: string) =>
  new Date(localToInstant(date, minutesOf(hhmm), "America/Toronto")!).toISOString();
let n = 0;
const uniq = () => `${Date.now().toString(36)}${(++n).toString(36)}`.replace(/[^a-z0-9]/gi, "");
const STRIPE = () => ({
  provider: "stripe",
  secretKey: `sk_test_${uniq()}abcdefgh`,
  webhookSecret: `whsec_${uniq()}abcdefgh`,
});
const RAZORPAY = () => ({
  provider: "razorpay",
  keyId: `rzp_test_${uniq()}abcdefgh`,
  keySecret: `secret${uniq()}`,
  webhookSecret: `hook${uniq()}`,
});
let phoneN = 0;
const phone = (country: "CA" | "IN") =>
  country === "CA"
    ? `4162${String(Date.now() % 10_000).padStart(4, "0")}${String(++phoneN % 100).padStart(2, "0")}`
    : `98${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;

const slugOf = async (s: Salon) =>
  (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
const connect = (s: Salon, body: Record<string, unknown>, token = s.token) =>
  call(h, "PUT", "/payments/connection", { token, body });
async function policy(s: Salon, over: Record<string, unknown>) {
  const cur = (await call(h, "GET", "/booking-settings", { token: s.token })).body;
  const { id: _i, tenantId: _t, createdAt: _c, updatedAt: _u, ...rest } = cur;
  const r = await call(h, "PUT", "/booking-settings", {
    token: s.token,
    body: { ...rest, ...over },
  });
  if (r.status !== 200) throw new Error(`booking settings: ${r.status} ${JSON.stringify(r.body)}`);
}
/** A Canadian salon (CAD, Toronto) that asks 20 % up front, with Stripe connected. */
async function canadian(
  depositOver: Record<string, unknown> = { depositMode: "percent", depositValue: "20" },
) {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const keys = STRIPE();
  expect((await connect(s, keys)).status).toBe(200);
  await policy(s, depositOver);
  return { ...s, keys, country: "CA" as const, when: (hhmm: string) => toronto(TUESDAY, hhmm) };
}
async function book(
  s: Salon & { country: "CA" | "IN"; when: (t: string) => string },
  over: Record<string, unknown> = {},
) {
  const email = `client-${uniq()}@example.com`;
  const r = await call(h, "POST", `/public/${await slugOf(s)}/bookings`, {
    origin: null,
    ip: freshIp(),
    body: {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: s.when("10:00"),
      firstName: "Ann",
      phone: phone(s.country),
      email,
      ...over,
    },
  });
  const token = r.body?.manageUrl
    ? new URL(r.body.manageUrl as string).searchParams.get("token")!
    : "";
  const id = r.body?.ref
    ? ((
        await q("SELECT id FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [
          s.tenantId,
          r.body.ref,
        ])
      )[0]?.id as string)
    : "";
  return { r, token, id, email };
}
const view = (ref: string, token: string) =>
  call(h, "GET", `/public/bookings/${ref}?token=${encodeURIComponent(token)}`, {
    origin: null,
    ip: freshIp(),
  });
const row = async (id: string) =>
  (
    await q(
      "SELECT status, deposit_amount::text AS amount, deposit_status, deposit_provider, deposit_checkout_id, deposit_checkout_url, deposit_payment_id, deposit_due_at, deposit_paid_at FROM appointments WHERE id = $1",
      [id],
    )
  )[0];
const sessionId = (payUrl: string) => payUrl.split("/").pop()!;
const pay = (payUrl: string) =>
  call(h, "GET", `/dev/pay/${sessionId(payUrl)}/pay`, { origin: null });
const hook = (
  provider: string,
  tenantId: string,
  ev: { body: Buffer; headers: Record<string, string> },
) =>
  h.app.inject({
    method: "POST",
    url: `/api/v1/webhooks/${provider}/${tenantId}`,
    headers: ev.headers,
    payload: ev.body,
  });
const audits = async (tenantId: string, action: string, entityId?: string) =>
  q(
    `SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = $2 ${entityId ? "AND entity_id = $3" : ""}`,
    entityId ? [tenantId, action, entityId] : [tenantId, action],
  );
const free = async (s: Salon, date: string, time: string) =>
  (
    await call(
      h,
      "GET",
      `/public/${await slugOf(s)}/availability?serviceIds=${s.svc.cut}&staffId=${s.staff[0]}&date=${date}`,
      { origin: null },
    )
  ).body.slots.some((x: { time: string }) => x.time === time);
const sessionOf = (
  s: { tenantId: string },
  id: string,
  cs: string,
  amountCents: number,
  currency = "CAD",
  reference = "A00001",
) => ({
  id: cs,
  amountCents,
  currency,
  tenantId: s.tenantId,
  appointmentId: id,
  reference,
});

describe("Settings → Payments", () => {
  it("connects Stripe: keys checked for shape, kept encrypted, never shown or audited; one provider at a time", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto" });
    const none = await call(h, "GET", "/payments/connection", { token: s.token });
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ provider: null, connected: false, fake: true });
    expect(none.body.webhookUrls.stripe).toBe(
      `http://api.test/api/v1/webhooks/stripe/${s.tenantId}`,
    );

    const bad = await connect(s, {
      provider: "stripe",
      secretKey: "pk_test_123456789",
      webhookSecret: "nope",
    });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["secretKey", "webhookSecret"]);
    expect((await connect(s, { provider: "paypal" })).status).toBe(400);

    const keys = STRIPE();
    const ok = await connect(s, keys);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      provider: "stripe",
      connected: true,
      live: false,
      keyHint: `…${keys.secretKey.slice(-4)}`,
    });
    expect(JSON.stringify(ok.body)).not.toContain(keys.secretKey);
    expect(JSON.stringify(ok.body)).not.toContain(keys.webhookSecret);
    const stored = await q(
      "SELECT provider, status, config_enc FROM integrations WHERE tenant_id = $1",
      [s.tenantId],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0].config_enc).not.toContain(keys.secretKey.slice(8));
    const audit = await audits(s.tenantId, "payments.connect");
    expect(audit).toHaveLength(1);
    expect(audit[0].diff).toEqual({ provider: "stripe", live: false });

    // Razorpay replaces it.
    const rz = await connect(s, RAZORPAY());
    expect(rz.body).toMatchObject({ provider: "razorpay", connected: true });
    const after = await q(
      "SELECT provider, status, config_enc FROM integrations WHERE tenant_id = $1 ORDER BY provider",
      [s.tenantId],
    );
    expect(after.map((r) => [r.provider, r.status, r.config_enc === null])).toEqual([
      ["razorpay", "connected", false],
      ["stripe", "disconnected", true],
    ]);

    const off = await call(h, "DELETE", "/payments/connection", { token: s.token });
    expect(off.status).toBe(200);
    expect(off.body.connected).toBe(false);
    expect(await audits(s.tenantId, "payments.disconnect")).toHaveLength(1);
  });

  it("is for owners and managers only, and each salon sees only its own", async () => {
    const s = await salonIn(h);
    await connect(s, STRIPE());
    expect((await call(h, "GET", "/payments/connection")).status).toBe(401);
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/payments/connection", { token: desk.token })).status).toBe(403);
    expect((await connect(s, STRIPE(), desk.token)).status).toBe(403);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "DELETE", "/payments/connection", { token: stylist.token })).status).toBe(
      403,
    );
    const manager = await joinAs(h, s.token, "manager");
    expect(
      (await call(h, "GET", "/payments/connection", { token: manager.token })).body.connected,
    ).toBe(true);

    const other = await salonIn(h);
    expect(
      (await call(h, "GET", "/payments/connection", { token: other.token })).body.connected,
    ).toBe(false);
  });

  it("can't be disconnected while a booking waits for its deposit", async () => {
    const s = await canadian();
    const b = await book(s);
    expect(b.r.body.deposit.status).toBe("pending");
    const r = await call(h, "DELETE", "/payments/connection", { token: s.token });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("DEPOSITS_PENDING");
  });
});

describe("a booking that needs a deposit", () => {
  it("is held as pending with a checkout link, an email that says pay by when, and its time taken", async () => {
    const s = await canadian();
    const page = await call(h, "GET", `/public/${await slugOf(s)}`, { origin: null });
    expect(page.body.booking).toMatchObject({
      deposits: true,
      depositMode: "percent",
      depositValue: "20",
    });

    const before = Date.now();
    const b = await book(s, { serviceIds: [s.svc.cut, s.svc.colour] }); // 500 + 2000: 20 % is 500
    expect(b.r.status).toBe(201);
    expect(b.r.body.status).toBe("pending");
    expect(b.r.body.deposit).toMatchObject({
      amount: "500.00",
      currency: "CAD",
      status: "pending",
      paidAt: null,
    });
    expect(b.r.body.deposit.payUrl).toMatch(/^http:\/\/api\.test\/api\/v1\/dev\/pay\/cs_fake_/);
    const due = Date.parse(b.r.body.deposit.dueAt) - before;
    expect(due).toBeGreaterThan(31 * 60_000);
    expect(due).toBeLessThan(33 * 60_000);

    const db = await row(b.id);
    expect(db).toMatchObject({
      status: "pending",
      amount: "500.00",
      deposit_status: "pending",
      deposit_provider: "stripe",
    });
    expect(db.deposit_checkout_id).toBe(sessionId(b.r.body.deposit.payUrl));
    expect(await audits(s.tenantId, "appointment.deposit_requested", b.id)).toHaveLength(1);

    const mail = await waitForMail(h, b.email, "booking_confirmation");
    expect(mail.subject).toMatch(/^Pay your deposit to keep your booking/);

    const v = await view(b.r.body.ref, b.token);
    expect(v.body.deposit).toMatchObject({
      amount: "500.00",
      status: "pending",
      payUrl: b.r.body.deposit.payUrl,
    });
    expect(v.body.canCancel).toBe(true);
    expect(v.body.canReschedule).toBe(false);
    expect(await free(s, TUESDAY, "10:00")).toBe(false);

    const checkout = await call(h, "GET", `/dev/pay/${sessionId(b.r.body.deposit.payUrl)}`, {
      origin: null,
    });
    expect(checkout.status).toBe(200);
    expect(checkout.body).toContain("CA$500.00");
  });

  it("paying confirms it once: the signed webhook marks it paid, a receipt goes out, a replay changes nothing", async () => {
    const s = await canadian();
    const b = await book(s);
    const paid = await pay(b.r.body.deposit.payUrl);
    expect(paid.status).toBe(303);
    expect(paid.headers.location).toBe(`http://localhost:5174/manage/${b.r.body.ref}?paid=1`);

    const db = await row(b.id);
    expect(db).toMatchObject({
      status: "confirmed",
      deposit_status: "paid",
      deposit_checkout_url: null,
    });
    expect(db.deposit_payment_id).toMatch(/^pi_fake_/);
    expect(db.deposit_paid_at).not.toBeNull();
    const v = await view(b.r.body.ref, b.token);
    expect(v.body.status).toBe("confirmed");
    expect(v.body.deposit).toMatchObject({ status: "paid", payUrl: null, dueAt: null });
    expect(v.body.canReschedule).toBe(true);
    const receipt = await waitForMail(h, b.email, "deposit_received");
    expect(receipt.subject).toMatch(/^Deposit received/);

    const appt = await call(h, "GET", `/appointments/${b.id}`, { token: s.token });
    expect(appt.body.deposit).toMatchObject({ amount: "100.00", status: "paid" });

    // The same event again (providers retry): nothing changes, nothing is audited twice.
    const again = stripeEvent(
      s.keys.webhookSecret,
      sessionOf(s, b.id, db.deposit_checkout_id, 10000),
      "checkout.session.completed",
      db.deposit_payment_id,
    );
    const r = await hook("stripe", s.tenantId, again);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ received: true, handled: false });
    expect(await audits(s.tenantId, "appointment.deposit_paid", b.id)).toHaveLength(1);
    // The dev checkout can't be paid twice either.
    expect(
      (await call(h, "GET", `/dev/pay/${sessionId(b.r.body.deposit.payUrl)}`, { origin: null }))
        .body,
    ).toContain("already paid");
  });

  it("two deliveries of the payment at once: paid once, confirmed once", async () => {
    const s = await canadian();
    const b = await book(s);
    const db = await row(b.id);
    const ev = stripeEvent(
      s.keys.webhookSecret,
      sessionOf(s, b.id, db.deposit_checkout_id, 10000),
      "checkout.session.completed",
      "pi_fake_same",
    );
    const rs = await Promise.all([
      hook("stripe", s.tenantId, ev),
      hook("stripe", s.tenantId, ev),
      hook("stripe", s.tenantId, ev),
    ]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(rs.filter((r) => r.json().handled)).toHaveLength(1);
    expect(await audits(s.tenantId, "appointment.deposit_paid", b.id)).toHaveLength(1);
    expect(await audits(s.tenantId, "appointment.confirm", b.id)).toHaveLength(1);
    expect((await row(b.id)).status).toBe("confirmed");
  });

  it("refuses webhooks not signed with the salon's own secret, and for unknown salons or providers", async () => {
    const s = await canadian();
    const b = await book(s);
    const db = await row(b.id);
    const sess = sessionOf(s, b.id, db.deposit_checkout_id, 10000);

    const forged = stripeEvent("whsec_someoneelse123", sess);
    let r = await hook("stripe", s.tenantId, forged);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("INVALID_SIGNATURE");
    const tampered = stripeEvent(s.keys.webhookSecret, sess);
    r = await hook("stripe", s.tenantId, {
      body: Buffer.from(tampered.body.toString().replace("10000", "1")),
      headers: tampered.headers,
    });
    expect(r.statusCode).toBe(400);
    r = await hook("stripe", s.tenantId, {
      body: tampered.body,
      headers: { "content-type": "application/json" },
    });
    expect(r.statusCode).toBe(400);
    expect((await row(b.id)).deposit_status).toBe("pending");

    expect((await hook("paypal", s.tenantId, tampered)).statusCode).toBe(404);
    expect((await hook("stripe", "not-a-uuid", tampered)).statusCode).toBe(404);
    expect((await hook("razorpay", s.tenantId, tampered)).statusCode).toBe(404); // Stripe is what's connected
    const unconnected = await salonIn(h);
    expect((await hook("stripe", unconnected.tenantId, tampered)).statusCode).toBe(404);

    // Signed by this salon, about another salon's booking: ignored.
    const other = await canadian();
    const ob = await book(other);
    const cross = stripeEvent(s.keys.webhookSecret, {
      ...sessionOf(s, ob.id, (await row(ob.id)).deposit_checkout_id, 10000),
      tenantId: other.tenantId,
    });
    r = await hook("stripe", s.tenantId, cross);
    expect(r.json()).toEqual({ received: true, handled: false });
    expect((await row(ob.id)).deposit_status).toBe("pending");
  });

  it("an unpaid hold is released after the deadline: cancelled, its time freed; paying later is refunded", async () => {
    const s = await canadian();
    const b = await book(s);
    // Not yet due: nothing happens.
    expect(await payments.release(s.tenantId, b.id, "expired")).toBe(false);
    await q("UPDATE appointments SET deposit_due_at = now() - interval '1 minute' WHERE id = $1", [
      b.id,
    ]);
    expect(await payments.release(s.tenantId, b.id, "expired")).toBe(true);
    expect(await payments.release(s.tenantId, b.id, "expired")).toBe(false); // once

    const db = await row(b.id);
    expect(db).toMatchObject({
      status: "cancelled",
      deposit_status: "expired",
      deposit_checkout_url: null,
    });
    const cancelled = await q("SELECT cancel_reason FROM appointments WHERE id = $1", [b.id]);
    expect(cancelled[0].cancel_reason).toBe("Deposit not paid in time");
    expect(await free(s, TUESDAY, "10:00")).toBe(true);
    expect(
      (await call(h, "GET", `/dev/pay/${sessionId(b.r.body.deposit.payUrl)}`, { origin: null }))
        .body,
    ).toContain("closed");

    // The client paid at the provider just as the hold ran out: the money goes back.
    const late = stripeEvent(
      s.keys.webhookSecret,
      sessionOf(s, b.id, db.deposit_checkout_id, 10000),
      "checkout.session.completed",
      "pi_fake_late",
    );
    expect((await hook("stripe", s.tenantId, late)).json().handled).toBe(true);
    expect(await row(b.id)).toMatchObject({
      status: "cancelled",
      deposit_status: "refunded",
      deposit_payment_id: "pi_fake_late",
    });
    const refunds = (await call(h, "GET", "/dev/pay/refunds", { origin: null })).body.data;
    expect(refunds.filter((x: { paymentId: string }) => x.paymentId === "pi_fake_late")).toEqual([
      expect.objectContaining({ amountCents: 10000, currency: "CAD" }),
    ]);
    expect(await audits(s.tenantId, "appointment.deposit_refunded", b.id)).toHaveLength(1);
    expect((await hook("stripe", s.tenantId, late)).json().handled).toBe(false); // refunded once
  });

  it("the provider saying the checkout expired releases the hold at once", async () => {
    const s = await canadian();
    const b = await book(s);
    const db = await row(b.id);
    const ev = stripeEvent(
      s.keys.webhookSecret,
      sessionOf(s, b.id, db.deposit_checkout_id, 10000),
      "checkout.session.expired",
    );
    expect((await hook("stripe", s.tenantId, ev)).json()).toEqual({
      received: true,
      handled: true,
    });
    expect(await row(b.id)).toMatchObject({ status: "cancelled", deposit_status: "expired" });
  });

  it("the client cancelling: unpaid, the checkout closes; paid and in time, the deposit is refunded", async () => {
    const s = await canadian();
    const unpaid = await book(s);
    const c1 = await call(
      h,
      "PATCH",
      `/public/bookings/${unpaid.r.body.ref}?token=${encodeURIComponent(unpaid.token)}`,
      {
        origin: null,
        ip: freshIp(),
        body: { action: "cancel" },
      },
    );
    expect(c1.status).toBe(200);
    expect(c1.body.status).toBe("cancelled");
    expect(c1.body.deposit).toMatchObject({ status: "expired", payUrl: null });
    expect(
      (
        await call(h, "GET", `/dev/pay/${sessionId(unpaid.r.body.deposit.payUrl)}/pay`, {
          origin: null,
        })
      ).status,
    ).toBe(303);
    expect((await row(unpaid.id)).deposit_status).toBe("expired"); // the closed checkout took no money

    const paid = await book(s, { startsAt: s.when("11:00") });
    await pay(paid.r.body.deposit.payUrl);
    const c2 = await call(
      h,
      "PATCH",
      `/public/bookings/${paid.r.body.ref}?token=${encodeURIComponent(paid.token)}`,
      {
        origin: null,
        ip: freshIp(),
        body: { action: "cancel" },
      },
    );
    expect(c2.body).toMatchObject({ status: "cancelled", deposit: { status: "refunded" } });
    const pi = (await row(paid.id)).deposit_payment_id;
    expect(
      (await call(h, "GET", "/dev/pay/refunds", { origin: null })).body.data.some(
        (x: { paymentId: string }) => x.paymentId === pi,
      ),
    ).toBe(true);
  });

  it("the salon cancelling from the calendar while the client pays: the payment is refunded", async () => {
    const s = await canadian();
    const b = await book(s);
    expect(
      (await call(h, "POST", `/appointments/${b.id}/cancel`, { token: s.token, body: {} })).status,
    ).toBe(200);
    await pay(b.r.body.deposit.payUrl);
    expect(await row(b.id)).toMatchObject({ status: "cancelled", deposit_status: "refunded" });
  });

  it("a salon that accepts bookings by hand: paid stays pending for the salon to confirm", async () => {
    const s = await canadian({ depositMode: "fixed", depositValue: "15", autoConfirm: false });
    const b = await book(s, { serviceIds: [s.svc.cut, s.svc.colour] });
    expect(b.r.body.deposit.amount).toBe("15.00"); // fixed: once per booking
    await pay(b.r.body.deposit.payUrl);
    expect(await row(b.id)).toMatchObject({ status: "pending", deposit_status: "paid" });
  });

  it("no deposit without a connected account, for a free service, or when the service says none", async () => {
    const unconnected = await salonIn(h, { timezone: "America/Toronto" });
    await policy(unconnected, { depositMode: "full" });
    const u = { ...unconnected, country: "CA" as const, when: (t: string) => toronto(TUESDAY, t) };
    const page = await call(h, "GET", `/public/${await slugOf(u)}`, { origin: null });
    expect(page.body.booking.deposits).toBe(false);
    const b1 = await book(u);
    expect(b1.r.body).toMatchObject({ status: "confirmed", deposit: null });

    const s = await canadian({ depositMode: "full" });
    const freebie = await call(h, "POST", "/services", {
      token: s.token,
      body: { name: "Consult", durationMin: 30, price: "0" },
    });
    await call(h, "PUT", `/staff/${s.staff[0]}/services`, {
      token: s.token,
      body: { services: [{ serviceId: s.svc.cut }, { serviceId: freebie.body.id }] },
    });
    const b2 = await book(s, { serviceIds: [freebie.body.id] });
    expect(b2.r.body).toMatchObject({ status: "confirmed", deposit: null });
    expect((await row(b2.id)).deposit_status).toBeNull();

    const patched = await call(h, "PATCH", `/services/${s.svc.cut}`, {
      token: s.token,
      body: { depositOverride: { mode: "none", value: "0" } },
    });
    expect(patched.status).toBe(200);
    const p2 = await call(h, "GET", `/public/${await slugOf(s)}`, { origin: null });
    expect(p2.body.services.find((x: { id: string }) => x.id === s.svc.cut).deposit).toEqual({
      mode: "none",
      value: "0",
    });
    const b3 = await book(s, { startsAt: s.when("11:00") });
    expect(b3.r.body).toMatchObject({ status: "confirmed", deposit: null });
  });

  it("a provider that fails: no booking is left behind, and the client is told to try again", async () => {
    const s = await canadian();
    const adapters = (
      payments as unknown as {
        adapters: Record<string, { createCheckout: () => Promise<unknown> }>;
      }
    ).adapters;
    const spy = jest
      .spyOn(adapters.stripe!, "createCheckout")
      .mockRejectedValueOnce(new Error("Stripe is down"));
    const b = await book(s);
    spy.mockRestore();
    expect(b.r.status).toBe(503);
    expect(b.r.body.error.code).toBe("PAYMENT_UNAVAILABLE");
    const left = await q(
      "SELECT status FROM appointments WHERE tenant_id = $1 AND deleted_at IS NULL",
      [s.tenantId],
    );
    expect(left.map((r) => r.status)).toEqual(["cancelled"]);
    expect(await free(s, TUESDAY, "10:00")).toBe(true);
  });
});

describe("Razorpay (India)", () => {
  it("takes the deposit through a payment link and its X-Razorpay-Signature webhook", async () => {
    const s = await salonIn(h); // Asia/Kolkata: INR
    const keys = RAZORPAY();
    await connect(s, keys);
    await policy(s, { depositMode: "percent", depositValue: "10" });
    const ind = { ...s, country: "IN" as const, when: (t: string) => at(TUESDAY, t) };
    const b = await book(ind);
    expect(b.r.body.deposit).toMatchObject({ amount: "50.00", currency: "INR", status: "pending" });
    expect(sessionId(b.r.body.deposit.payUrl)).toMatch(/^plink_fake_/);

    const db = await row(b.id);
    const ev = razorpayEvent(
      keys.webhookSecret,
      sessionOf(s, b.id, db.deposit_checkout_id, 5000, "INR"),
    );
    // The signature is the hex HMAC-SHA256 of the raw body with the webhook secret.
    expect(ev.headers["x-razorpay-signature"]).toBe(
      createHmac("sha256", keys.webhookSecret).update(ev.body).digest("hex"),
    );
    const bad = await hook("razorpay", s.tenantId, {
      body: ev.body,
      headers: { ...ev.headers, "x-razorpay-signature": "0".repeat(64) },
    });
    expect(bad.statusCode).toBe(400);
    expect((await hook("razorpay", s.tenantId, ev)).json()).toEqual({
      received: true,
      handled: true,
    });
    expect(await row(b.id)).toMatchObject({ status: "confirmed", deposit_status: "paid" });
    expect((await row(b.id)).deposit_payment_id).toMatch(/^pay_fake_/);
    // Phase 18B: the receipt is mailed in the background (now after looking up the salon's own sender): wait for it.
    expect(await waitForMail(h, b.email, "deposit_received")).toBeTruthy();
  });
});
