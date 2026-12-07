// Phase 8 loyalty points (PLAN.md §2G "Loyalty points"; §3 "sales paid → … loyalty rows"): once the salon turns it
// on, a client earns points on what they spend before tax (not on what they pay with points) and spends them at the
// till; every refusal says why; refunds and voids take back that share of what was earned and give back points spent;
// owners adjust by hand with a note; the client's balance always equals their ledger; another salon sees none of it.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const ON = { enabled: true, earnPerUnit: "1", pointValue: "0.05", minRedeem: 100, maxRedeemPct: 50 };

/** An Ontario salon (13 % HST; a cut is 500 + 65) with loyalty on and a client, Isha. */
async function salon(settings: Record<string, unknown> = ON) {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const ok = async (r: Promise<{ status: number; body: unknown }>, status = 200) => {
    const x = await r;
    if (x.status !== status) throw new Error(`${x.status} ${JSON.stringify(x.body)}`);
    return x.body as Record<string, unknown>;
  };
  await ok(call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } }));
  await ok(call(h, "PUT", "/loyalty-settings", { token: s.token, body: settings }));
  const client = (await ok(call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha" } }), 201)).id as string;
  return { ...s, client };
}
type S = Salon & { client: string };
const sell = (s: S, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body: { clientId: s.client, ...body } });
const cut = (s: S) => ({ type: "service", refId: s.svc.cut });
const history = (s: S, token = s.token) => call(h, "GET", `/clients/${s.client}/loyalty`, { token });
const balance = async (s: S) => (await q("SELECT loyalty_points AS n FROM clients WHERE id = $1", [s.client]))[0].n as number;
/** The client's balance is always the sum of their ledger. */
const ledger = async (s: S) => Number((await q("SELECT coalesce(sum(points), 0) AS n FROM loyalty_ledger WHERE client_id = $1", [s.client]))[0].n);
const refusal = (r: { status: number; body: { error: { fields?: Record<string, string[]> } } }) => [r.status, r.body.error.fields?.payments?.[0]];

describe("loyalty points", () => {
  it("settings: off by default, saved whole, checked; only owners and managers change them", async () => {
    const s = await salonIn(h);
    expect((await call(h, "GET", "/loyalty-settings", { token: s.token })).body).toEqual({ enabled: false, earnPerUnit: "1", pointValue: "0.05", minRedeem: 100, maxRedeemPct: 100 });
    const bad = await call(h, "PUT", "/loyalty-settings", { token: s.token, body: { ...ON, pointValue: "0", maxRedeemPct: 0 } });
    expect([bad.status, bad.body.error.fields.pointValue, bad.body.error.fields.maxRedeemPct]).toEqual([400, ["More than 0"], ["At least 1 %"]]);
    const saved = await call(h, "PUT", "/loyalty-settings", { token: s.token, body: { ...ON, earnPerUnit: 2.5 } });
    expect([saved.status, saved.body]).toEqual([200, { ...ON, earnPerUnit: "2.5" }]);
    expect((await call(h, "GET", "/loyalty-settings", { token: s.token })).body).toEqual({ ...ON, earnPerUnit: "2.5" });
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/loyalty-settings", { token: desk.token })).body.enabled).toBe(true);
    expect((await call(h, "PUT", "/loyalty-settings", { token: desk.token, body: ON })).status).toBe(403);
    const audit = await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'loyalty_settings.update'", [s.tenantId]);
    expect(audit).toHaveLength(1);
  });

  it("a paid sale earns on what it came to before tax; an open one earns when paid; no client or loyalty off, nothing", async () => {
    const s = await salon();
    const r = await sell(s, { items: [cut(s)], tip: "20", payments: [{ method: "cash", amount: "585" }] });
    expect(r.body.status).toBe("paid");
    expect(await balance(s)).toBe(500);

    const open = await sell(s, { items: [{ ...cut(s), discount: { type: "percent", value: 10 } }], payments: [{ method: "cash", amount: "100" }] });
    expect(await balance(s)).toBe(500);
    await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: open.body.balance }] } });
    expect(await balance(s)).toBe(950);
    await call(h, "POST", "/sales", { token: s.token, body: { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] } });
    expect(await balance(s)).toBe(950);

    const hist = await history(s);
    expect(hist.body).toMatchObject({ balance: 950, worth: "47.50", enabled: true });
    expect(hist.body.data.map((e: { points: number; reason: string; invoiceNo: string }) => [e.points, e.reason])).toEqual([
      [450, "earn"],
      [500, "earn"],
    ]);
    expect(hist.body.data[1].invoiceNo).toBe(r.body.invoiceNo);

    await call(h, "PUT", "/loyalty-settings", { token: s.token, body: { ...ON, enabled: false } });
    await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    expect(await balance(s)).toBe(950);
    expect(await ledger(s)).toBe(950);
  });

  it("paying with points: by their worth, earning only on the rest; each refusal says why", async () => {
    const s = await salon();
    await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    expect(await balance(s)).toBe(500);

    // 200 points pay 10.00; the 490 left before tax earns 490.
    const r = await sell(s, { items: [cut(s)], payments: [{ method: "loyalty", amount: "10" }, { method: "cash", amount: "555" }] });
    expect([r.status, r.body.status]).toEqual([201, "paid"]);
    expect(r.body.payments.map((p: { method: string; amount: string }) => [p.method, p.amount])).toEqual([
      ["loyalty", "10.00"],
      ["cash", "555.00"],
    ]);
    expect(await balance(s)).toBe(790);
    const rows = await q("SELECT points, reason, created_by FROM loyalty_ledger WHERE ref_id = $1 ORDER BY created_at", [r.body.id]);
    expect(rows.map((x: { points: number; reason: string }) => [x.points, x.reason])).toEqual([
      [-200, "redeem"],
      [490, "earn"],
    ]);
    expect(rows[0].created_by).not.toBeNull();

    const pay = (amount: string, body: Record<string, unknown> = {}) => sell(s, { items: [cut(s)], payments: [{ method: "loyalty", amount }, { method: "cash", amount: "565" }], ...body });
    expect(refusal(await pay("10.03"))).toEqual([400, "Points pay in steps of 0.05 (one point each)"]);
    expect(refusal(await pay("2"))).toEqual([400, "At least 100 points at a time"]);
    expect(refusal(await pay("40"))).toEqual([400, "The client has 790 points"]);
    expect(refusal(await call(h, "POST", "/sales", { token: s.token, body: { items: [cut(s)], payments: [{ method: "loyalty", amount: "10" }] } }))).toEqual([
      400,
      "Choose the client first: points are theirs",
    ]);
    await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: 10000, note: "Launch gift" } });
    expect(refusal(await pay("290"))).toEqual([400, "Points can pay at most 50 % of a sale"]);
    // Over two payments on one sale, the 50 % counts both.
    const open = await sell(s, { items: [cut(s)], payments: [{ method: "loyalty", amount: "200" }] });
    expect(open.body.status).toBe("partially_paid");
    const more = await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "loyalty", amount: "100" }] } });
    expect(refusal(more)).toEqual([400, "Points can pay at most 50 % of a sale"]);
    await call(h, "PUT", "/loyalty-settings", { token: s.token, body: { ...ON, enabled: false } });
    expect(refusal(await pay("10"))).toEqual([400, "Loyalty points are off (Settings → Loyalty)"]);
    expect(await balance(s)).toBe(await ledger(s));
  });

  it("refunds take back that share of what was earned and give back the points spent; a void takes back all of it", async () => {
    const s = await salon();
    await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: 1000, note: "Welcome" } });
    const shampoo = (await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, 'Shampoo', '24') RETURNING id", [s.tenantId]))[0].id as string;

    // Two shampoos (48 before tax) earn 48; one back keeps 24.
    const two = await sell(s, { items: [{ type: "product", refId: shampoo, qty: 2 }], payments: [{ method: "card", amount: "54.24" }] });
    expect(await balance(s)).toBe(1048);
    const line = two.body.items[0].id;
    await call(h, "POST", `/sales/${two.body.id}/refund`, { token: s.token, body: { items: [{ itemId: line, qty: 1 }], reason: "Allergic" } });
    expect(await balance(s)).toBe(1024);

    // Paid partly with points (200 of them): all of it back returns the 200 and takes back the 490 earned.
    const r = await sell(s, { items: [cut(s)], payments: [{ method: "loyalty", amount: "10" }, { method: "cash", amount: "555" }] });
    expect(await balance(s)).toBe(1024 - 200 + 490);
    await call(h, "POST", `/sales/${r.body.id}/refund`, { token: s.token, body: { reason: "Redo" } });
    expect(await balance(s)).toBe(1024);
    const rows = await q("SELECT points, reason FROM loyalty_ledger WHERE ref_id = $1 ORDER BY created_at, reason", [r.body.id]);
    expect(rows.map((x: { points: number; reason: string }) => [x.points, x.reason]).sort()).toEqual(
      [
        [-200, "redeem"],
        [490, "earn"],
        [200, "redeem_back"],
        [-490, "refund"],
      ].sort(),
    );

    const v = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    expect(await balance(s)).toBe(1524);
    await call(h, "POST", `/sales/${v.body.id}/void`, { token: s.token, body: { reason: "Wrong client" } });
    expect(await balance(s)).toBe(1024);
    // An open sale part-paid with points, voided: the points come back.
    const open = await sell(s, { items: [cut(s)], payments: [{ method: "loyalty", amount: "5" }] });
    expect(await balance(s)).toBe(924);
    await call(h, "POST", `/sales/${open.body.id}/void`, { token: s.token, body: { reason: "Walked out" } });
    expect(await balance(s)).toBe(1024);
    expect(await ledger(s)).toBe(1024);
  });

  it("adjusting by hand: with a note, audited, never below 0; only owners and managers; staff can't see the history", async () => {
    const s = await salon();
    const add = await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: 250, note: "Birthday" } });
    expect([add.status, add.body]).toEqual([201, { balance: 250 }]);
    const tooMany = await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: -300, note: "Typo" } });
    expect([tooMany.status, tooMany.body.error.code, tooMany.body.error.fields.points]).toEqual([409, "NOT_ENOUGH_POINTS", ["At most 250 can be taken off"]]);
    const noNote = await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: 5, note: " " } });
    expect([noNote.status, noNote.body.error.fields.note]).toEqual([400, ["Required"]]);
    expect((await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: 0, note: "x" } })).status).toBe(400);
    await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: -50, note: "Typo" } });

    const hist = await history(s);
    expect(hist.body.balance).toBe(200);
    expect(hist.body.data[0]).toMatchObject({ points: -50, reason: "adjust", note: "Typo", saleId: null });
    expect(hist.body.data[1].by).toBeTruthy();
    const audit = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'loyalty.adjust' ORDER BY created_at", [s.client]);
    expect(audit.map((x: { diff: { points: number } }) => x.diff.points)).toEqual([250, -50]);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await history(s, desk.token)).status).toBe(200);
    expect((await call(h, "POST", `/clients/${s.client}/loyalty`, { token: desk.token, body: { points: 5, note: "x" } })).status).toBe(403);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await history(s, stylist.token)).status).toBe(403);
    expect((await call(h, "GET", `/clients/00000000-0000-4000-8000-000000000000/loyalty`, { token: s.token })).status).toBe(404);
  });

  it("another salon sees none of it, and can't pay with this salon's client's points", async () => {
    const s = await salon();
    await call(h, "POST", `/clients/${s.client}/loyalty`, { token: s.token, body: { points: 500, note: "Gift" } });
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/clients/${s.client}/loyalty` },
      { method: "POST", url: `/clients/${s.client}/loyalty`, body: { points: 5, note: "x" } },
    ]);
    expect(await balance(s)).toBe(500);
  });
});
