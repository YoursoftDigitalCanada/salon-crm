// Phase 8 POS sales (PLAN.md §2G "POS & checkout", §5.7): ring up services and products with line and cart discounts,
// sales tax (Canada's provinces, India's CGST + SGST / IGST), tips and split payments; a paid sale gets the next
// gap-free invoice number; checking out a booking counts its paid deposit and completes the visit.
import { indiaGst, provinceOf, saleTotals } from "@salon/domain";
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
const sell = (s: { token: string }, body: Record<string, unknown>, opts: { token?: string; key?: string } = {}) =>
  call(h, "POST", "/sales", { token: opts.token ?? s.token, body, headers: opts.key ? { "idempotency-key": opts.key } : {} });
const pay = (s: { token: string }, id: string, payments: unknown[], token = s.token) => call(h, "POST", `/sales/${id}/payments`, { token, body: { payments } });
const cents = (c: number) => (c / 100).toFixed(2);

/** A salon in Ontario (HST 13 %) with the province preset applied. */
async function ontario(province = "ON"): Promise<Salon> {
  const s = await salonIn(h, { timezone: province === "BC" ? "America/Vancouver" : "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province } });
  if (p.status !== 200) throw new Error(`preset: ${p.status} ${JSON.stringify(p.body)}`);
  return s;
}
const cut = (s: Salon, over: Record<string, unknown> = {}) => ({ type: "service", refId: s.svc.cut, ...over });
async function client(s: Salon, firstName = "Mira") {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName, lastName: "Shah", phone: `+1416555${String(Math.floor(Math.random() * 9000) + 1000)}` } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function product(s: Salon, name = "Shampoo", price = "24") {
  return (await q("INSERT INTO products (tenant_id, name, sell_price, hsn_code) VALUES ($1, $2, $3, '3305') RETURNING id", [s.tenantId, name, price]))[0].id as string;
}
async function booked(s: Salon, clientId: string | null, time = "10:00", serviceIds = [s.svc.cut]) {
  const r = await book(s, { serviceIds, staffId: s.staff[0], startsAt: at(TUESDAY, time, "-05:00"), clientId });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}

describe("ringing up a sale", () => {
  it("a cut in Ontario: HST on top, paid by card, the first invoice number, audited", async () => {
    const s = await ontario();
    const c = await client(s);
    const r = await sell(s, { clientId: c, items: [cut(s, { staffId: s.staff[0] })], payments: [{ method: "card", amount: "565" }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      invoiceNo: "INV-000001",
      status: "paid",
      client: { id: c, name: "Mira Shah" },
      subtotal: "500.00",
      discountTotal: "0.00",
      taxTotal: "65.00",
      tipTotal: "0.00",
      total: "565.00",
      paidTotal: "565.00",
      balance: "0.00",
      change: "0.00",
      taxes: [{ code: "HST", rate: "13", base: "500.00", amount: "65.00" }],
      placeOfSupply: null,
    });
    expect(r.body.items).toEqual([
      expect.objectContaining({ type: "service", refId: s.svc.cut, name: "Cut", qty: 1, unitPrice: "500.00", discount: "0.00", taxRate: "13", taxInclusive: false, tax: "65.00", taxes: { HST: "65.00" }, total: "565.00", staffId: s.staff[0] }),
    ]);
    expect(r.body.payments).toEqual([expect.objectContaining({ method: "card", amount: "565.00", reference: null })]);
    expect(r.body.closedAt).not.toBeNull();
    const audit = await q("SELECT action, user_id FROM audit_logs WHERE entity_id = $1", [r.body.id]);
    expect(audit.map((x) => x.action)).toEqual(["sale.create"]);
    // Read back the same.
    const g = await call(h, "GET", `/sales/${r.body.id}`, { token: s.token });
    expect(g.status).toBe(200);
    const { change: _c, ...view } = r.body;
    expect(g.body).toEqual(view);
  });

  it("cash over the total gives change; card over what's due is refused", async () => {
    const s = await ontario();
    const r = await sell(s, { items: [cut(s)], payments: [{ method: "card", amount: "65" }, { method: "cash", amount: "600" }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "paid", paidTotal: "565.00", change: "100.00" });
    // The drawer records what stayed in it, not what was handed over.
    expect(r.body.payments.map((p: { method: string; amount: string }) => [p.method, p.amount])).toEqual([
      ["card", "65.00"],
      ["cash", "500.00"],
    ]);
    const over = await sell(s, { items: [cut(s)], payments: [{ method: "card", amount: "566" }] });
    expect(over.status).toBe(400);
    expect(over.body.error.fields).toEqual({ payments: ["More than the 565.00 due: only cash can be more (it gives change)"] });
  });

  it("part paid stays open with no invoice number; more payments close it; a closed sale takes no more", async () => {
    const s = await ontario();
    const r = await sell(s, { items: [cut(s)], payments: [{ method: "upi", amount: "100", reference: "UTR 1" }] });
    expect(r.body).toMatchObject({ status: "partially_paid", invoiceNo: null, paidTotal: "100.00", balance: "465.00", closedAt: null });
    const open = await sell(s, { items: [cut(s)] });
    expect(open.body).toMatchObject({ status: "open", invoiceNo: null, paidTotal: "0.00" });
    const more = await pay(s, r.body.id, [{ method: "cash", amount: "500" }]);
    expect(more.status).toBe(200);
    expect(more.body).toMatchObject({ status: "paid", invoiceNo: "INV-000001", paidTotal: "565.00", balance: "0.00", change: "35.00" });
    // The open one is paid later: the next number, no gap from the unpaid sale.
    expect((await pay(s, open.body.id, [{ method: "card", amount: "565" }])).body.invoiceNo).toBe("INV-000002");
    const closed = await pay(s, r.body.id, [{ method: "cash", amount: "1" }]);
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe("SALE_CLOSED");
    const tooMuch = await pay(s, (await sell(s, { items: [cut(s)] })).body.id, [{ method: "card", amount: "566" }]);
    expect(tooMuch.status).toBe(400);
    const audit = await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [r.body.id]);
    expect(audit.map((x) => x.action)).toEqual(["sale.create", "sale.pay"]);
  });

  it("line and cart discounts come off before tax; the tip after; matches the shared totals", async () => {
    const s = await ontario();
    const shampoo = await product(s);
    const r = await sell(s, {
      items: [cut(s, { discount: { type: "percent", value: "10" } }), { type: "product", refId: shampoo, qty: 2, discount: { type: "fixed", amount: "4" } }],
      cartDiscount: { type: "fixed", amount: "20" },
      tip: "50",
      payments: [],
    });
    expect(r.status).toBe(201);
    const HST = [provinceOf("ON")!.federal];
    const want = saleTotals(
      [
        { key: "cut", unitPriceCents: 50_000, qty: 1, discount: { type: "percent", value: "10" }, components: HST, inclusive: false },
        { key: "shampoo", unitPriceCents: 2400, qty: 2, discount: { type: "fixed", cents: 400 }, components: HST, inclusive: false },
      ],
      { cartDiscount: { type: "fixed", cents: 2000 }, tipCents: 5000 },
    );
    expect(r.body).toMatchObject({
      subtotal: cents(want.subtotalCents),
      discountTotal: cents(want.discountCents),
      taxTotal: cents(want.taxCents),
      tipTotal: "50.00",
      total: cents(want.totalCents),
    });
    expect(r.body.items.map((i: { discount: string; tax: string; total: string }) => [i.discount, i.tax, i.total])).toEqual(
      want.lines.map((l) => [cents(l.lineDiscountCents + l.cartDiscountCents), cents(l.taxCents), cents(l.totalCents)]),
    );
    expect(r.body.items[1]).toMatchObject({ type: "product", name: "Shampoo", qty: 2, unitPrice: "24.00", sacOrHsn: "3305" });
    // Never below zero.
    const free = await sell(s, { items: [cut(s)], cartDiscount: { type: "percent", value: "100" }, payments: [] });
    expect(free.body).toMatchObject({ total: "0.00", taxTotal: "0.00", status: "paid", invoiceNo: expect.stringMatching(/^INV-/) });
  });

  it("a price other than the menu's is kept and audited; a stylist's own price is used", async () => {
    const s = await ontario();
    const r = await sell(s, { items: [cut(s, { unitPrice: "450" }), { type: "service", refId: s.svc.colour, staffId: s.staff[1] }] });
    expect(r.body.items.map((i: { unitPrice: string }) => i.unitPrice)).toEqual(["450.00", "2500.00"]);
    const [audit] = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'sale.create'", [r.body.id]);
    expect(JSON.stringify(audit.diff)).toContain("priceChanges");
    expect(JSON.stringify(audit.diff)).toContain("450");
  });

  it("British Columbia: GST on the service, GST + PST on the product (its own default)", async () => {
    const s = await ontario("BC");
    const shampoo = await product(s);
    const r = await sell(s, { items: [cut(s), { type: "product", refId: shampoo }] });
    expect(r.status).toBe(201);
    expect(r.body.taxes.map((t: { code: string; base: string; amount: string }) => [t.code, t.base, t.amount])).toEqual([
      ["GST", "524.00", "26.20"],
      ["PST", "24.00", "1.68"],
    ]);
    expect(r.body.items.map((i: { taxes: unknown }) => i.taxes)).toEqual([{ GST: "25.00" }, { GST: "1.20", PST: "1.68" }]);
  });

  it("an inactive product, a removed service, another salon's staff: field errors", async () => {
    const s = await ontario();
    const other = await salonIn(h);
    const gone = await product(s, "Old");
    await q("UPDATE products SET is_active = false WHERE id = $1", [gone]);
    const r1 = await sell(s, { items: [cut(s), { type: "product", refId: gone }] });
    expect([r1.status, r1.body.error.fields]).toEqual([404, { "items.1.refId": ["Product not found"] }]);
    const r2 = await sell(s, { items: [{ type: "service", refId: other.svc.cut }] });
    expect([r2.status, r2.body.error.fields]).toEqual([404, { "items.0.refId": ["Service not found"] }]);
    const r3 = await sell(s, { items: [cut(s, { staffId: other.staff[0] })] });
    expect([r3.status, r3.body.error.fields]).toEqual([404, { "items.0.staffId": ["Staff member not found"] }]);
    const r4 = await sell(s, { clientId: await client(other as Salon), items: [cut(s)] });
    expect([r4.status, r4.body.error.fields]).toEqual([404, { clientId: ["Client not found"] }]);
  });

  it("bad input is a 400 with fields", async () => {
    const s = await ontario();
    const bad = async (body: Record<string, unknown>) => {
      const r = await sell(s, body);
      expect(r.status).toBe(400);
      return r.body.error.fields as Record<string, string[]>;
    };
    expect(await bad({ items: [] })).toEqual({ items: ["Add something to sell"] });
    expect(Object.keys(await bad({ items: [cut(s, { qty: 0 })] }))).toEqual(["items.0.qty"]);
    expect(Object.keys(await bad({ items: [cut(s, { qty: 1.5 })] }))).toEqual(["items.0.qty"]);
    expect(Object.keys(await bad({ items: [cut(s, { discount: { type: "percent", value: "101" } })] }))).toEqual(["items.0.discount.value"]);
    expect(Object.keys(await bad({ items: [cut(s)], payments: [{ method: "cash", amount: "0" }] }))).toEqual(["payments.0.amount"]);
    expect(Object.keys(await bad({ items: [cut(s)], payments: [{ method: "cheque", amount: "1" }] }))).toEqual(["payments.0.method"]);
    expect(Object.keys(await bad({ items: [cut(s, { refId: "nope" })] }))).toEqual(["items.0.refId"]);
    expect(Object.keys(await bad({ items: [cut(s)], tip: "-1" }))).toEqual(["tip"]);
    expect(Object.keys(await bad({ items: Array.from({ length: 101 }, () => cut(s)) }))).toEqual(["items"]);
    // India-only fields in Canada.
    expect(await bad({ items: [cut(s)], placeOfSupply: "KA" })).toEqual({ placeOfSupply: ["Only for salons in India"] });
  });
});

describe("India: GST inside the price", () => {
  it("CGST + SGST within the state, IGST for a client from another state", async () => {
    const s = await salonIn(h);
    const want = saleTotals([{ key: "cut", unitPriceCents: 50_000, qty: 1, components: indiaGst(18, false), inclusive: true }]);
    const local = await sell(s, { items: [cut(s)] });
    expect(local.status).toBe(201);
    expect(local.body).toMatchObject({ total: "500.00", taxTotal: cents(want.taxCents) });
    expect(local.body.taxes.map((t: { code: string; rate: string }) => [t.code, t.rate])).toEqual([
      ["CGST", "9"],
      ["SGST", "9"],
    ]);
    expect(local.body.items[0]).toMatchObject({ taxInclusive: true, total: "500.00" });
    // Another state needs the branch's own state first.
    const noState = await sell(s, { items: [cut(s)], placeOfSupply: "KA" });
    expect([noState.status, noState.body.error.fields]).toEqual([400, { placeOfSupply: ["Set this branch's state first (Settings → Branches)"] }]);
    await q("UPDATE branches SET region = 'MH' WHERE tenant_id = $1", [s.tenantId]);
    const inter = await sell(s, { items: [cut(s)], placeOfSupply: "ka", clientGstin: "29abcde1234f1z5" });
    expect(inter.status).toBe(201);
    expect(inter.body).toMatchObject({ placeOfSupply: "KA", clientGstin: "29ABCDE1234F1Z5", total: "500.00" });
    expect(inter.body.taxes.map((t: { code: string; rate: string }) => [t.code, t.rate])).toEqual([["IGST", "18"]]);
    const [row] = await q("SELECT igst::text, cgst::text FROM sale_items WHERE sale_id = $1", [inter.body.id]);
    expect(row).toEqual({ igst: inter.body.taxTotal, cgst: "0.00" });
    // Same state as the branch: CGST + SGST.
    const same = await sell(s, { items: [cut(s)], placeOfSupply: "MH" });
    expect(same.body.taxes.map((t: { code: string }) => t.code)).toEqual(["CGST", "SGST"]);
    const bad = await sell(s, { items: [cut(s)], clientGstin: "123" });
    expect([bad.status, bad.body.error.fields]).toEqual([400, { clientGstin: ["Not a valid GSTIN"] }]);
  });
});

describe("checking out a booking", () => {
  it("takes the booking's client, counts its paid deposit, and completes the visit", async () => {
    const s = await ontario();
    const c = await client(s);
    const appt = await booked(s, c);
    await q("UPDATE appointments SET deposit_amount = 100, deposit_status = 'paid', deposit_provider = 'stripe', deposit_payment_id = 'pi_fake_1' WHERE id = $1", [appt]);
    const r = await sell(s, { appointmentId: appt, items: [cut(s, { staffId: s.staff[0] })], payments: [{ method: "card", amount: "465" }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ client: { id: c }, appointmentId: appt, status: "paid", paidTotal: "565.00", appointmentStatus: "completed" });
    expect(r.body.payments.map((p: { method: string; amount: string; reference: string | null; provider: string | null }) => [p.method, p.amount, p.reference, p.provider])).toEqual([
      ["online", "100.00", "Booking deposit", "stripe"],
      ["card", "465.00", null, null],
    ]);
    expect((await q("SELECT status FROM appointments WHERE id = $1", [appt]))[0].status).toBe("completed");
    // Once only.
    const again = await sell(s, { appointmentId: appt, items: [cut(s)] });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "ALREADY_CHECKED_OUT", details: { saleId: r.body.id } });
  });

  it("an unpaid checkout leaves the visit as it is; a deposit bigger than the sale is a 409", async () => {
    const s = await ontario();
    const appt = await booked(s, null);
    const r = await sell(s, { appointmentId: appt, items: [cut(s)] });
    expect(r.body.status).toBe("open");
    expect(r.body.appointmentStatus).toBeUndefined();
    expect((await q("SELECT status FROM appointments WHERE id = $1", [appt]))[0].status).toBe("confirmed");
    // Paying it off completes the visit.
    expect((await pay(s, r.body.id, [{ method: "card", amount: "565" }])).body.appointmentStatus).toBe("completed");
    const big = await booked(s, null, "12:00");
    await q("UPDATE appointments SET deposit_amount = 1000, deposit_status = 'paid', deposit_provider = 'stripe' WHERE id = $1", [big]);
    const over = await sell(s, { appointmentId: big, items: [cut(s)] });
    expect([over.status, over.body.error.code]).toEqual([409, "DEPOSIT_EXCEEDS_TOTAL"]);
  });

  it("two tills checking out the same booking at once: one sale", async () => {
    const s = await ontario();
    const appt = await booked(s, null);
    const rs = await Promise.all(Array.from({ length: 4 }, () => sell(s, { appointmentId: appt, items: [cut(s)], payments: [{ method: "card", amount: "565" }] })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(rs.filter((r) => r.status === 409).every((r) => r.body.error.code === "ALREADY_CHECKED_OUT")).toBe(true);
    expect((await q("SELECT count(*)::int AS n FROM sales WHERE appointment_id = $1", [appt]))[0].n).toBe(1);
  });

  it("a cancelled booking, another client, another salon's booking are refused", async () => {
    const s = await ontario();
    const c = await client(s);
    const appt = await booked(s, c);
    const other = await client(s, "Noor");
    const wrong = await sell(s, { appointmentId: appt, clientId: other, items: [cut(s)] });
    expect([wrong.status, wrong.body.error.fields]).toEqual([400, { clientId: ["This isn't the client of the appointment"] }]);
    await call(h, "POST", `/appointments/${appt}/cancel`, { token: s.token, body: {} });
    const r = await sell(s, { appointmentId: appt, items: [cut(s)] });
    expect([r.status, r.body.error.code]).toEqual([409, "INVALID_STATUS"]);
    const outsider = await ontario();
    const x = await sell(outsider, { appointmentId: await booked(s, null, "14:00"), items: [cut(outsider)] });
    expect([x.status, x.body.error.fields]).toEqual([404, { appointmentId: ["Appointment not found"] }]);
  });
});

describe("safe to retry, safe under load", () => {
  it("the same Idempotency-Key gives the same sale", async () => {
    const s = await ontario();
    const body = { items: [cut(s)], payments: [{ method: "cash", amount: "600" }] };
    const a = await sell(s, body, { key: "till-1-sale-1" });
    const b = await sell(s, body, { key: "till-1-sale-1" });
    expect(a.status).toBe(201);
    expect(b.body.id).toBe(a.body.id);
    expect((await q("SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(1);
  });

  it("ten paid sales at once get ten numbers with no gaps", async () => {
    const s = await ontario();
    const rs = await Promise.all(Array.from({ length: 10 }, () => sell(s, { items: [cut(s)], payments: [{ method: "card", amount: "565" }] })));
    expect(rs.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(rs.map((r) => r.body.invoiceNo).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `INV-${String(i + 1).padStart(6, "0")}`));
  });

  it("the salon's own invoice prefix", async () => {
    const s = await ontario();
    await q("UPDATE tenant_settings SET invoice_prefix = 'TOR-' WHERE tenant_id = $1", [s.tenantId]);
    expect((await sell(s, { items: [cut(s)], payments: [{ method: "card", amount: "565" }] })).body.invoiceNo).toBe("TOR-000001");
  });
});

describe("who can sell", () => {
  it("reception sells; a stylist can't; no token is 401; POS switched off is 403", async () => {
    const s = await ontario();
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await sell(s, { items: [cut(s)] }, { token: desk.token })).status).toBe(201);
    const stylist = await joinAs(h, s.token, "staff");
    const no = await sell(s, { items: [cut(s)] }, { token: stylist.token });
    expect(no.status).toBe(403);
    expect((await call(h, "GET", "/sales", { token: stylist.token })).status).toBe(403);
    expect((await call(h, "POST", "/sales", { body: { items: [cut(s)] } })).status).toBe(401);
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'pos') WHERE id = $1", [s.tenantId]);
    // Memberships (with the salon's modules) are cached for a minute: drop the cache so the change shows at once.
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const off = await sell(s, { items: [cut(s)] });
    expect([off.status, off.body.error.code]).toEqual([403, "MODULE_DISABLED"]);
  });

  it("another salon sees none of it", async () => {
    const s = await ontario();
    const sale = (await sell(s, { items: [cut(s)] })).body;
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/sales/${sale.id}` },
      { method: "POST", url: `/sales/${sale.id}/payments`, body: { payments: [{ method: "cash", amount: "1" }] } },
    ]);
    expect((await call(h, "GET", "/sales", { token: outsider.token })).body.data).toEqual([]);
  });
});

describe("the sales list", () => {
  it("newest first, by status, client, words and day; in pages", async () => {
    const s = await ontario();
    const mira = await client(s);
    const shampoo = await product(s, "Argan shampoo");
    const a = (await sell(s, { clientId: mira, items: [cut(s)], payments: [{ method: "card", amount: "565" }] })).body;
    const b = (await sell(s, { items: [{ type: "product", refId: shampoo }] })).body;
    const c = (await sell(s, { items: [cut(s)] })).body;
    const list = async (query: string) => (await call(h, "GET", `/sales?${query}`, { token: s.token })).body;
    expect((await list("")).data.map((x: { id: string }) => x.id)).toEqual([c.id, b.id, a.id]);
    expect((await list("status=paid")).data.map((x: { id: string }) => x.id)).toEqual([a.id]);
    expect((await list(`clientId=${mira}`)).data.map((x: { id: string }) => x.id)).toEqual([a.id]);
    expect((await list("q=mira")).data.map((x: { id: string }) => x.id)).toEqual([a.id]);
    expect((await list("q=argan")).data.map((x: { id: string }) => x.id)).toEqual([b.id]);
    expect((await list("q=INV-000001")).data.map((x: { id: string }) => x.id)).toEqual([a.id]);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
    expect((await list(`from=${today}&to=${today}`)).data).toHaveLength(3);
    expect((await list("from=2020-01-01&to=2020-01-31")).data).toEqual([]);
    const p1 = await list("limit=2");
    expect([p1.data.length, p1.next]).toEqual([2, b.id]);
    const p2 = await list(`limit=2&before=${p1.next}`);
    expect([p2.data.map((x: { id: string }) => x.id), p2.next]).toEqual([[a.id], null]);
    const bad = await call(h, "GET", "/sales?before=nope&from=7-1-2026", { token: s.token });
    expect([bad.status, Object.keys(bad.body.error.fields).sort()]).toEqual([400, ["before", "from"]]);
  });
});

describe("quoting a cart (the POS screen's totals)", () => {
  it("is exactly what the sale then charges, a stylist's own price and a booking deposit included; nothing is saved", async () => {
    const s = await ontario();
    const shampoo = await product(s);
    const c = await client(s);
    const appt = await booked(s, c);
    await q("UPDATE appointments SET deposit_amount = 100, deposit_status = 'paid', deposit_provider = 'stripe' WHERE id = $1", [appt]);
    const body = {
      appointmentId: appt,
      items: [{ type: "service", refId: s.svc.colour, staffId: s.staff[1], discount: { type: "percent", value: "10" } }, { type: "product", refId: shampoo, qty: 2 }],
      cartDiscount: { type: "fixed", amount: "5" },
      tip: "12.50",
    };
    const quote = await call(h, "POST", "/sales/quote", { token: s.token, body });
    expect(quote.status).toBe(200);
    expect(quote.body.items.map((i: { name: string; unitPrice: string; listPrice: string }) => [i.name, i.unitPrice, i.listPrice])).toEqual([
      ["Colour", "2500.00", "2500.00"],
      ["Shampoo", "24.00", "24.00"],
    ]);
    expect(quote.body.deposit).toBe("100.00");
    expect((await q("SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(0);
    const sale = await sell(s, { ...body, payments: [{ method: "card", amount: quote.body.due }] });
    expect(sale.status).toBe(201);
    expect(sale.body).toMatchObject({ status: "paid", subtotal: quote.body.subtotal, discountTotal: quote.body.discountTotal, taxTotal: quote.body.taxTotal, tipTotal: "12.50", total: quote.body.total, taxes: quote.body.taxes });
    expect(sale.body.items.map((i: { total: string }) => i.total)).toEqual(quote.body.items.map((i: { total: string }) => i.total));
    expect(Number(quote.body.due)).toBeCloseTo(Number(quote.body.total) - 100, 2);
  });

  it("India: CGST + SGST inside the price; checks the same as a sale; needs pos.sell", async () => {
    const s = await salonIn(h);
    const r = await call(h, "POST", "/sales/quote", { token: s.token, body: { items: [cut(s)] } });
    expect(r.body).toMatchObject({ total: "500.00", due: "500.00", deposit: "0.00" });
    expect(r.body.taxes.map((t: { code: string }) => t.code)).toEqual(["CGST", "SGST"]);
    const other = await salonIn(h);
    const bad = await call(h, "POST", "/sales/quote", { token: s.token, body: { items: [{ type: "service", refId: other.svc.cut }] } });
    expect([bad.status, bad.body.error.fields]).toEqual([404, { "items.0.refId": ["Service not found"] }]);
    const empty = await call(h, "POST", "/sales/quote", { token: s.token, body: { items: [] } });
    expect([empty.status, empty.body.error.fields]).toEqual([400, { items: ["Add something to sell"] }]);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "POST", "/sales/quote", { token: stylist.token, body: { items: [cut(s)] } })).status).toBe(403);
  });
});

describe("product lookup at the till", () => {
  it("by words or an exact barcode; only active retail products of this salon", async () => {
    const s = await ontario();
    const other = await salonIn(h);
    const [argan] = (await q("INSERT INTO products (tenant_id, name, brand, sku, barcode, sell_price) VALUES ($1, 'Argan oil', 'Moroccan Co', 'AO-100', '0123456789012', 35) RETURNING id", [s.tenantId]));
    await q("INSERT INTO products (tenant_id, name, sell_price, is_active) VALUES ($1, 'Old wax', 9, false)", [s.tenantId]);
    await q("INSERT INTO products (tenant_id, name, sell_price, is_retail) VALUES ($1, 'Backbar developer', 9, false)", [s.tenantId]);
    await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, 'Argan elsewhere', 9)", [other.tenantId]);
    const find = async (query: string) => (await call(h, "GET", `/products?${query}`, { token: s.token })).body.data.map((p: { name: string }) => p.name);
    expect(await find("")).toEqual(["Argan oil"]);
    expect(await find("q=moroccan")).toEqual(["Argan oil"]);
    expect(await find("q=ao-1")).toEqual(["Argan oil"]);
    expect(await find("barcode=0123456789012")).toEqual(["Argan oil"]);
    expect(await find("barcode=0123456789")).toEqual([]);
    expect(await find("q=wax")).toEqual([]);
    const one = (await call(h, "GET", "/products?barcode=0123456789012", { token: s.token })).body.data[0];
    expect(one).toEqual({ id: argan.id, name: "Argan oil", brand: "Moroccan Co", sku: "AO-100", barcode: "0123456789012", sellPrice: "35.00", taxRateId: null });
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/products", { token: stylist.token })).status).toBe(403);
    expect((await call(h, "GET", "/products?limit=0", { token: s.token })).status).toBe(400);
  });
});
