// Phase 8 gift cards (PLAN.md §2G "gift cards", §5.7 gift_cards): sold at the till for their face value (no tax, no
// discount; with or without a client); once paid the card has its own code, shown in the line's name. It pays like any
// other way of paying, by its code (typed any way), never more than it holds, and never for another gift card. A refund
// or void of what it paid puts the money back on it; the card itself is given back only while unused. The front desk
// finds cards by code or buyer; a stylist can't; another salon sees none and can't spend them.
import { normalizeGiftCode } from "@salon/shared";
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

/** An Ontario salon (13 % HST; a cut is 500) and a client Isha. */
async function salon() {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha", lastName: "Rao" } });
  return { ...s, client: c.body.id as string };
}
type S = Salon & { client: string };
const sell = (s: S, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body });
const card = (amount: string) => ({ type: "gift_card", amount });
const cut = (s: S) => ({ type: "service", refId: s.svc.cut });
const look = (s: S, code: string) => call(h, "GET", `/gift-cards/${encodeURIComponent(code)}`, { token: s.token });
const refusal = (r: { status: number; body: { error: { message: string; fields?: Record<string, string[]> } } }, field: string) => [r.status, r.body.error.fields?.[field]?.[0] ?? r.body.error.message];
/** Sell a card of `amount` (paid by card) and return its code. */
async function buy(s: S, amount = "100", clientId: string | null = null) {
  const r = await sell(s, { clientId, items: [card(amount)], payments: [{ method: "card", amount }] });
  if (r.status !== 201) throw new Error(`gift card: ${r.status} ${JSON.stringify(r.body)}`);
  return { sale: r.body, code: (r.body.items[0].name as string).replace("Gift card ", "") };
}

describe("gift cards", () => {
  it("sold for its face value with no tax or discount, to anyone; once paid it has a code, on the line and the receipt", async () => {
    const s = await salon();
    // An open sale for a card: no card until it's paid.
    const open = await sell(s, { items: [card("80")] });
    expect([open.status, open.body.status, open.body.taxTotal, open.body.items[0].name]).toEqual([201, "open", "0.00", "Gift card"]);
    expect((await call(h, "GET", "/gift-cards", { token: s.token })).body.data).toEqual([]);
    const paid = await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "cash", amount: "80" }] } });
    expect(paid.body.status).toBe("paid");
    const code = (paid.body.items[0].name as string).replace("Gift card ", "");
    expect(normalizeGiftCode(code)).toBe(code);

    // No discount or coupon on a card; a cut beside it takes the cart discount alone.
    expect(refusal(await sell(s, { items: [card("50")], cartDiscount: { type: "percent", value: "10" } }), "cartDiscount")).toEqual([400, "A discount can't go on a gift card"]);
    const mixed = await call(h, "POST", "/sales/quote", { token: s.token, body: { items: [card("50"), cut(s)], cartDiscount: { type: "fixed", amount: "100" } } });
    expect(mixed.body.items.map((i: { discount: string; tax: string }) => [i.discount, i.tax])).toEqual([
      ["0.00", "0.00"],
      ["100.00", "52.00"],
    ]);

    const withClient = await buy(s, "150", s.client);
    const list = (await call(h, "GET", "/gift-cards", { token: s.token })).body.data;
    expect(list.map((c: { code: string; initialAmount: string; balance: string; status: string; client: { name: string } | null }) => [c.code, c.initialAmount, c.balance, c.status, c.client?.name ?? null])).toEqual([
      [withClient.code, "150.00", "150.00", "active", "Isha Rao"],
      [code, "80.00", "80.00", "active", null],
    ]);
    // Found by its code typed any way, or by the buyer.
    expect((await look(s, code.toLowerCase().replaceAll("-", " "))).body).toMatchObject({ code, balance: "80.00", invoiceNo: paid.body.invoiceNo, uses: [] });
    expect((await call(h, "GET", `/gift-cards?q=${code.slice(0, 7).replace("-", "")}`, { token: s.token })).body.data.map((c: { code: string }) => c.code)).toEqual([code]);
    expect((await call(h, "GET", "/gift-cards?q=isha", { token: s.token })).body.data.map((c: { code: string }) => c.code)).toEqual([withClient.code]);
    expect((await look(s, "ABCD-EFGH-JKMN")).status).toBe(404);
    expect((await look(s, "not-a-code")).status).toBe(404);
    // Bought cards are money kept for later, not a visit or spend for the buyer.
    const stats = await call(h, "GET", `/clients/${s.client}`, { token: s.token });
    expect([stats.body.visitsCount, stats.body.totalSpent]).toEqual([0, "0.00"]);
  });

  it("pays by its code, never more than it holds, never for a gift card; a refund or void puts it back", async () => {
    const s = await salon();
    const { code } = await buy(s, "300");
    const pay = (amount: string, reference: string | null = code) => ({ method: "gift_card", amount, reference });

    expect(refusal(await sell(s, { items: [cut(s)], payments: [pay("100", null)] }), "payments")).toEqual([400, "Enter the gift card's code (12 letters and digits)"]);
    expect(refusal(await sell(s, { items: [cut(s)], payments: [pay("100", "ABCD-EFGH-JKMN")] }), "payments")).toEqual([404, "No gift card with this code"]);
    expect(refusal(await sell(s, { items: [card("20")], payments: [pay("20")] }), "payments")).toEqual([400, "A gift card can't pay for a gift card"]);
    // A cut is 565.00 with HST: 300 from the card is all it holds; two payments on the card add up.
    expect(refusal(await sell(s, { items: [cut(s)], payments: [pay("200"), pay("101", code.toLowerCase())] }), "payments")).toEqual([400, `Gift card ${code} holds 300.00`]);
    const used = await sell(s, { clientId: s.client, items: [cut(s)], payments: [pay("300", code.replaceAll("-", "")), { method: "cash", amount: "265" }] });
    expect([used.status, used.body.status]).toEqual([201, "paid"]);
    expect(used.body.payments.map((p: { method: string; reference: string | null }) => [p.method, p.reference])).toEqual([
      ["gift_card", code],
      ["cash", null],
    ]);
    let c = (await look(s, code)).body;
    expect([c.balance, c.status, c.uses.map((u: { amount: string; invoiceNo: string }) => [u.amount, u.invoiceNo])]).toEqual(["0.00", "used_up", [["300.00", used.body.invoiceNo]]]);
    expect(refusal(await sell(s, { items: [cut(s)], payments: [pay("1")] }), "payments")).toEqual([400, `Gift card ${code} is used up`]);
    // The cut spent with the card counts as the client's spend (a gift card pays like money).
    expect((await call(h, "GET", `/clients/${s.client}`, { token: s.token })).body.totalSpent).toBe("565.00");

    // Refunding the cut gives the card's share back to the card.
    const refund = await call(h, "POST", `/sales/${used.body.id}/refund`, { token: s.token, body: { reason: "Unhappy" } });
    expect(refund.status).toBe(200);
    c = (await look(s, code)).body;
    expect([c.balance, c.status, c.uses[0].givenBack]).toEqual(["300.00", "active", "300.00"]);

    // A void does the same.
    const again = await sell(s, { items: [cut(s)], payments: [pay("120"), { method: "cash", amount: "445" }] });
    expect((await look(s, code)).body.balance).toBe("180.00");
    expect((await call(h, "POST", `/sales/${again.body.id}/void`, { token: s.token, body: { reason: "Wrong client" } })).status).toBe(200);
    expect((await look(s, code)).body.balance).toBe("300.00");
  });

  it("a card is given back (refund or void) only while unused, and then can't pay", async () => {
    const s = await salon();
    const unused = await buy(s, "60");
    const r = await call(h, "POST", `/sales/${unused.sale.id}/refund`, { token: s.token, body: { reason: "Changed their mind" } });
    expect(r.status).toBe(200);
    expect((await look(s, unused.code)).body).toMatchObject({ status: "refunded", balance: "0.00" });
    expect(refusal(await sell(s, { items: [cut(s)], payments: [{ method: "gift_card", amount: "10", reference: unused.code }] }), "payments")).toEqual([400, `Gift card ${unused.code} was refunded`]);
    expect((await call(h, "GET", "/gift-cards?status=refunded", { token: s.token })).body.data.map((c: { code: string }) => c.code)).toEqual([unused.code]);

    const spent = await buy(s, "60");
    await sell(s, { items: [cut(s)], payments: [{ method: "gift_card", amount: "10", reference: spent.code }, { method: "cash", amount: "555" }] });
    const v = await call(h, "POST", `/sales/${spent.sale.id}/void`, { token: s.token, body: { reason: "Oops" } });
    expect([v.status, v.body.error.code]).toEqual([409, "GIFT_CARD_USED"]);
    expect((await call(h, "POST", `/sales/${spent.sale.id}/refund`, { token: s.token, body: { reason: "Oops" } })).status).toBe(409);
    expect((await look(s, spent.code)).body).toMatchObject({ status: "active", balance: "50.00" });
  });

  it("a stylist can't see gift cards; another salon sees none and can't spend them", async () => {
    const s = await salon();
    const { code } = await buy(s, "40");
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/gift-cards", { token: stylist.token })).status).toBe(403);
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", `/gift-cards/${code}`, { token: desk.token })).body.balance).toBe("40.00");
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [{ method: "GET", url: `/gift-cards/${code}` }]);
    expect((await call(h, "GET", "/gift-cards", { token: outsider.token })).body.data).toEqual([]);
    const other = await salonIn(h);
    const r = await call(h, "POST", "/sales", { token: other.token, body: { items: [{ type: "service", refId: other.svc.cut }], payments: [{ method: "gift_card", amount: "10", reference: code }] } });
    expect(refusal(r, "payments")).toEqual([404, "No gift card with this code"]);
    expect((await look(s, code)).body.balance).toBe("40.00");
  });
});
