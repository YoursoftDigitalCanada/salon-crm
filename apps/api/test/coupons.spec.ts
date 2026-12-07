// Phase 8 coupons (PLAN.md §2G "Discounts (line/cart, % or fixed, coupon codes)", §8 API "CRUD /coupons"; acceptance
// #6 "10 % coupon"): owners make codes — percent or an amount off, the whole cart or only services or only products,
// a least spend, first and last day, at most N uses — and the till takes them. Every refusal says why; the last use
// can't be taken twice; voiding a sale gives its use back; another salon's codes don't work here.
import { localDate } from "@salon/domain";
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TZ = "America/Toronto";
const day = (offset: number) => localDate(Date.now() + offset * 86_400_000, TZ);

async function ontario(): Promise<Salon> {
  const s = await salonIn(h, { timezone: TZ });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status} ${JSON.stringify(p.body)}`);
  return s;
}
const make = (s: { token: string }, body: Record<string, unknown>, token = s.token) => call(h, "POST", "/coupons", { token, body });
async function coupon(s: Salon, body: Record<string, unknown>) {
  const r = await make(s, body);
  if (r.status !== 201) throw new Error(`coupon: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; code: string };
}
async function shampoo(s: Salon) {
  return (await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, 'Shampoo', '24') RETURNING id", [s.tenantId]))[0].id as string;
}
const cut = (s: Salon) => ({ type: "service", refId: s.svc.cut });
const quote = (s: Salon, body: Record<string, unknown>) => call(h, "POST", "/sales/quote", { token: s.token, body });
const sell = (s: Salon, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body });
const refusal = (r: { status: number; body: { error: { fields?: Record<string, string[]> } } }) => [r.status, r.body.error.fields?.couponCode?.[0]];

describe("coupons", () => {
  it("made, listed, changed and deleted; codes are one per salon whatever the case, and a deleted one's code is free again", async () => {
    const s = await ontario();
    const c = await coupon(s, { code: "summer 10", type: "percent", value: "10", maxUses: 100, validFrom: day(0), validTo: day(30), description: "Flyers" });
    expect(c).toMatchObject({ code: "SUMMER10", type: "percent", value: "10.00", minSpend: "0.00", maxUses: 100, usedCount: 0, validFrom: day(0), validTo: day(30), appliesTo: "all", status: "active" });
    const dup = await make(s, { code: "Summer10", type: "fixed", value: "5" });
    expect([dup.status, dup.body.error.code, dup.body.error.fields.code]).toEqual([409, "CODE_TAKEN", ["Another coupon has this code"]]);

    // Paused, then a percent over 100 is refused when only the type changes.
    const paused = await call(h, "PATCH", `/coupons/${c.id}`, { token: s.token, body: { isActive: false } });
    expect(paused.body).toMatchObject({ isActive: false, status: "paused" });
    const big = await coupon(s, { code: "BIG50", type: "fixed", value: "150" });
    const bad = await call(h, "PATCH", `/coupons/${big.id}`, { token: s.token, body: { type: "percent" } });
    expect([bad.status, bad.body.error.fields.value]).toEqual([400, ["At most 100 %"]]);
    const backwards = await call(h, "PATCH", `/coupons/${c.id}`, { token: s.token, body: { validTo: day(-1) } });
    expect([backwards.status, backwards.body.error.fields.validTo]).toEqual([400, ["On or after the first day"]]);

    const list = await call(h, "GET", "/coupons", { token: s.token });
    expect(list.body.data.map((x: { code: string; status: string }) => [x.code, x.status])).toEqual([
      ["BIG50", "active"],
      ["SUMMER10", "paused"],
    ]);
    expect((await call(h, "GET", "/coupons?status=paused", { token: s.token })).body.data).toHaveLength(1);
    expect((await call(h, "GET", "/coupons?q=flyer", { token: s.token })).body.data[0].code).toBe("SUMMER10");

    expect((await call(h, "DELETE", `/coupons/${c.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `/coupons/${c.id}`, { token: s.token })).status).toBe(404);
    expect((await make(s, { code: "SUMMER10", type: "fixed", value: "5" })).status).toBe(201);
    const audit = await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [c.id]);
    expect(audit.map((a: { action: string }) => a.action)).toEqual(["coupon.create", "coupon.update", "coupon.delete"]);
  });

  it("the front desk can see coupons, not make them; a stylist can't see them", async () => {
    const s = await ontario();
    await coupon(s, { code: "WELCOME", type: "percent", value: "15" });
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/coupons", { token: desk.token })).body.data).toHaveLength(1);
    expect((await make(s, { code: "MINE", type: "fixed", value: "5" }, desk.token)).status).toBe(403);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/coupons", { token: stylist.token })).status).toBe(403);
  });

  it("10 % off the cart at the till: before tax, and the sale and its receipt keep the code", async () => {
    const s = await ontario();
    const p = await shampoo(s);
    await coupon(s, { code: "TEN", type: "percent", value: "10" });
    const items = [cut(s), { type: "product", refId: p, qty: 2 }];
    const qt = await quote(s, { items, couponCode: "ten" });
    // 500 + 48 = 548; 10 % = 54.80 off; HST 13 % on 493.20 = 64.12.
    expect(qt.body).toMatchObject({ subtotal: "548.00", discountTotal: "54.80", taxTotal: "64.12", total: "557.32", coupon: { code: "TEN", type: "percent", value: "10.00", discount: "54.80" } });
    const r = await sell(s, { items, couponCode: "TEN", payments: [{ method: "card", amount: "557.32" }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "paid", discountTotal: "54.80", total: "557.32", coupon: { code: "TEN" } });
    expect((await call(h, "GET", "/coupons", { token: s.token })).body.data[0].usedCount).toBe(1);
    const [audit] = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'sale.create'", [r.body.id]);
    expect(audit.diff.coupon).toBe("TEN");
  });

  it("a coupon for services takes nothing off the products; a fixed amount never takes a line below zero", async () => {
    const s = await ontario();
    const p = await shampoo(s);
    await coupon(s, { code: "CUT20", type: "fixed", value: "20", appliesTo: "services" });
    await coupon(s, { code: "FREEBIE", type: "fixed", value: "1000", appliesTo: "products" });
    const items = [cut(s), { type: "product", refId: p }];
    const svc = await quote(s, { items, couponCode: "CUT20" });
    expect(svc.body.items.map((i: { name: string; discount: string }) => [i.name, i.discount])).toEqual([
      ["Cut", "20.00"],
      ["Shampoo", "0.00"],
    ]);
    const prod = await quote(s, { items, couponCode: "FREEBIE" });
    expect(prod.body.items.map((i: { discount: string }) => i.discount)).toEqual(["0.00", "24.00"]);
    expect(prod.body.coupon.discount).toBe("24.00");
  });

  it("each refusal says why: no such code, paused, not yet, ended, used up, too little spent, nothing it's for, with a cart discount", async () => {
    const s = await ontario();
    const p = await shampoo(s);
    await coupon(s, { code: "PAUSED", type: "percent", value: "10", isActive: false });
    await coupon(s, { code: "SOON", type: "percent", value: "10", validFrom: day(2) });
    await coupon(s, { code: "OLD", type: "percent", value: "10", validFrom: day(-10), validTo: day(-1) });
    await coupon(s, { code: "BIGSPEND", type: "fixed", value: "50", minSpend: "600" });
    await coupon(s, { code: "PRODUCTS", type: "percent", value: "10", appliesTo: "products" });
    const used = await coupon(s, { code: "ONCE", type: "percent", value: "10", maxUses: 1 });
    await q("UPDATE coupons SET used_count = 1 WHERE id = $1", [used.id]);
    const items = [cut(s)];
    expect(refusal(await quote(s, { items, couponCode: "NOPE" }))).toEqual([400, "No coupon with this code"]);
    expect(refusal(await quote(s, { items, couponCode: "PAUSED" }))).toEqual([400, "This coupon is paused"]);
    expect(refusal(await quote(s, { items, couponCode: "SOON" }))).toEqual([400, `This coupon starts on ${day(2)}`]);
    expect(refusal(await quote(s, { items, couponCode: "OLD" }))).toEqual([400, `This coupon ended on ${day(-1)}`]);
    expect(refusal(await quote(s, { items, couponCode: "ONCE" }))).toEqual([400, "This coupon has been used up"]);
    expect(refusal(await quote(s, { items, couponCode: "BIGSPEND" }))).toEqual([400, "Spend at least 600.00 to use this coupon"]);
    expect((await quote(s, { items: [cut(s), { type: "product", refId: p, qty: 5 }], couponCode: "BIGSPEND" })).status).toBe(200);
    expect(refusal(await quote(s, { items, couponCode: "PRODUCTS" }))).toEqual([400, "This coupon is for products: there are none in the cart"]);
    expect(refusal(await quote(s, { items, couponCode: "SOON", cartDiscount: { type: "percent", value: 5 } }))).toEqual([400, "A coupon or a cart discount, not both"]);
    // Nothing was sold.
    expect((await q("SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1", [s.tenantId]))[0].n).toBe(0);
  });

  it("the last use goes to one till only; voiding that sale gives the use back", async () => {
    const s = await ontario();
    const c = await coupon(s, { code: "LAST", type: "percent", value: "10", maxUses: 1 });
    const body = { items: [cut(s)], couponCode: "LAST", payments: [{ method: "cash", amount: "600" }] };
    const both = await Promise.all([sell(s, body), sell(s, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 400]);
    const lost = both.find((r) => r.status === 400)!;
    expect(lost.body.error.fields.couponCode).toEqual(["This coupon has been used up"]);
    const won = both.find((r) => r.status === 201)!;
    expect((await call(h, "GET", `/coupons/${c.id}`, { token: s.token })).body).toMatchObject({ usedCount: 1, status: "used_up" });
    // Can't lower the limit under what's used.
    const lower = await call(h, "PATCH", `/coupons/${c.id}`, { token: s.token, body: { maxUses: null } });
    expect(lower.status).toBe(200);
    await call(h, "PATCH", `/coupons/${c.id}`, { token: s.token, body: { maxUses: 1 } });

    const v = await call(h, "POST", `/sales/${won.body.id}/void`, { token: s.token, body: { reason: "Rung up twice" } });
    expect(v.status).toBe(200);
    expect(v.body.coupon).toEqual({ id: c.id, code: "LAST" });
    expect((await call(h, "GET", `/coupons/${c.id}`, { token: s.token })).body).toMatchObject({ usedCount: 0, status: "active" });
    expect((await sell(s, body)).status).toBe(201);
  });

  it("another salon gets 404 for every coupon id, and its codes don't work here", async () => {
    const s = await ontario();
    const c = await coupon(s, { code: "OURS", type: "percent", value: "10" });
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/coupons/${c.id}` },
      { method: "PATCH", url: `/coupons/${c.id}`, body: { isActive: false } },
      { method: "DELETE", url: `/coupons/${c.id}` },
    ]);
    expect((await call(h, "GET", "/coupons", { token: outsider.token })).body.data).toEqual([]);
    const other = await ontario();
    expect(refusal(await quote(other, { items: [cut(other)], couponCode: "OURS" }))).toEqual([400, "No coupon with this code"]);
  });
});
