// Phase 8 staff commissions (PLAN.md §2G "Staff commissions (per service/product %, or fixed) + commission report";
// acceptance #6 "commission updated"): a paid sale earns each stylist their service or product percent of the line
// before tax and after discounts, or the service's fixed amount; refunds and voids take back that share; the month's
// report adds it up; paying out marks what's owed; a stylist sees only their own.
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
const MONTH = () => localDate(Date.now(), TZ).slice(0, 7);

/** An Ontario salon: Asha 40 % on services, 10 % on products; Bela 30 % on services; colour pays a fixed 150. */
async function salon() {
  const s = await salonIn(h, { timezone: TZ });
  const ok = async (r: Promise<{ status: number; body: unknown }>, status = 200) => {
    const x = await r;
    if (x.status !== status) throw new Error(`${x.status} ${JSON.stringify(x.body)}`);
    return x.body as Record<string, unknown>;
  };
  await ok(call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } }));
  await ok(call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { commissionServicePct: "40", commissionProductPct: "10" } }));
  await ok(call(h, "PATCH", `/staff/${s.staff[1]}`, { token: s.token, body: { commissionServicePct: "30" } }));
  await ok(call(h, "PATCH", `/services/${s.svc.colour}`, { token: s.token, body: { commissionFixed: "150" } }));
  const shampoo = (await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, 'Shampoo', '24') RETURNING id", [s.tenantId]))[0].id as string;
  return { ...s, staff: s.staff as [string, string], shampoo };
}
type S = Omit<Salon, "staff"> & { staff: [string, string]; shampoo: string };
const sell = (s: S, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body });
const report = (s: { token: string }, period = MONTH()) => call(h, "GET", `/commissions/report?period=${period}`, { token: s.token });
const lines = (s: { token: string }, staffId: string, period = MONTH()) => call(h, "GET", `/commissions?period=${period}&staffId=${staffId}`, { token: s.token });
const row = (r: { body: { data: { staffId: string; commission: string }[] } }, staffId: string) => r.body.data.find((d) => d.staffId === staffId);

/** A cut by Asha with 10 % off, two shampoos sold by Asha, a colour by Bela (her own price, 2500), a tip. */
const bigSale = (s: S) => ({
  items: [
    { type: "service", refId: s.svc.cut, staffId: s.staff[0], discount: { type: "percent", value: 10 } },
    { type: "product", refId: s.shampoo, qty: 2, staffId: s.staff[0] },
    { type: "service", refId: s.svc.colour, staffId: s.staff[1] },
  ],
  tip: "20",
});

describe("staff commissions", () => {
  it("a paid sale: percent of the line before tax after discounts, or the service's fixed amount; the tip earns nothing", async () => {
    const s = await salon();
    const r = await sell(s, { ...bigSale(s), payments: [{ method: "cash", amount: "5000" }] });
    expect([r.status, r.body.status]).toEqual([201, "paid"]);
    const items = await q("SELECT name, commission_amount FROM sale_items WHERE sale_id = $1 ORDER BY created_at", [r.body.id]);
    // Cut 450 × 40 % = 180; shampoo 48 × 10 % = 4.80; colour: fixed 150 (not 30 % of 2500).
    expect(items.map((i: { name: string; commission_amount: string }) => [i.name, i.commission_amount])).toEqual([
      ["Cut", "180.00"],
      ["Shampoo", "4.80"],
      ["Colour", "150.00"],
    ]);
    const rep = await report(s);
    expect(rep.status).toBe(200);
    expect(row(rep, s.staff[0])).toMatchObject({ name: "Asha", sales: 1, services: "450.00", products: "48.00", commission: "184.80", paid: "0.00", owed: "184.80", servicePct: "40", productPct: "10" });
    expect(row(rep, s.staff[1])).toMatchObject({ name: "Bela", sales: 1, services: "2500.00", products: "0.00", commission: "150.00" });
    expect(rep.body.totals).toEqual({ services: "2950.00", products: "48.00", commission: "334.80", paid: "0.00", owed: "334.80" });

    const asha = await lines(s, s.staff[0]);
    expect(asha.body.data.map((l: { item: string; base: string; rate: string | null; amount: string; reason: string }) => [l.item, l.base, l.rate, l.amount, l.reason]).sort()).toEqual([
      ["Cut", "450.00", "40", "180.00", "sale"],
      ["Shampoo", "48.00", "10", "4.80", "sale"],
    ]);
    const bela = await lines(s, s.staff[1]);
    expect(bela.body.data[0]).toMatchObject({ item: "Colour", rate: null, amount: "150.00", invoiceNo: r.body.invoiceNo });

    // Changing a rate later doesn't change what was earned.
    await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { commissionServicePct: "50" } });
    expect(row(await report(s), s.staff[0])!.commission).toBe("184.80");
  });

  it("an open sale earns nothing until it's paid; a line with no stylist earns no one anything", async () => {
    const s = await salon();
    const open = await sell(s, { items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }, { type: "service", refId: s.svc.cut }], payments: [{ method: "cash", amount: "100" }] });
    expect(open.body.status).toBe("partially_paid");
    expect(row(await report(s), s.staff[0])!.commission).toBe("0.00");
    const rest = await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: open.body.balance }] } });
    expect(rest.body.status).toBe("paid");
    expect(row(await report(s), s.staff[0])).toMatchObject({ sales: 1, services: "500.00", commission: "200.00" });
    expect((await q("SELECT count(*)::int AS n FROM commissions WHERE sale_id = $1", [open.body.id]))[0].n).toBe(1);
  });

  it("refunds take back the share given back; a void takes back everything; the month's sales go down with them", async () => {
    const s = await salon();
    const r = await sell(s, { ...bigSale(s), payments: [{ method: "cash", amount: "5000" }] });
    const shampooLine = r.body.items.find((i: { name: string }) => i.name === "Shampoo").id;
    const one = await call(h, "POST", `/sales/${r.body.id}/refund`, { token: s.token, body: { items: [{ itemId: shampooLine, qty: 1 }], reason: "Allergic" } });
    expect(one.status).toBe(200);
    expect(row(await report(s), s.staff[0])).toMatchObject({ products: "24.00", commission: "182.40" });
    const refundRow = (await lines(s, s.staff[0])).body.data.find((l: { reason: string }) => l.reason === "refund");
    expect(refundRow).toMatchObject({ item: "Shampoo", base: "-24.00", amount: "-2.40" });
    // Everything else back: nothing left for anyone.
    await call(h, "POST", `/sales/${r.body.id}/refund`, { token: s.token, body: { reason: "Unhappy" } });
    const rep = await report(s);
    expect(row(rep, s.staff[0])).toMatchObject({ services: "0.00", products: "0.00", commission: "0.00" });
    expect(row(rep, s.staff[1])).toMatchObject({ commission: "0.00" });

    const v = await sell(s, { items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[1] }], payments: [{ method: "cash", amount: "565" }] });
    expect(row(await report(s), s.staff[1])!.commission).toBe("150.00");
    await call(h, "POST", `/sales/${v.body.id}/void`, { token: s.token, body: { reason: "Wrong client" } });
    expect(row(await report(s), s.staff[1])).toMatchObject({ commission: "0.00", services: "0.00" });
    const voided = (await lines(s, s.staff[1])).body.data.filter((l: { saleId: string }) => l.saleId === v.body.id);
    expect(voided.map((l: { reason: string; amount: string }) => [l.reason, l.amount]).sort()).toEqual([
      ["sale", "150.00"],
      ["void", "-150.00"],
    ]);
  });

  it("paying out marks what's owed; nothing owed is refused; a refund after the payout is owed back next time", async () => {
    const s = await salon();
    const r = await sell(s, { items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }], payments: [{ method: "card", amount: "565" }] });
    const pay = await call(h, "POST", "/commissions/payout", { token: s.token, body: { staffId: s.staff[0], period: MONTH() } });
    expect(pay.status).toBe(200);
    expect(pay.body).toMatchObject({ amount: "200.00", lines: 1 });
    expect(row(await report(s), s.staff[0])).toMatchObject({ commission: "200.00", paid: "200.00", owed: "0.00" });
    const again = await call(h, "POST", "/commissions/payout", { token: s.token, body: { staffId: s.staff[0], period: MONTH() } });
    expect([again.status, again.body.error.code]).toEqual([409, "NOTHING_TO_PAY"]);

    await call(h, "POST", `/sales/${r.body.id}/refund`, { token: s.token, body: { reason: "Redo" } });
    expect(row(await report(s), s.staff[0])).toMatchObject({ commission: "0.00", paid: "200.00", owed: "-200.00" });
    const back = await call(h, "POST", "/commissions/payout", { token: s.token, body: { staffId: s.staff[0], period: MONTH() } });
    expect(back.body.amount).toBe("-200.00");
    const audit = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'commission.payout' ORDER BY created_at", [s.staff[0]]);
    expect(audit.map((x: { diff: { amount: string } }) => x.diff.amount)).toEqual(["200.00", "-200.00"]);
    expect((await call(h, "GET", `/commissions/report?period=2026-13`, { token: s.token })).status).toBe(400);
  });

  it("a stylist sees only their own; the front desk sees none; only owners and managers pay out or see a service's fixed amount", async () => {
    const s = await salon();
    await sell(s, { ...bigSale(s), payments: [{ method: "cash", amount: "5000" }] });
    const stylist = await joinAs(h, s.token, "staff");
    // Before being linked to a stylist profile: nothing to show.
    expect((await report(stylist)).body.data).toEqual([]);
    await q("UPDATE staff SET user_id = (SELECT id FROM users WHERE email = $1) WHERE id = $2", [stylist.email, s.staff[0]]);
    const mine = await report(stylist);
    expect(mine.body.data.map((d: { name: string }) => d.name)).toEqual(["Asha"]);
    expect((await lines(stylist, s.staff[0])).body.data).toHaveLength(2);
    expect((await lines(stylist, s.staff[1])).status).toBe(404);
    expect((await call(h, "POST", "/commissions/payout", { token: stylist.token, body: { staffId: s.staff[0], period: MONTH() } })).status).toBe(403);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await report(desk)).status).toBe(403);
    const svc = (await call(h, "GET", `/services/${s.svc.colour}`, { token: desk.token })).body;
    expect(svc).not.toHaveProperty("commissionFixed");
    expect((await call(h, "GET", `/services/${s.svc.colour}`, { token: s.token })).body.commissionFixed).toBe("150.00");
  });

  it("another salon sees none of it", async () => {
    const s = await salon();
    await sell(s, { ...bigSale(s), payments: [{ method: "cash", amount: "5000" }] });
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/commissions?period=${MONTH()}&staffId=${s.staff[0]}` },
      { method: "POST", url: "/commissions/payout", body: { staffId: s.staff[0], period: MONTH() } },
    ]);
    expect((await report(outsider)).body.data).toEqual([]);
  });
});
