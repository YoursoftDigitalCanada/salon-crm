// Phase 11 "Pay balance" (PLAN.md §2I "Deposits/payments in chat", review log #61): a sale that still owes money gets a
// link to the salon's own Stripe or Razorpay checkout for exactly what's left, sent to the client when asked. Paid, the
// provider's signed webhook adds an online payment and the sale is paid (its e-bill follows). A replaced link stops
// working, and one paid anyway is given back. PAYMENTS_MODE=fake plays the providers (GET /dev/pay/:id/pay pays).
import { stripeEvent } from "../src/modules/payments/fake";
import { PaymentsService } from "../src/modules/payments/payments.service";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const uniq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const STRIPE = () => ({ provider: "stripe", secretKey: `sk_test_${uniq()}abcdefgh`, webhookSecret: `whsec_${uniq()}abcdefgh` });
const RAZORPAY = () => ({ provider: "razorpay", keyId: `rzp_test_${uniq()}abcdefgh`, keySecret: `secret${uniq()}`, webhookSecret: `hook${uniq()}` });
const phone = () => `+1416${String(Date.now() % 10_000).padStart(4, "0")}${String(++n % 1000).padStart(3, "0")}`;
type Link = { id: string; url: string; amount: string; currency: string; status: string; sentTo?: { channel: string; to: string } };

async function salon(keys: Record<string, string> | null = STRIPE()) {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  if (keys) expect((await call(h, "PUT", "/payments/connection", { token: s.token, body: keys })).status).toBe(200);
  return { ...s, keys };
}
const cut = (s: Salon) => ({ type: "service", refId: s.svc.cut, staffId: s.staff[0] });
/** A sale of one cut with 10.00 paid in cash: the rest is owed. */
async function partSale(s: Salon, clientBody: Record<string, unknown> = {}) {
  const client = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", phone: phone(), ...clientBody } })).body.id as string;
  const r = await call(h, "POST", "/sales", { token: s.token, body: { clientId: client, items: [cut(s)], payments: [{ method: "cash", amount: "10" }] } });
  expect(r.status).toBe(201);
  expect(r.body.status).toBe("partially_paid");
  return { id: r.body.id as string, total: r.body.total as string, client };
}
const link = (s: Salon, saleId: string, body: Record<string, unknown> = {}) => call(h, "POST", `/sales/${saleId}/pay-link`, { token: s.token, body });
const checkoutOf = (l: Link) => new URL(l.url).pathname.split("/").pop()!;
const pay = (l: Link) => h.app.inject({ method: "GET", url: `/api/v1/dev/pay/${checkoutOf(l)}/pay` });
const sale = async (s: Salon, id: string) => (await call(h, "GET", `/sales/${id}`, { token: s.token })).body;

describe("Pay balance links", () => {
  it("a part-paid sale gets a link for exactly what's left; paying it pays the sale through Stripe, once", async () => {
    const s = await salon();
    const sl = await partSale(s);
    const due = (Number(sl.total) - 10).toFixed(2);
    const r = await link(s, sl.id);
    expect(r.status).toBe(201);
    const l = r.body as Link;
    expect(l).toMatchObject({ amount: due, currency: "CAD", status: "open", url: expect.stringMatching(/\/dev\/pay\/cs_fake_/) });
    expect((await pay(l)).statusCode).toBe(303);
    const after = await sale(s, sl.id);
    expect(after).toMatchObject({ status: "paid", paidTotal: sl.total, invoiceNo: expect.any(String) });
    const [p] = await q("SELECT method, amount::text, provider, provider_payment_id FROM payments WHERE sale_id = $1 AND method = 'online'", [sl.id]);
    expect(p).toMatchObject({ method: "online", amount: due, provider: "stripe", provider_payment_id: expect.stringMatching(/^pi_fake_/) });
    expect((await call(h, "GET", `/sales/${sl.id}/pay-links`, { token: s.token })).body.data).toEqual([expect.objectContaining({ id: l.id, status: "paid", paidAt: expect.any(String) })]);
    // Stripe sends the same payment again: nothing more is added.
    const payments = h.app.get(PaymentsService);
    const ev = stripeEvent(s.keys!.webhookSecret!, { id: checkoutOf(l), amountCents: Math.round(Number(due) * 100), currency: "CAD", tenantId: s.tenantId, saleId: sl.id, reference: "S" }, "checkout.session.completed", p.provider_payment_id);
    expect(await payments.webhook("stripe", s.tenantId, ev.body, ev.headers)).toEqual({ received: true, handled: false });
    expect((await q("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1", [sl.id]))[0].n).toBe(2);
    // No more links once paid.
    expect((await link(s, sl.id)).body.error.code).toBe("SALE_CLOSED");
    // A refund of the sale goes back through Stripe for the online part.
    const before = await h.redis.llen("devpay:refunds");
    const refund = await call(h, "POST", `/sales/${sl.id}/refund`, { token: s.token, body: { reason: "Unhappy" } });
    expect(refund.status).toBeLessThan(300);
    expect(await h.redis.llen("devpay:refunds")).toBe(before + 1);
    expect(JSON.parse((await h.redis.lindex("devpay:refunds", 0))!)).toMatchObject({ paymentId: p.provider_payment_id, amountCents: Math.round(Number(due) * 100) });
  });

  it("a new link replaces the open one; the old one paid anyway is given back", async () => {
    const s = await salon();
    const sl = await partSale(s);
    const first = (await link(s, sl.id)).body as Link;
    const second = (await link(s, sl.id)).body as Link;
    expect(second.id).not.toBe(first.id);
    const rows = await q("SELECT id, status FROM payment_links WHERE sale_id = $1 ORDER BY created_at", [sl.id]);
    expect(rows.map((r) => r.status)).toEqual(["cancelled", "open"]);
    // The stand-in closes the replaced checkout, as the provider would.
    const page = await h.app.inject({ method: "GET", url: `/api/v1/dev/pay/${checkoutOf(first)}` });
    expect(page.body).toContain("closed");
    // Stripe delivers a payment for it anyway (paid in another tab before it closed): refunded at once.
    const payments = h.app.get(PaymentsService);
    const before = await h.redis.llen("devpay:refunds");
    const ev = stripeEvent(s.keys!.webhookSecret!, { id: checkoutOf(first), amountCents: 1000, currency: "CAD", tenantId: s.tenantId, saleId: sl.id, reference: "S" }, "checkout.session.completed", "pi_fake_late");
    expect((await payments.webhook("stripe", s.tenantId, ev.body, ev.headers)).handled).toBe(true);
    expect(await h.redis.llen("devpay:refunds")).toBe(before + 1);
    expect(JSON.parse((await h.redis.lindex("devpay:refunds", 0))!)).toMatchObject({ paymentId: "pi_fake_late", amountCents: 1000 });
    expect((await q("SELECT status FROM payment_links WHERE id = $1", [first.id]))[0].status).toBe("refunded");
    expect((await sale(s, sl.id)).status).toBe("partially_paid");
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'sale.pay_link%' ORDER BY created_at", [sl.id])).map((r) => r.action)).toEqual(["sale.pay_link", "sale.pay_link", "sale.pay_link_refunded"]);
  });

  it("the balance paid at the till meanwhile: the link's payment is given back", async () => {
    const s = await salon();
    const sl = await partSale(s);
    const l = (await link(s, sl.id)).body as Link;
    const rest = (Number(sl.total) - 10).toFixed(2);
    expect((await call(h, "POST", `/sales/${sl.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: rest }] } })).status).toBeLessThan(300);
    const before = await h.redis.llen("devpay:refunds");
    expect((await pay(l)).statusCode).toBe(303);
    expect(await h.redis.llen("devpay:refunds")).toBe(before + 1);
    expect((await q("SELECT status FROM payment_links WHERE id = $1", [l.id]))[0].status).toBe("refunded");
    expect((await q("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND method = 'online'", [sl.id]))[0].n).toBe(0);
  });

  it("works on Razorpay too", async () => {
    const s = await salon(RAZORPAY());
    const sl = await partSale(s);
    const l = (await link(s, sl.id)).body as Link;
    expect(l.url).toMatch(/\/dev\/pay\/plink_fake_/);
    expect((await pay(l)).statusCode).toBe(303);
    expect((await sale(s, sl.id)).status).toBe("paid");
    expect((await q("SELECT provider FROM payments WHERE sale_id = $1 AND method = 'online'", [sl.id]))[0].provider).toBe("razorpay");
  });

  it("sends the link by email or text in the client's language; WhatsApp only inside the 24 hours", async () => {
    const s = await salon();
    const email = `pay${uniq()}@example.com`;
    const sl = await partSale(s, { email, locale: "fr" });
    const byEmail = await link(s, sl.id, { send: "email" });
    expect(byEmail.status).toBe(201);
    expect(byEmail.body.sentTo).toEqual({ channel: "email", to: email });
    let mail: { subject: string }[] = [];
    for (let i = 0; i < 100 && !mail.length; i++) {
      mail = (await call(h, "GET", `/dev/mail?to=${encodeURIComponent(email)}`)).body.data;
      if (!mail.length) await new Promise((r) => setTimeout(r, 50));
    }
    expect(mail[0]!.subject).toMatch(/restant à payer$/);
    expect(JSON.stringify(mail[0])).toContain(new URL((byEmail.body as Link).url).pathname);
    const byText = await link(s, sl.id, { send: "sms" });
    expect(byText.body.sentTo).toMatchObject({ channel: "sms" });
    const logs = await q("SELECT channel, event, body FROM notification_log WHERE tenant_id = $1 AND event = 'payment_link' ORDER BY created_at", [s.tenantId]);
    expect(logs.map((l) => l.channel)).toEqual(["email", "sms"]);
    expect(logs[1].body).toContain((byText.body as Link).url);
    // The client hasn't written on WhatsApp: refused, nothing made.
    const wa = await link(s, sl.id, { send: "whatsapp" });
    expect(wa.status).toBe(409);
    expect(wa.body.error.code).toBe("WHATSAPP_WINDOW_CLOSED");
    expect((await q("SELECT count(*)::int AS n FROM payment_links WHERE sale_id = $1 AND status = 'open'", [sl.id]))[0].n).toBe(1);
    // No email on file: a clear refusal.
    const other = await partSale(s);
    const noEmail = await link(s, other.id, { send: "email" });
    expect(noEmail.status).toBe(400);
    expect(noEmail.body.error.fields).toEqual({ send: ["The client has no email address"] });
  });

  it("refused without a connected provider, on a paid sale, or for another salon's sale", async () => {
    const none = await salon(null);
    const sl = await partSale(none);
    const r = await link(none, sl.id);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("PAYMENTS_NOT_CONNECTED");
    const s = await salon();
    const paid = await call(h, "POST", "/sales", { token: s.token, body: { items: [cut(s)], payments: [{ method: "cash", amount: "1000" }] } });
    expect((await link(s, paid.body.id)).body.error.code).toBe("SALE_CLOSED");
    expect((await link(s, sl.id)).status).toBe(404);
    expect((await call(h, "POST", `/sales/${sl.id}/pay-link`, { body: {} })).status).toBe(401);
  });
});
