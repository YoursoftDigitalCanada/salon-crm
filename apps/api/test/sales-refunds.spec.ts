// Phase 8 refunds and void (PLAN.md §2G "Refunds (full/partial), void", §5.7 refunds): money goes back on the sale's
// own payments; lines can be refunded a few at a time and add up to exactly what was paid; a deposit taken through
// Stripe goes back through Stripe; a void gives the till's money back and frees the booking for a new checkout.
import { provinceOf, saleTotals } from "@salon/domain";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const book = bookIn(() => h);
const TUESDAY = nextWeekday(2);
const cents = (c: number) => (c / 100).toFixed(2);
let n = 0;
const uniq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;

async function ontario(): Promise<Salon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  return s;
}
const sell = async (s: Salon, body: Record<string, unknown>) => {
  const r = await call(h, "POST", "/sales", { token: s.token, body });
  if (r.status !== 201) throw new Error(`sale: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const refund = (s: Salon, id: string, body: Record<string, unknown>, opts: { token?: string; key?: string } = {}) =>
  call(h, "POST", `/sales/${id}/refund`, { token: opts.token ?? s.token, body: { reason: "Client unhappy", ...body }, headers: opts.key ? { "idempotency-key": opts.key } : {} });
const voidSale = (s: Salon, id: string, token = s.token) => call(h, "POST", `/sales/${id}/void`, { token, body: { reason: "Rang up the wrong client" } });
async function product(s: Salon, name = "Shampoo", price = "24") {
  return (await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, $2, $3) RETURNING id", [s.tenantId, name, price]))[0].id as string;
}
async function booked(s: Salon, time = "10:00") {
  const r = await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, time, "-05:00") });
  if (r.status !== 201) throw new Error(`book: ${r.status}`);
  return r.body.id as string;
}

describe("refunds", () => {
  it("everything back: the tip too, on the payments newest first; the sale is refunded; audited", async () => {
    const s = await ontario();
    const sale = await sell(s, { items: [{ type: "service", refId: s.svc.cut }], tip: "20", payments: [{ method: "card", amount: "300" }, { method: "cash", amount: "285" }] });
    expect(sale).toMatchObject({ total: "585.00", status: "paid" });
    const r = await refund(s, sale.id, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "refunded", refunded: "585.00", refundedTotal: "585.00", invoiceNo: sale.invoiceNo });
    // Newest payment first: the cash, then the card.
    const [card, cash] = sale.payments.map((p: { id: string }) => p.id);
    expect(r.body.refunds.map((x: { paymentId: string; itemId: string | null; qty: number; amount: string }) => [x.paymentId, x.itemId, x.qty, x.amount])).toEqual([
      [cash, sale.items[0].id, 1, "285.00"],
      [card, sale.items[0].id, 0, "280.00"],
      [card, null, 0, "20.00"],
    ]);
    expect(r.body.payments.map((p: { status: string; refunded: string }) => [p.status, p.refunded])).toEqual([
      ["refunded", "300.00"],
      ["refunded", "285.00"],
    ]);
    expect(r.body.items[0].refundedQty).toBe(1);
    const audit = await q("SELECT action, diff FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [sale.id]);
    expect(audit.map((x) => x.action)).toEqual(["sale.create", "sale.refund"]);
    expect(audit[1].diff).toMatchObject({ amount: "585.00", reason: "Client unhappy", full: true, tip: "20.00" });
    // Nothing left.
    const again = await refund(s, sale.id, {});
    expect([again.status, again.body.error.code]).toEqual([409, "NOTHING_TO_REFUND"]);
    expect((await call(h, "GET", `/sales?status=refunded`, { token: s.token })).body.data.map((x: { id: string }) => x.id)).toEqual([sale.id]);
  });

  it("three bottles refunded one at a time give back exactly what was paid, discounts and tax included", async () => {
    const s = await ontario();
    const shampoo = await product(s, "Shampoo", "10");
    const sale = await sell(s, {
      items: [{ type: "product", refId: shampoo, qty: 3 }, { type: "service", refId: s.svc.cut }],
      cartDiscount: { type: "fixed", amount: "1" },
      payments: [{ method: "cash", amount: "1000" }],
    });
    const want = saleTotals(
      [
        { key: "s", unitPriceCents: 1000, qty: 3, components: [provinceOf("ON")!.federal], inclusive: false },
        { key: "c", unitPriceCents: 50_000, qty: 1, components: [provinceOf("ON")!.federal], inclusive: false },
      ],
      { cartDiscount: { type: "fixed", cents: 100 } },
    );
    expect(sale.items[0].total).toBe(cents(want.lines[0]!.totalCents));
    const bottle = sale.items[0].id;
    const amounts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await refund(s, sale.id, { items: [{ itemId: bottle, qty: 1 }], restock: true });
      expect([r.status, r.body.status]).toEqual([200, "paid"]);
      amounts.push(r.body.refunded);
    }
    expect(amounts.reduce((a, x) => a + Math.round(Number(x) * 100), 0)).toBe(want.lines[0]!.totalCents);
    // Shared as evenly as the cents allow.
    expect(Math.max(...amounts.map(Number)) - Math.min(...amounts.map(Number))).toBeLessThanOrEqual(0.01);
    const fourth = await refund(s, sale.id, { items: [{ itemId: bottle, qty: 1 }] });
    expect([fourth.status, fourth.body.error.fields]).toEqual([400, { "items.0.qty": ["Already refunded"] }]);
    // The product's refunds are marked for restocking; a service's never is.
    const rows = await q("SELECT r.restock FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.sale_id = $1", [sale.id]);
    expect(rows.every((x) => x.restock)).toBe(true);
    const cut = await refund(s, sale.id, { items: [{ itemId: sale.items[1].id, qty: 1 }], restock: true });
    expect(cut.body).toMatchObject({ status: "refunded", refundedTotal: sale.total });
    expect(cut.body.refunds.at(-1)).toMatchObject({ itemId: sale.items[1].id, restock: false });
  });

  it("some lines with the tip; asking for more than is left is a field error", async () => {
    const s = await ontario();
    const shampoo = await product(s);
    const sale = await sell(s, { items: [{ type: "product", refId: shampoo, qty: 2 }, { type: "service", refId: s.svc.cut }], tip: "10", payments: [{ method: "cash", amount: "700" }] });
    const over = await refund(s, sale.id, { items: [{ itemId: sale.items[0].id, qty: 3 }] });
    expect([over.status, over.body.error.fields]).toEqual([400, { "items.0.qty": ["Only 2 left to refund"] }]);
    const r = await refund(s, sale.id, { items: [{ itemId: sale.items[0].id, qty: 2 }], tip: true });
    expect(r.body).toMatchObject({ status: "paid", refunded: cents(Math.round(Number(sale.items[0].total) * 100) + 1000) });
    const left = await refund(s, sale.id, { items: [{ itemId: sale.items[0].id, qty: 1 }] });
    expect(left.body.error.fields).toEqual({ "items.0.qty": ["Already refunded"] });
    // The tip went back already: the rest is the cut alone.
    const rest = await refund(s, sale.id, {});
    expect(rest.body).toMatchObject({ status: "refunded", refunded: sale.items[1].total });
  });

  it("only a fully paid sale; bad input is a 400 with fields; unknown lines are 404", async () => {
    const s = await ontario();
    const open = await sell(s, { items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "100" }] });
    const r = await refund(s, open.id, {});
    expect([r.status, r.body.error.code]).toEqual([409, "SALE_NOT_PAID"]);
    const paid = await sell(s, { items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "565" }] });
    const other = await sell(s, { items: [{ type: "service", refId: s.svc.cut }] });
    const bad = async (body: Record<string, unknown>) => (await refund(s, paid.id, body)).body.error.fields;
    expect(await bad({ reason: " " })).toEqual({ reason: ["Required"] });
    expect(await bad({ items: [] })).toEqual({ items: ["Pick what to refund"] });
    expect(await bad({ items: [{ itemId: paid.items[0].id, qty: 0 }] })).toEqual({ "items.0.qty": ["At least 1"] });
    expect(await bad({ items: [{ itemId: paid.items[0].id, qty: 1 }, { itemId: paid.items[0].id, qty: 1 }] })).toEqual({ "items.1.itemId": ["This line is already in the refund"] });
    expect(await bad({ reason: "x".repeat(201) })).toEqual({ reason: ["At most 200 characters"] });
    const stranger = await refund(s, paid.id, { items: [{ itemId: other.items[0].id, qty: 1 }] });
    expect([stranger.status, stranger.body.error.fields]).toEqual([404, { "items.0.itemId": ["Sale line not found"] }]);
  });

  it("two refunds of the whole sale at once: one gives the money back", async () => {
    const s = await ontario();
    const sale = await sell(s, { items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "565" }] });
    const rs = await Promise.all(Array.from({ length: 4 }, () => refund(s, sale.id, {})));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect((await q("SELECT sum(r.amount)::text AS t FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.sale_id = $1", [sale.id]))[0].t).toBe("565.00");
  });

  it("the same Idempotency-Key gives back once", async () => {
    const s = await ontario();
    const shampoo = await product(s);
    const sale = await sell(s, { items: [{ type: "product", refId: shampoo, qty: 3 }], payments: [{ method: "card", amount: "81.36" }] });
    const body = { items: [{ itemId: sale.items[0].id, qty: 1 }] };
    const a = await refund(s, sale.id, body, { key: `refund-${uniq()}` });
    const key = `refund-${uniq()}`;
    const b1 = await refund(s, sale.id, body, { key });
    const b2 = await refund(s, sale.id, body, { key });
    expect([a.status, b1.status, b2.status]).toEqual([200, 200, 200]);
    expect(b2.body.refunds).toHaveLength(2);
    expect(b2.body.items[0].refundedQty).toBe(2);
  });

  it("a booking deposit paid through Stripe goes back through Stripe; if Stripe can't, nothing is refunded", async () => {
    const s = await ontario();
    const connect = await call(h, "PUT", "/payments/connection", { token: s.token, body: { provider: "stripe", secretKey: `sk_test_${uniq()}abcdefgh`, webhookSecret: `whsec_${uniq()}abcdefgh` } });
    expect(connect.status).toBe(200);
    const appt = await booked(s);
    const pi = `pi_fake_sale_${uniq()}`;
    await q("UPDATE appointments SET deposit_amount = 100, deposit_status = 'paid', deposit_provider = 'stripe', deposit_payment_id = $2 WHERE id = $1", [appt, pi]);
    const sale = await sell(s, { appointmentId: appt, items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "465" }] });
    // The till's card first, then the deposit, through Stripe.
    const part = await refund(s, sale.id, { items: [{ itemId: sale.items[0].id, qty: 1 }] });
    expect(part.status).toBe(200);
    expect(part.body.refunds.map((r: { amount: string }) => r.amount)).toEqual(["465.00", "100.00"]);
    const fake = (await call(h, "GET", "/dev/pay/refunds", { origin: null })).body.data as { paymentId: string; amountCents?: number }[];
    expect(fake.filter((x) => x.paymentId === pi)).toHaveLength(1);
    expect((await q("SELECT provider_refund_id FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.provider_payment_id = $1", [pi]))[0].provider_refund_id).toBeTruthy();

    // Without the connection, Stripe can't give it back: a 502 and the sale as it was.
    const s2 = await ontario();
    const appt2 = await booked(s2);
    await q("UPDATE appointments SET deposit_amount = 100, deposit_status = 'paid', deposit_provider = 'stripe', deposit_payment_id = $2 WHERE id = $1", [appt2, `pi_fake_gone_${uniq()}`]);
    const sale2 = await sell(s2, { appointmentId: appt2, items: [{ type: "service", refId: s2.svc.cut }], payments: [{ method: "cash", amount: "465" }] });
    const r = await refund(s2, sale2.id, {});
    expect([r.status, r.body.error.code]).toEqual([502, "REFUND_FAILED"]);
    expect(r.body.error.message).toMatch(/^Stripe didn't give the 100\.00 back: nothing was refunded/);
    const after = (await call(h, "GET", `/sales/${sale2.id}`, { token: s2.token })).body;
    expect(after).toMatchObject({ status: "paid", refundedTotal: "0.00", refunds: [] });
    // Any refund that needs the deposit fails the same way.
    expect((await refund(s2, sale2.id, { items: [{ itemId: sale2.items[0].id, qty: 1 }] })).status).toBe(502);
  });
});

describe("void", () => {
  it("gives the till's money back, keeps the invoice number, and frees the booking (its deposit kept) for a new checkout", async () => {
    const s = await ontario();
    const appt = await booked(s);
    await q("UPDATE appointments SET deposit_amount = 100, deposit_status = 'paid', deposit_provider = 'stripe', deposit_payment_id = $2 WHERE id = $1", [appt, `pi_fake_void_${uniq()}`]);
    const sale = await sell(s, { appointmentId: appt, items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "cash", amount: "465" }] });
    const r = await voidSale(s, sale.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "void", invoiceNo: sale.invoiceNo, refundedTotal: "465.00" });
    expect(r.body.refunds).toEqual([expect.objectContaining({ amount: "465.00", reason: "Void: Rang up the wrong client", itemId: null })]);
    expect(r.body.payments.map((p: { method: string; status: string }) => [p.method, p.status])).toEqual([
      ["online", "succeeded"],
      ["cash", "refunded"],
    ]);
    const audit = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'sale.void'", [sale.id]);
    expect(audit[0].diff).toMatchObject({ reason: "Rang up the wrong client", from: "paid", invoiceNo: sale.invoiceNo, givenBack: "465.00" });
    // The booking can be checked out again, its deposit counted again.
    const again = await sell(s, { appointmentId: appt, items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "465" }] });
    expect(again).toMatchObject({ status: "paid", paidTotal: "565.00" });
    expect(again.invoiceNo).not.toBe(sale.invoiceNo);
    // Once only; a voided sale takes no refund or payment.
    expect((await voidSale(s, sale.id)).body.error.code).toBe("SALE_VOID");
    expect((await refund(s, sale.id, {})).body.error.code).toBe("SALE_VOID");
    expect((await call(h, "POST", `/sales/${sale.id}/payments`, { token: s.token, body: { payments: [{ method: "cash", amount: "1" }] } })).status).toBe(409);
  });

  it("an open sale voids with nothing to give back; a sale with refunds can't be voided", async () => {
    const s = await ontario();
    const open = await sell(s, { items: [{ type: "service", refId: s.svc.cut }] });
    const v = await voidSale(s, open.id);
    expect(v.body).toMatchObject({ status: "void", invoiceNo: null, refunds: [] });
    const paid = await sell(s, { items: [{ type: "service", refId: s.svc.cut }], tip: "5", payments: [{ method: "card", amount: "570" }] });
    await refund(s, paid.id, { items: [{ itemId: paid.items[0].id, qty: 1 }] });
    const no = await voidSale(s, paid.id);
    expect([no.status, no.body.error.code]).toEqual([409, "HAS_REFUNDS"]);
    const bad = await call(h, "POST", `/sales/${paid.id}/void`, { token: s.token, body: {} });
    expect([bad.status, bad.body.error.fields]).toEqual([400, { reason: ["Required"] }]);
  });
});

describe("who can give money back", () => {
  it("owners and managers refund and void; reception and stylists can't; no token is 401", async () => {
    const s = await ontario();
    const mk = () => sell(s, { items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "565" }] });
    const desk = await joinAs(h, s.token, "receptionist");
    const stylist = await joinAs(h, s.token, "staff");
    const manager = await joinAs(h, s.token, "manager");
    const a = await mk();
    for (const t of [desk.token, stylist.token]) {
      expect((await refund(s, a.id, {}, { token: t })).status).toBe(403);
      expect((await voidSale(s, a.id, t)).status).toBe(403);
    }
    expect((await call(h, "POST", `/sales/${a.id}/refund`, { body: { reason: "x" } })).status).toBe(401);
    expect((await refund(s, a.id, {}, { token: manager.token })).status).toBe(200);
    expect((await voidSale(s, (await mk()).id, manager.token)).status).toBe(200);
  });

  it("another salon gets 404", async () => {
    const s = await ontario();
    const sale = await sell(s, { items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "card", amount: "565" }] });
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "POST", url: `/sales/${sale.id}/refund`, body: { reason: "x" } },
      { method: "POST", url: `/sales/${sale.id}/void`, body: { reason: "x" } },
    ]);
    expect((await call(h, "GET", `/sales/${sale.id}`, { token: s.token })).body.status).toBe("paid");
  });
});
