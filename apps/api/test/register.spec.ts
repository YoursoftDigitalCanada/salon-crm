// Phase 8 cash register and Z-report (PLAN.md §2G "day-end cash register close (Z-report)", §5.7): open a branch's
// register with the float, cash in and out, sales and refunds counted by way of paying, the drawer counted at closing
// (over or short), and the report kept as it was at closing.
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;

async function ontario(): Promise<Salon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  return s;
}
const open = (s: Salon, body: Record<string, unknown> = { openingCash: "100" }, token = s.token) => call(h, "POST", "/register-sessions", { token, body });
const cash = (s: Salon, id: string, body: Record<string, unknown>, token = s.token) => call(h, "POST", `/register-sessions/${id}/cash`, { token, body });
const close = (s: Salon, id: string, body: Record<string, unknown>, token = s.token) => call(h, "POST", `/register-sessions/${id}/close`, { token, body });
const current = async (s: Salon, query = "") => (await call(h, "GET", `/register-sessions/current${query}`, { token: s.token })).body.session;
async function sell(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/sales", { token: s.token, body: { items: [{ type: "service", refId: s.svc.cut }], ...body } });
  if (r.status !== 201) throw new Error(`sale: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

describe("opening the register", () => {
  it("with the float; one open register per branch, also when two tills open at once", async () => {
    const s = await ontario();
    expect(await current(s)).toBeNull();
    const rs = await Promise.all([open(s), open(s), open(s)]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const ok = rs.find((r) => r.status === 201)!.body;
    expect(ok).toMatchObject({ status: "open", openingCash: "100.00", expectedCash: "100.00", closingCash: null, difference: null, movements: [] });
    expect(rs.find((r) => r.status === 409)!.body.error.code).toBe("REGISTER_OPEN");
    expect((await current(s)).id).toBe(ok.id);
    const again = await open(s);
    expect(again.body.error).toMatchObject({ code: "REGISTER_OPEN", details: { sessionId: ok.id } });
    // Another branch has its own register.
    const b = await call(h, "POST", "/branches", { token: s.token, body: { name: "Yorkville", timezone: "America/Toronto" } });
    const second = await open(s, { branchId: b.body.id, openingCash: "0" });
    expect([second.status, second.body.branchId]).toEqual([201, b.body.id]);
    expect((await current(s, `?branchId=${b.body.id}`)).id).toBe(second.body.id);
    const audit = await q("SELECT action, diff FROM audit_logs WHERE entity_id = $1", [ok.id]);
    expect(audit).toEqual([{ action: "register.open", diff: expect.objectContaining({ openingCash: "100.00" }) }]);
  });

  it("bad input is a 400 with fields; a closed branch can't open", async () => {
    const s = await ontario();
    const bad = async (body: Record<string, unknown>) => (await open(s, body)).body.error.fields;
    expect(await bad({})).toEqual({ openingCash: ["Required"] });
    expect(await bad({ openingCash: "-5" })).toEqual({ openingCash: ["Up to 2 decimals"] });
    expect(await bad({ openingCash: "1.005" })).toEqual({ openingCash: ["Up to 2 decimals"] });
    expect(await bad({ openingCash: "1", branchId: "x" })).toEqual({ branchId: ["Not a valid branch"] });
    const b = (await call(h, "POST", "/branches", { token: s.token, body: { name: "Old", timezone: "America/Toronto" } })).body;
    await q("UPDATE branches SET is_active = false WHERE id = $1", [b.id]);
    const r = await open(s, { branchId: b.id, openingCash: "0" });
    expect([r.status, r.body.error.fields]).toEqual([400, { branchId: ["This branch is closed"] }]);
  });
});

describe("a day at the till", () => {
  it("the Z-report adds up the day by way of paying; the drawer is counted at closing, over or short", async () => {
    const s = await ontario();
    // A sale before opening isn't on this register.
    const before = await sell(s, { payments: [{ method: "cash", amount: "565" }] });
    const reg = (await open(s, { openingCash: "150" })).body;
    const a = await sell(s, { payments: [{ method: "cash", amount: "600" }] }); // 35 change
    const b = await sell(s, { tip: "15", payments: [{ method: "card", amount: "580" }] });
    const c = await sell(s, { payments: [{ method: "upi", amount: "65" }, { method: "cash", amount: "500" }] });
    const d = await sell(s, { payments: [] });
    await call(h, "POST", `/sales/${d.id}/void`, { token: s.token, body: { reason: "Mistake" } });
    // Cash refund on the earlier (pre-opening) sale: it leaves today's drawer.
    await call(h, "POST", `/sales/${before.id}/refund`, { token: s.token, body: { reason: "Unhappy" } });
    expect((await cash(s, reg.id, { type: "cash_in", amount: "50", reason: "Change from the bank" })).status).toBe(201);
    const out = await cash(s, reg.id, { type: "cash_out", amount: "20", reason: "Milk for the coffee" });
    expect(out.body.movements.map((m: { type: string; amount: string }) => [m.type, m.amount])).toEqual([
      ["cash_in", "50.00"],
      ["cash_out", "20.00"],
    ]);
    for (const x of [a, b, c, d]) expect(x.registerSessionId).toBe(reg.id);
    expect(before.registerSessionId).toBeNull();

    // 150 float + 565 + 500 cash − 565 refunded + 50 in − 20 out = 680
    const live = await current(s);
    expect(live.expectedCash).toBe("680.00");
    expect(live.report).toMatchObject({
      openingCash: "150.00",
      methods: [
        { method: "cash", payments: 2, taken: "1065.00", refunded: "565.00", net: "500.00" },
        { method: "card", payments: 1, taken: "580.00", refunded: "0.00", net: "580.00" },
        { method: "upi", payments: 1, taken: "65.00", refunded: "0.00", net: "65.00" },
      ],
      takenTotal: "1710.00",
      refundedTotal: "565.00",
      cashIn: "50.00",
      cashOut: "20.00",
      expectedCash: "680.00",
      sales: { count: 3, voided: 1, subtotal: "1500.00", discounts: "0.00", tax: "195.00", tips: "15.00", total: "1710.00", taxes: [{ code: "HST", rate: "13", amount: "195.00" }] },
    });

    // Counted 675: 5 short.
    const closed = await close(s, reg.id, { closingCash: "675", note: "Short a five, probably change" });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ status: "closed", closingCash: "675.00", expectedCash: "680.00", difference: "-5.00", note: "Short a five, probably change" });
    expect(closed.body.report).toMatchObject({ countedCash: "675.00", difference: "-5.00", expectedCash: "680.00" });
    expect(await current(s)).toBeNull();
    const audit = await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [reg.id]);
    expect(audit.map((x) => x.action)).toEqual(["register.open", "register.cash_in", "register.cash_out", "register.close"]);

    // Kept as it was: a refund afterwards and a sale on the next register don't change it.
    await call(h, "POST", `/sales/${a.id}/refund`, { token: s.token, body: { reason: "Late" } });
    const later = await sell(s, { payments: [{ method: "cash", amount: "565" }] });
    expect(later.registerSessionId).toBeNull();
    const kept = (await call(h, "GET", `/register-sessions/${reg.id}`, { token: s.token })).body;
    expect(kept.report).toEqual(closed.body.report);
    // Closed is closed.
    expect((await close(s, reg.id, { closingCash: "1" })).body.error.code).toBe("REGISTER_CLOSED");
    expect((await cash(s, reg.id, { type: "cash_in", amount: "1", reason: "x" })).body.error.code).toBe("REGISTER_CLOSED");
    // The next day opens a new one.
    expect((await open(s)).status).toBe(201);
  });

  it("an empty day balances at the float; counting more is over", async () => {
    const s = await ontario();
    const reg = (await open(s, { openingCash: "200.50" })).body;
    const r = await close(s, reg.id, { closingCash: "201" });
    expect(r.body).toMatchObject({ expectedCash: "200.50", difference: "0.50" });
    expect(r.body.report).toMatchObject({ methods: [], takenTotal: "0.00", sales: { count: 0, voided: 0, total: "0.00", taxes: [] } });
  });

  it("can't take out more than should be in the drawer; two closes at once: one", async () => {
    const s = await ontario();
    const reg = (await open(s, { openingCash: "30" })).body;
    const r = await cash(s, reg.id, { type: "cash_out", amount: "30.01", reason: "Bank" });
    expect([r.status, r.body.error.fields]).toEqual([400, { amount: ["Only 30.00 should be in the drawer"] }]);
    expect((await cash(s, reg.id, { type: "cash_out", amount: "30", reason: "Bank" })).status).toBe(201);
    const bad = async (body: Record<string, unknown>) => (await cash(s, reg.id, body)).body.error.fields;
    expect(await bad({ type: "cash_in", amount: "0", reason: "x" })).toEqual({ amount: ["More than 0"] });
    expect(await bad({ type: "tip", amount: "1", reason: "x" })).toHaveProperty("type");
    expect(await bad({ type: "cash_in", amount: "1", reason: " " })).toEqual({ reason: ["Required"] });
    expect((await close(s, reg.id, {})).body.error.fields).toEqual({ closingCash: ["Required"] });
    const rs = await Promise.all([close(s, reg.id, { closingCash: "0" }), close(s, reg.id, { closingCash: "0" })]);
    expect(rs.map((x) => x.status).sort()).toEqual([200, 409]);
  });

  it("payments at another branch stay on that branch's register", async () => {
    const s = await ontario();
    const main = (await open(s)).body;
    const b = (await call(h, "POST", "/branches", { token: s.token, body: { name: "Yorkville", timezone: "America/Toronto" } })).body;
    const other = (await open(s, { branchId: b.id, openingCash: "0" })).body;
    const x = await sell(s, { branchId: b.id, payments: [{ method: "cash", amount: "565" }] });
    expect(x.registerSessionId).toBe(other.id);
    expect((await current(s)).report.methods).toEqual([]);
    expect((await current(s, `?branchId=${b.id}`)).expectedCash).toBe("565.00");
    expect((await call(h, "GET", `/register-sessions/${main.id}`, { token: s.token })).body.expectedCash).toBe("100.00");
  });
});

describe("the register list", () => {
  it("newest first, by branch and status, in pages", async () => {
    const s = await ontario();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = (await open(s, { openingCash: String(i) })).body;
      ids.push(r.id);
      if (i < 2) await close(s, r.id, { closingCash: String(i) });
    }
    const list = async (query: string) => (await call(h, "GET", `/register-sessions?${query}`, { token: s.token })).body;
    expect((await list("")).data.map((x: { id: string }) => x.id)).toEqual([...ids].reverse());
    expect((await list("status=open")).data.map((x: { id: string }) => x.id)).toEqual([ids[2]]);
    const p1 = await list("limit=2");
    expect([p1.data.length, p1.next]).toEqual([2, ids[1]]);
    const p2 = await list(`limit=2&before=${p1.next}`);
    expect([p2.data.map((x: { id: string }) => x.id), p2.next]).toEqual([[ids[0]], null]);
    const b = (await call(h, "POST", "/branches", { token: s.token, body: { name: "Empty", timezone: "America/Toronto" } })).body;
    expect((await list(`branchId=${b.id}`)).data).toEqual([]);
    expect((await call(h, "GET", "/register-sessions?status=lost", { token: s.token })).status).toBe(400);
  });
});

describe("who runs the register", () => {
  it("reception opens and closes; a stylist can't; no token is 401; POS off is 403", async () => {
    const s = await ontario();
    const desk = await joinAs(h, s.token, "receptionist");
    const stylist = await joinAs(h, s.token, "staff");
    const r = await open(s, { openingCash: "50" }, desk.token);
    expect(r.status).toBe(201);
    // Who did what, by name (the till shows people, not ids).
    expect(r.body).toMatchObject({ openedBy: expect.any(String), openedByName: "receptionist", closedByName: null });
    expect((await cash(s, r.body.id, { type: "cash_in", amount: "5", reason: "x" }, stylist.token)).status).toBe(403);
    const moved = await cash(s, r.body.id, { type: "cash_in", amount: "5", reason: "Change from the bank" }, desk.token);
    expect(moved.body.movements[0]).toMatchObject({ createdByName: "receptionist", reason: "Change from the bank" });
    expect((await call(h, "GET", "/register-sessions/current", { token: stylist.token })).status).toBe(403);
    expect((await call(h, "GET", "/register-sessions/current", {})).status).toBe(401);
    const closed = await close(s, r.body.id, { closingCash: "55" }, desk.token);
    expect([closed.status, closed.body.closedByName, closed.body.difference]).toEqual([200, "receptionist", "0.00"]);
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'pos') WHERE id = $1", [s.tenantId]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const off = await open(s);
    expect([off.status, off.body.error.code]).toEqual([403, "MODULE_DISABLED"]);
  });

  it("another salon gets 404 for every register id and branch", async () => {
    const s = await ontario();
    const reg = (await open(s)).body;
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/register-sessions/${reg.id}` },
      { method: "POST", url: `/register-sessions/${reg.id}/cash`, body: { type: "cash_in", amount: "1", reason: "x" } },
      { method: "POST", url: `/register-sessions/${reg.id}/close`, body: { closingCash: "0" } },
      { method: "GET", url: `/register-sessions/current?branchId=${reg.branchId}` },
      { method: "POST", url: "/register-sessions", body: { branchId: reg.branchId, openingCash: "0" } },
    ]);
    expect((await call(h, "GET", "/register-sessions", { token: outsider.token })).body.data).toEqual([]);
    expect((await current(s)).status).toBe("open");
  });
});
