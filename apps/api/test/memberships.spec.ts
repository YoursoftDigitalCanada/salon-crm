// Phase 8 memberships (PLAN.md §2G "memberships", §5.7 membership_plans / client_memberships): owners set up plans
// (a price a month or a year, a percent off services and off products); the till sells one period (taxed as a
// service), and once paid the client is a member: their services and products get the plan's percent off, unless a
// line has its own discount. Buying the plan again adds the next period after the current one. A refund or void ends
// the period. A period that ended gives nothing; a stylist can't see a client's memberships; another salon sees none.
import { periodEnd } from "../src/modules/sales/memberships.service";
import { type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;

/** An Ontario salon (13 % HST; a cut is 500), a client Isha, a shampoo at 24, and "Gold": 49 a month, 10 % off services, 5 % off products. */
async function salon() {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  const c = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha" } });
  const plan = await call(h, "POST", "/membership-plans", { token: s.token, body: { name: "Gold", price: "49", interval: "month", benefits: { servicesPct: 10, productsPct: 5 } } });
  if (plan.status !== 201) throw new Error(`plan: ${plan.status} ${JSON.stringify(plan.body)}`);
  const shampoo = (await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, 'Shampoo', '24') RETURNING id", [s.tenantId]))[0].id as string;
  return { ...s, client: c.body.id as string, plan: plan.body.id as string, shampoo };
}
type S = Salon & { client: string; plan: string; shampoo: string };
const sell = (s: S, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body: { clientId: s.client, ...body } });
const join = (s: S) => sell(s, { items: [{ type: "membership", refId: s.plan }], payments: [{ method: "card", amount: "55.37" }] });
const quote = (s: S, items: unknown[], clientId: string | null = s.client) => call(h, "POST", "/sales/quote", { token: s.token, body: { clientId, items } });
const mine = async (s: S) =>
  (await call(h, "GET", `/clients/${s.client}/memberships`, { token: s.token })).body as {
    current: { servicesPct: number; productsPct: number; plans: string[]; until: string } | null;
    data: { id: string; status: string; startsAt: string; endsAt: string; invoiceNo: string | null; name: string }[];
  };
const refusal = (r: { status: number; body: { error: { fields?: Record<string, string[]> } } }, field: string) => [r.status, r.body.error.fields?.[field]?.[0]];
const CUT_AND_SHAMPOO = (s: S) => [
  { type: "service", refId: s.svc.cut },
  { type: "product", refId: s.shampoo },
];

describe("membership periods", () => {
  it("one month on: the same day next month, the 31st falls back to the month's last day; a year on the same", () => {
    expect(periodEnd(new Date("2027-01-15T14:30:00Z"), "month").toISOString()).toBe("2027-02-15T14:30:00.000Z");
    expect(periodEnd(new Date("2027-01-31T10:00:00Z"), "month").toISOString()).toBe("2027-02-28T10:00:00.000Z");
    expect(periodEnd(new Date("2027-12-31T10:00:00Z"), "month").toISOString()).toBe("2028-01-31T10:00:00.000Z");
    expect(periodEnd(new Date("2028-02-29T10:00:00Z"), "year").toISOString()).toBe("2029-02-28T10:00:00.000Z");
  });
});

describe("memberships", () => {
  it("plans set up, listed, changed and removed; only owners and managers change them", async () => {
    const s = await salon();
    const got = await call(h, "GET", `/membership-plans/${s.plan}`, { token: s.token });
    expect(got.body).toMatchObject({ name: "Gold", price: "49.00", interval: "month", benefits: { servicesPct: 10, productsPct: 5 }, isActive: true, members: 0 });

    const make = (body: Record<string, unknown>, token = s.token) => call(h, "POST", "/membership-plans", { token, body });
    expect(refusal(await make({ name: "Free", price: "0", interval: "month", benefits: { servicesPct: 10 } }), "price")).toEqual([400, "More than 0"]);
    expect(refusal(await make({ name: "Nothing", price: "10", interval: "month", benefits: {} }), "benefits.servicesPct")).toEqual([400, "Give members something off"]);
    expect(refusal(await make({ name: "Weekly", price: "10", interval: "week", benefits: { servicesPct: 5 } }), "interval")).toEqual([400, "Monthly or yearly"]);

    const year = await make({ name: "Silver yearly", price: "400", interval: "year", benefits: { productsPct: 15 }, description: "Products only" });
    expect([year.status, year.body.benefits]).toEqual([201, { servicesPct: 0, productsPct: 15 }]);
    const paused = await call(h, "PATCH", `/membership-plans/${year.body.id}`, { token: s.token, body: { isActive: false, price: "420" } });
    expect([paused.body.isActive, paused.body.price]).toEqual([false, "420.00"]);
    expect((await call(h, "GET", "/membership-plans?status=inactive", { token: s.token })).body.data.map((p: { name: string }) => p.name)).toEqual(["Silver yearly"]);
    expect((await call(h, "GET", "/membership-plans?q=gold", { token: s.token })).body.data.map((p: { name: string }) => p.name)).toEqual(["Gold"]);
    // Not on sale: the till refuses it.
    expect(refusal(await sell(s, { items: [{ type: "membership", refId: year.body.id }] }), "items.0.refId")).toEqual([400, "This membership isn't on sale"]);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/membership-plans", { token: desk.token })).body.data).toHaveLength(2);
    expect((await make({ name: "Nope", price: "10", interval: "month", benefits: { servicesPct: 5 } }, desk.token)).status).toBe(403);
    expect((await call(h, "DELETE", `/membership-plans/${year.body.id}`, { token: desk.token })).status).toBe(403);
    expect((await call(h, "DELETE", `/membership-plans/${year.body.id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "GET", `/membership-plans/${year.body.id}`, { token: s.token })).status).toBe(404);
    const audit = await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [year.body.id]);
    expect(audit.map((x: { action: string }) => x.action)).toEqual(["membership_plan.create", "membership_plan.update", "membership_plan.delete"]);
  });

  it("sold at the till for a client, taxed as a service; the member's percent comes off from the next sale, not a line's own discount", async () => {
    const s = await salon();
    // Not to a walk-in.
    expect(refusal(await call(h, "POST", "/sales", { token: s.token, body: { items: [{ type: "membership", refId: s.plan }] } }), "items.0.refId")).toEqual([
      400,
      "Choose the client first: the membership is theirs",
    ]);
    // Joining in the same sale as a cut: the cut is full price (the membership starts once paid).
    const first = await quote(s, [{ type: "membership", refId: s.plan }, ...CUT_AND_SHAMPOO(s)]);
    expect(first.body.member).toBeNull();
    expect(first.body.items.map((i: { discount: string; memberPct: number }) => [i.discount, i.memberPct])).toEqual([
      ["0.00", 0],
      ["0.00", 0],
      ["0.00", 0],
    ]);
    const joined = await join(s);
    expect([joined.status, joined.body.status, joined.body.total, joined.body.taxTotal]).toEqual([201, "paid", "55.37", "6.37"]);
    expect(joined.body.items[0]).toMatchObject({ type: "membership", name: "Gold", qty: 1, taxRate: "13" });

    const m = await mine(s);
    expect(m.data.map((x) => [x.name, x.status, x.invoiceNo])).toEqual([["Gold", "active", joined.body.invoiceNo]]);
    expect(Date.parse(m.data[0]!.endsAt)).toBe(periodEnd(new Date(m.data[0]!.startsAt), "month").getTime());
    expect(m.current).toMatchObject({ servicesPct: 10, productsPct: 5, plans: ["Gold"] });
    expect((await call(h, "GET", `/membership-plans/${s.plan}`, { token: s.token })).body.members).toBe(1);

    // Next visit: 10 % off the cut, 5 % off the shampoo; a line with its own discount keeps only that one.
    const next = await quote(s, [...CUT_AND_SHAMPOO(s), { type: "service", refId: s.svc.cut, discount: { type: "fixed", amount: "20" } }]);
    expect(next.body.member).toMatchObject({ plans: ["Gold"], servicesPct: 10, productsPct: 5 });
    expect(next.body.items.map((i: { discount: string; memberPct: number }) => [i.discount, i.memberPct])).toEqual([
      ["50.00", 10],
      ["1.20", 5],
      ["20.00", 0],
    ]);
    const paid = await sell(s, { items: CUT_AND_SHAMPOO(s), payments: [{ method: "cash", amount: "600" }] });
    expect([paid.status, paid.body.discountTotal, paid.body.taxTotal, paid.body.total]).toEqual([201, "51.20", "61.46", "534.26"]);
    // Someone else, not a member: full price.
    const other = (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Ravi" } })).body.id as string;
    expect((await quote(s, CUT_AND_SHAMPOO(s), other)).body.items.map((i: { discount: string }) => i.discount)).toEqual(["0.00", "0.00"]);
  });

  it("renewing adds the next period after the current one; a refund or a void ends a period; an ended period gives nothing", async () => {
    const s = await salon();
    const first = await join(s);
    const second = await join(s);
    let m = await mine(s);
    expect(m.data.map((x) => x.status)).toEqual(["upcoming", "active"]);
    expect(m.data[0]!.startsAt).toBe(m.data[1]!.endsAt);
    expect(m.current!.until).toBe(m.data[0]!.endsAt);

    // Refunding the renewal ends it; voiding the first ends that one, and the client is no longer a member.
    const refund = await call(h, "POST", `/sales/${second.body.id}/refund`, { token: s.token, body: { reason: "Changed their mind" } });
    expect(refund.status).toBe(200);
    expect((await mine(s)).data.map((x) => x.status)).toEqual(["refunded", "active"]);
    expect((await call(h, "POST", `/sales/${first.body.id}/void`, { token: s.token, body: { reason: "Wrong client" } })).status).toBe(200);
    m = await mine(s);
    expect([m.data.map((x) => x.status), m.current]).toEqual([["refunded", "refunded"], null]);
    expect((await quote(s, CUT_AND_SHAMPOO(s))).body.member).toBeNull();

    // A period that has run out shows as ended and gives nothing off.
    await q("INSERT INTO client_memberships (tenant_id, client_id, plan_id, starts_at, current_period_end) VALUES ($1, $2, $3, now() - interval '40 days', now() - interval '9 days')", [
      s.tenantId,
      s.client,
      s.plan,
    ]);
    m = await mine(s);
    expect(m.data.map((x) => x.status)).toContain("ended");
    expect(m.current).toBeNull();
    expect((await quote(s, CUT_AND_SHAMPOO(s))).body.items.map((i: { discount: string }) => i.discount)).toEqual(["0.00", "0.00"]);
    // Two periods can't end before they start (the database holds it).
    await expect(
      q("INSERT INTO client_memberships (tenant_id, client_id, plan_id, starts_at, current_period_end) VALUES ($1, $2, $3, now(), now() - interval '1 day')", [s.tenantId, s.client, s.plan]),
    ).rejects.toThrow(/client_memberships_period/);
  });

  it("a stylist doesn't see clients' memberships; another salon sees none of it", async () => {
    const s = await salon();
    await join(s);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", `/clients/${s.client}/memberships`, { token: stylist.token })).status).toBe(403);
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/membership-plans/${s.plan}` },
      { method: "PATCH", url: `/membership-plans/${s.plan}`, body: { name: "Mine" } },
      { method: "DELETE", url: `/membership-plans/${s.plan}` },
      { method: "GET", url: `/clients/${s.client}/memberships` },
    ]);
    expect((await call(h, "GET", "/membership-plans", { token: outsider.token })).body.data).toEqual([]);
    const other = await salonIn(h);
    const theirs = await call(h, "POST", "/clients", { token: other.token, body: { firstName: "Zed" } });
    const r = await call(h, "POST", "/sales", { token: other.token, body: { clientId: theirs.body.id, items: [{ type: "membership", refId: s.plan }] } });
    expect(refusal(r, "items.0.refId")).toEqual([404, "Membership plan not found"]);
  });
});
