// Phase 8 client wallet (PLAN.md §2G "client wallet/credit"; §5.7 wallet_ledger): a client buys credit at the till
// as a wallet top-up (no tax, no discount, not a visit or spend, in the drawer like any sale), spends it as a way to
// pay, and gets it back when that payment is refunded. Refunding a top-up takes its credit back, and is refused once
// the credit is spent. Owners adjust by hand with a note; the balance never goes below 0 and always equals the ledger.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;

/** An Ontario salon (13 % HST; a cut is 500 + 65) and a client, Isha. */
async function salon() {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha" } });
  return { ...s, client: c.body.id as string };
}
type S = Salon & { client: string };
const sell = (s: S, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body: { clientId: s.client, ...body } });
const topUp = (amount: string) => ({ type: "wallet", amount });
const cut = (s: S) => ({ type: "service", refId: s.svc.cut });
const wallet = (s: S, token = s.token) => call(h, "GET", `/clients/${s.client}/wallet`, { token });
const balance = async (s: S) => (await q("SELECT wallet_balance AS b FROM clients WHERE id = $1", [s.client]))[0].b as string;
const ledger = async (s: S) => (await q("SELECT coalesce(sum(amount), 0)::numeric(12,2)::text AS b FROM wallet_ledger WHERE client_id = $1", [s.client]))[0].b as string;
const stats = async (s: S) => (await q("SELECT visits_count, total_spent FROM clients WHERE id = $1", [s.client]))[0];
const refusal = (r: { status: number; body: { error: { fields?: Record<string, string[]> } } }, field = "payments") => [r.status, r.body.error.fields?.[field]?.[0]];

describe("client wallet", () => {
  it("a top-up: credit at face value once paid, no tax or discount, in the drawer, not a visit or spend", async () => {
    const s = await salon();
    expect((await call(h, "POST", "/register-sessions", { token: s.token, body: { openingCash: "100" } })).status).toBe(201);

    const r = await sell(s, { items: [topUp("100")], payments: [{ method: "cash", amount: "100" }] });
    expect([r.status, r.body.status, r.body.total, r.body.taxTotal]).toEqual([201, "paid", "100.00", "0.00"]);
    expect(r.body.items[0]).toMatchObject({ type: "wallet", refId: null, name: "Wallet top-up", total: "100.00", tax: "0.00" });
    expect(await balance(s)).toBe("100.00");
    expect(await stats(s)).toEqual({ visits_count: 0, total_spent: "0.00" });
    expect((await call(h, "GET", "/register-sessions/current", { token: s.token })).body.session.expectedCash).toBe("200.00");

    // With a cut and 10 % off the cart: the discount is on the cut only (450 + 58.50 tax), the credit stays 100.
    const mixed = await sell(s, { items: [cut(s), topUp("100")], cartDiscount: { type: "percent", value: 10 }, payments: [{ method: "card", amount: "608.50" }] });
    expect([mixed.body.status, mixed.body.total, mixed.body.items[1].total]).toEqual(["paid", "608.50", "100.00"]);
    expect(await balance(s)).toBe("200.00");
    expect(await stats(s)).toEqual({ visits_count: 1, total_spent: "508.50" });

    // An open top-up adds nothing until it's paid.
    const open = await sell(s, { items: [topUp("50")], payments: [{ method: "cash", amount: "20" }] });
    expect([open.body.status, await balance(s)]).toEqual(["partially_paid", "200.00"]);
    await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: "30" }] } });
    expect(await balance(s)).toBe("250.00");

    // Refusals.
    const noClient = await call(h, "POST", "/sales", { token: s.token, body: { items: [topUp("10")] } });
    expect(refusal(noClient, "items.0.amount")).toEqual([400, "Choose the client first: the credit goes on their wallet"]);
    expect(refusal(await sell(s, { items: [topUp("10")], cartDiscount: { type: "fixed", amount: "1" } }), "cartDiscount")).toEqual([400, "A discount can't go on wallet credit"]);
    expect(refusal(await sell(s, { items: [topUp("10001")] }), "items.0.amount")).toEqual([400, "At most 10000"]);
    expect(refusal(await sell(s, { items: [topUp("0")] }), "items.0.amount")).toEqual([400, "More than 0"]);
    expect(await ledger(s)).toBe(await balance(s));
  });

  it("paying with credit: up to what the client has; not for a top-up; a client's wallet only", async () => {
    const s = await salon();
    await sell(s, { items: [topUp("100")], payments: [{ method: "cash", amount: "100" }] });
    const r = await sell(s, { items: [cut(s)], payments: [{ method: "wallet", amount: "60" }, { method: "cash", amount: "505" }] });
    expect([r.status, r.body.status]).toEqual([201, "paid"]);
    expect(await balance(s)).toBe("40.00");
    expect(await stats(s)).toEqual({ visits_count: 1, total_spent: "565.00" });
    const rows = await q("SELECT amount, reason, created_by FROM wallet_ledger WHERE ref_id = $1", [r.body.id]);
    expect(rows.map((x: { amount: string; reason: string }) => [x.amount, x.reason])).toEqual([["-60.00", "spend"]]);
    expect(rows[0].created_by).not.toBeNull();

    expect(refusal(await sell(s, { items: [cut(s)], payments: [{ method: "wallet", amount: "40.01" }] }))).toEqual([400, "The client has 40.00 in their wallet"]);
    expect(refusal(await sell(s, { items: [topUp("20")], payments: [{ method: "wallet", amount: "20" }] }))).toEqual([400, "Wallet credit can't pay for a wallet top-up"]);
    const noClient = await call(h, "POST", "/sales", { token: s.token, body: { items: [cut(s)], payments: [{ method: "wallet", amount: "10" }] } });
    expect(refusal(noClient)).toEqual([400, "Choose the client first: the credit is theirs"]);

    // The rest of an open sale, from the wallet.
    const open = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "540" }] });
    const rest = await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "wallet", amount: "25" }] } });
    expect([rest.body.status, await balance(s)]).toEqual(["paid", "15.00"]);
    expect(await ledger(s)).toBe("15.00");
  });

  it("refunds put spent credit back; a top-up given back takes its credit off, refused once it's spent", async () => {
    const s = await salon();
    const t = await sell(s, { items: [topUp("100")], payments: [{ method: "card", amount: "100" }] });
    const spent = await sell(s, { items: [cut(s)], payments: [{ method: "wallet", amount: "60" }, { method: "cash", amount: "505" }] });
    expect(await balance(s)).toBe("40.00");

    const early = await call(h, "POST", `/sales/${t.body.id}/void`, { token: s.token, body: { reason: "Changed mind" } });
    expect([early.status, early.body.error.code]).toEqual([409, "WALLET_SPENT"]);
    expect(early.body.error.message).toContain("60.00 of this wallet credit was already spent");
    const still = (await call(h, "GET", `/sales/${t.body.id}`, { token: s.token })).body;
    expect([still.status, still.refunds]).toEqual(["paid", []]);
    expect((await call(h, "POST", `/sales/${t.body.id}/refund`, { token: s.token, body: { reason: "Changed mind" } })).status).toBe(409);

    // The cut given back: the 60 goes back on the wallet (and the cash back to the client).
    await call(h, "POST", `/sales/${spent.body.id}/refund`, { token: s.token, body: { reason: "Redo" } });
    expect(await balance(s)).toBe("100.00");
    // Now the top-up can be given back: card money back, credit off.
    const v = await call(h, "POST", `/sales/${t.body.id}/void`, { token: s.token, body: { reason: "Changed mind" } });
    expect([v.status, v.body.status]).toEqual([200, "void"]);
    expect(await balance(s)).toBe("0.00");
    const reasons = await q("SELECT reason, amount FROM wallet_ledger WHERE client_id = $1 ORDER BY created_at", [s.client]);
    expect(reasons.map((x: { reason: string; amount: string }) => [x.reason, x.amount])).toEqual([
      ["top_up", "100.00"],
      ["spend", "-60.00"],
      ["spend_back", "60.00"],
      ["top_up_back", "-100.00"],
    ]);

    // An open sale part-paid from the wallet, voided: the credit comes back.
    await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "30", note: "Goodwill" } });
    const open = await sell(s, { items: [cut(s)], payments: [{ method: "wallet", amount: "30" }] });
    expect(await balance(s)).toBe("0.00");
    await call(h, "POST", `/sales/${open.body.id}/void`, { token: s.token, body: { reason: "Walked out" } });
    expect(await balance(s)).toBe("30.00");
    expect(await ledger(s)).toBe("30.00");
  });

  it("adjusting by hand: with a note, audited, never below 0; only owners and managers; stylists don't see it", async () => {
    const s = await salon();
    const add = await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "25.50", note: "Paid by e-transfer" } });
    expect([add.status, add.body]).toEqual([201, { balance: "25.50" }]);
    const tooMuch = await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "-30", note: "Typo" } });
    expect([tooMuch.status, tooMuch.body.error.code, tooMuch.body.error.fields.amount]).toEqual([409, "NOT_ENOUGH_CREDIT", ["At most 25.50 can be taken off"]]);
    expect(refusal(await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "1.234", note: "x" } }), "amount")).toEqual([400, "An amount, up to 2 decimals (- to take off)"]);
    expect(refusal(await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "0", note: "x" } }), "amount")).toEqual([400, "Not 0"]);
    await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "-5.50", note: "Typo" } });

    const w = await wallet(s);
    expect(w.body.balance).toBe("20.00");
    expect(w.body.data[0]).toMatchObject({ amount: "-5.50", reason: "adjust", note: "Typo", saleId: null });
    expect(w.body.data[1].by).toBeTruthy();
    const audit = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'wallet.adjust' ORDER BY created_at", [s.client]);
    expect(audit.map((x: { diff: { amount: string } }) => x.diff.amount)).toEqual(["25.50", "-5.50"]);
    // The database holds the line too: no balance below 0, whatever writes it.
    await expect(q("UPDATE clients SET wallet_balance = -1 WHERE id = $1", [s.client])).rejects.toThrow(/clients_wallet_balance_nonneg/);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await wallet(s, desk.token)).status).toBe(200);
    expect((await call(h, "POST", `/clients/${s.client}/wallet`, { token: desk.token, body: { amount: "5", note: "x" } })).status).toBe(403);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await wallet(s, stylist.token)).status).toBe(403);
    expect((await call(h, "GET", "/clients/00000000-0000-4000-8000-000000000000/wallet", { token: s.token })).status).toBe(404);
  });

  it("another salon sees none of it, and can't spend this salon's client's credit", async () => {
    const s = await salon();
    await call(h, "POST", `/clients/${s.client}/wallet`, { token: s.token, body: { amount: "50", note: "Gift" } });
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/clients/${s.client}/wallet` },
      { method: "POST", url: `/clients/${s.client}/wallet`, body: { amount: "5", note: "x" } },
    ]);
    const other = await salonIn(h);
    const r = await call(h, "POST", "/sales", { token: other.token, body: { clientId: s.client, items: [{ type: "service", refId: other.svc.cut }], payments: [{ method: "wallet", amount: "10" }] } });
    expect(r.status).toBe(404);
    expect(await balance(s)).toBe("50.00");
  });
});
