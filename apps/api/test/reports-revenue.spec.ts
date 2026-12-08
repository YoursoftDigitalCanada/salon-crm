// Phase 15 revenue report (PLAN.md §2K "revenue by day/service/staff/branch/payment method", acceptance #11 "Reports
// match the raw sales totals; the Z-report balances the cash drawer"). Revenue (Phase 15 review: wallet top-ups and gift
// cards sold are not revenue) is checked against an independently written raw query, with tips, refunds in full, in
// part and in a later range, a void, a deposit, a part-paid sale, a wallet top-up and a gift card bought and spent, and
// money taken against the register's Z-report; a taxed line refunded in three parts ends at exactly 0 before tax;
// the payment-method view against the register's own Z-report; days in the salon's zone across a clock change; the
// filters; another salon's sales; who may read it; the range limits; the module; and the CSV / XLSX files.
import { localDate } from "@salon/domain";
import ExcelJS from "exceljs";
import { addDays } from "../src/modules/reports/range";
import { at, nextWeekday, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const TZ = "America/Toronto";
const today = () => localDate(Date.now(), TZ);
const c = (v: string | number) => Math.round(Number(v) * 100);
const sumC = <T>(rows: T[], f: (r: T) => string | number) => rows.reduce((x, r) => x + c(f(r)), 0);

async function salon(tz = TZ) {
  const s = await salonIn(h, { timezone: tz });
  if (tz === TZ) {
    const p = await call(h, "POST", "/tax-rates/presets", {
      token: s.token,
      body: { province: "ON" },
    });
    if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  }
  const cl = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Isha" } });
  const shampoo = (
    await q(
      "INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, 'Shampoo', '10') RETURNING id",
      [s.tenantId],
    )
  )[0].id as string;
  const branch = (
    await q("SELECT id FROM branches WHERE tenant_id = $1 AND is_default", [s.tenantId])
  )[0].id as string;
  return { ...s, client: cl.body.id as string, shampoo, branch };
}
type S = Awaited<ReturnType<typeof salon>>;
const sell = async (s: S, body: Record<string, unknown>) => {
  const r = await call(h, "POST", "/sales", { token: s.token, body });
  if (r.status !== 201) throw new Error(`sale: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as {
    id: string;
    total: string;
    status: string;
    items: { id: string; name: string; total: string }[];
  };
};
const ok = async (r: Promise<{ status: number; body: unknown }>) => {
  const x = await r;
  if (x.status !== 200) throw new Error(`${x.status} ${JSON.stringify(x.body)}`);
  return x.body as Record<string, unknown>;
};
const revenue = (s: { token: string }, qs = "") =>
  call(h, "GET", `/reports/revenue${qs ? `?${qs}` : ""}`, { token: s.token });
const cut = (s: S, staff = 0) => ({ type: "service", refId: s.svc.cut, staffId: s.staff[staff] });

/** Every way money moves through a till today, on an open register. */
async function busyDay(s: S) {
  await ok(
    call(h, "POST", "/register-sessions", { token: s.token, body: { openingCash: "100" } }).then(
      (r) => ({ ...r, status: r.status === 201 ? 200 : r.status }),
    ),
  );
  // A cut by Asha with a tip, cash.
  const a = await sell(s, {
    items: [cut(s)],
    tip: "20",
    payments: [{ method: "cash", amount: "585" }],
  });
  // Three bottles and a colour by Bela, a cart discount, by card; then one bottle back.
  const b = await sell(s, {
    items: [
      { type: "product", refId: s.shampoo, qty: 3, staffId: s.staff[0] },
      { type: "service", refId: s.svc.colour, staffId: s.staff[1] },
    ],
    cartDiscount: { type: "fixed", amount: "1" },
    payments: [{ method: "card", amount: "2857.77" }],
  });
  await ok(
    call(h, "POST", `/sales/${b.id}/refund`, {
      token: s.token,
      body: { reason: "Leaked", items: [{ itemId: b.items[0]!.id, qty: 1 }] },
    }),
  );
  // A cut by card, refunded in full.
  const cc = await sell(s, { items: [cut(s, 1)], payments: [{ method: "card", amount: "565" }] });
  await ok(
    call(h, "POST", `/sales/${cc.id}/refund`, { token: s.token, body: { reason: "Unhappy" } }),
  );
  // A cut in cash, voided.
  const d = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
  await ok(
    call(h, "POST", `/sales/${d.id}/void`, { token: s.token, body: { reason: "Wrong client" } }),
  );
  // A wallet top-up and a gift card bought, the gift card spent on a cut.
  const e = await sell(s, {
    clientId: s.client,
    items: [{ type: "wallet", amount: "100" }],
    payments: [{ method: "cash", amount: "100" }],
  });
  const f = await sell(s, {
    items: [{ type: "gift_card", amount: "50" }],
    payments: [{ method: "card", amount: "50" }],
  });
  const code = f.items[0]!.name.replace("Gift card ", "");
  const g = await sell(s, {
    clientId: s.client,
    items: [cut(s)],
    payments: [
      { method: "gift_card", amount: "50", reference: code },
      { method: "cash", amount: "515" },
    ],
  });
  // An open sale (nothing paid) and a part-paid one: not sales yet.
  await sell(s, { items: [cut(s)] });
  await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "100" }] });
  return { a, b, cc, d, e, f, g };
}

/**
 * Revenue of [start, end) worked out from the raw tables, written apart from the report (not through rpt_revenue):
 * the non-credit lines and tips of sales paid in full (or refunded since) by the time they were paid, less the money
 * given back on those lines and tips by the time it was given back. Before tax: each line's total less its tax, less
 * each refunded line's refunds in the range scaled by (total − tax) / total; tips left out.
 */
async function rawRevenue(tenantId: string, start: string, end: string) {
  const [l] = await q(
    `SELECT coalesce(sum(i.total), 0)::text AS lines, coalesce(sum(i.total - i.tax), 0)::text AS ex, count(DISTINCT x.id)::int AS n
       FROM sale_items i JOIN sales x ON x.id = i.sale_id
      WHERE x.tenant_id = $1 AND x.status IN ('paid', 'refunded') AND x.deleted_at IS NULL AND i.deleted_at IS NULL
        AND i.item_type NOT IN ('wallet', 'gift_card') AND x.closed_at >= $2 AND x.closed_at < $3`,
    [tenantId, start, end],
  );
  const [t] = await q(
    `SELECT coalesce(sum(tip_total), 0)::text AS tips, count(*) FILTER (WHERE tip_total <> 0)::int AS n,
            array_remove(array_agg(id) FILTER (WHERE tip_total <> 0), NULL) AS ids
       FROM sales WHERE tenant_id = $1 AND status IN ('paid', 'refunded') AND deleted_at IS NULL AND closed_at >= $2 AND closed_at < $3`,
    [tenantId, start, end],
  );
  const back = await q(
    `SELECT r.sale_item_id, sum(r.amount)::text AS amount, i.total::text AS line_total, i.tax::text AS line_tax
       FROM refunds r JOIN payments p ON p.id = r.payment_id JOIN sales x ON x.id = p.sale_id LEFT JOIN sale_items i ON i.id = r.sale_item_id
      WHERE x.tenant_id = $1 AND x.status IN ('paid', 'refunded') AND x.deleted_at IS NULL AND r.deleted_at IS NULL
        AND (i.id IS NULL OR i.item_type NOT IN ('wallet', 'gift_card')) AND r.created_at >= $2 AND r.created_at < $3
      GROUP BY r.sale_item_id, i.total, i.tax`,
    [tenantId, start, end],
  );
  const backC = back.reduce((a: number, r: { amount: string }) => a + c(r.amount), 0);
  const backEx = back.reduce(
    (
      a: number,
      r: { sale_item_id: string | null; amount: string; line_total: string; line_tax: string },
    ) =>
      a +
      (r.sale_item_id === null
        ? 0
        : c(r.line_total) === 0
          ? c(r.amount)
          : Math.round((c(r.amount) * (c(r.line_total) - c(r.line_tax))) / c(r.line_total))),
    0,
  );
  // Sales with a revenue line or a tip in the range.
  const [n] = await q(
    `SELECT count(DISTINCT x.id)::int AS n FROM sales x
      WHERE x.tenant_id = $1 AND x.status IN ('paid', 'refunded') AND x.deleted_at IS NULL AND x.closed_at >= $2 AND x.closed_at < $3
        AND (x.tip_total <> 0 OR EXISTS (SELECT 1 FROM sale_items i WHERE i.sale_id = x.id AND i.deleted_at IS NULL AND i.item_type NOT IN ('wallet', 'gift_card')))`,
    [tenantId, start, end],
  );
  return {
    revenue: c(l.lines) + c(t.tips) - backC,
    beforeTax: c(l.ex) - backEx,
    tips: c(t.tips),
    refunds: backC,
    sales: n.n as number,
  };
}
const dayBounds = async (day: string) =>
  (
    await q(
      `SELECT ($1::date::timestamp AT TIME ZONE $2)::text AS s, (($1::date + 1)::timestamp AT TIME ZONE $2)::text AS e`,
      [day, TZ],
    )
  )[0] as { s: string; e: string };
const fix = (cents: number) => (cents / 100).toFixed(2);

describe("revenue report", () => {
  it("matches an independent raw query and the Z-report: tips, refunds in full, in part and in a later range, a void, a deposit, part-paid, a top-up, a gift card bought and spent (acceptance #11)", async () => {
    const s = await salon();
    const busy = await busyDay(s);
    // A booking checked out with its paid online deposit (100 online at checkout, the rest by card).
    const TUE = nextWeekday(2);
    const appt = await call(h, "POST", "/appointments", {
      token: s.token,
      body: {
        serviceIds: [s.svc.cut],
        staffId: s.staff[0],
        startsAt: at(TUE, "10:00", "-05:00"),
        clientId: s.client,
      },
    });
    expect(appt.status).toBe(201);
    await q(
      "UPDATE appointments SET deposit_amount = 100, deposit_status = 'paid', deposit_provider = 'stripe', deposit_payment_id = 'pi_fake_rr' WHERE id = $1",
      [appt.body.id],
    );
    const dep = await sell(s, {
      appointmentId: appt.body.id,
      items: [cut(s)],
      payments: [{ method: "card", amount: "465" }],
    });
    expect(dep.status).toBe("paid");
    // Paid today, given back tomorrow (a refund in a later range).
    const late = await sell(s, {
      items: [cut(s, 1)],
      payments: [{ method: "card", amount: "565" }],
    });
    await ok(
      call(h, "POST", `/sales/${late.id}/refund`, {
        token: s.token,
        body: { reason: "Changed mind" },
      }),
    );
    const day = today();
    const next = addDays(day, 1);
    const tomorrow = await dayBounds(next);
    await q(
      "UPDATE refunds SET created_at = $2::timestamptz + interval '1 hour' WHERE payment_id IN (SELECT id FROM payments WHERE sale_id = $1)",
      [late.id, tomorrow.s],
    );

    const d = (await ok(revenue(s, `from=${day}&to=${day}`))) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const b = await dayBounds(day);
    const raw = await rawRevenue(s.tenantId, b.s, b.e);
    // a, b, cc, g, the deposit sale and the late one (the void, the open and the part-paid sale left out; e and f are
    // credit only: no revenue line).
    expect(raw.sales).toBe(6);
    expect(d.totals).toMatchObject({
      sales: raw.sales,
      revenue: fix(raw.revenue),
      revenueBeforeTax: fix(raw.beforeTax),
      tips: fix(raw.tips),
      refunds: fix(raw.refunds),
      credit: { sold: "150.00", refunded: "0.00", net: "150.00" },
      avgSale: fix(Math.round(raw.revenue / raw.sales)),
    });
    // Wallet top-ups and gift cards sold are not revenue: they're shown apart (inRevenue false).
    expect(
      d.byType
        .filter((x: { inRevenue: boolean }) => !x.inRevenue)
        .map((x: { type: string; gross: string }) => [x.type, x.gross]),
    ).toEqual([
      ["gift_card", "50.00"],
      ["wallet", "100.00"],
    ]);
    // Every breakdown adds up to the revenue.
    expect(sumC(d.byDay, (x: { revenue: string }) => x.revenue)).toBe(raw.revenue);
    expect(
      sumC(
        d.byType.filter((x: { inRevenue: boolean }) => x.inRevenue),
        (x: { net: string }) => x.net,
      ),
    ).toBe(raw.revenue);
    expect(sumC(d.byBranch, (x: { revenue: string }) => x.revenue)).toBe(raw.revenue);
    expect(
      sumC(d.byStaff, (x: { revenue: string }) => x.revenue) +
        c(d.totals.tips) -
        c(d.totals.tipRefunds),
    ).toBe(raw.revenue);
    expect(sumC(d.byStaff, (x: { revenueBeforeTax: string }) => x.revenueBeforeTax)).toBe(
      raw.beforeTax,
    );
    // Money taken is the Z-report's: payments less refunds, every way of paying.
    const cur = await ok(call(h, "GET", "/register-sessions/current", { token: s.token }));
    const z = (
      cur.session as {
        report: { methods: { net: string }[]; takenTotal: string; refundedTotal: string };
      }
    ).report;
    expect(d.byMethod).toEqual(z.methods);
    expect(d.totals.taken).toEqual({
      payments: z.takenTotal,
      refunded: z.refundedTotal,
      net: fix(c(z.takenTotal) - c(z.refundedTotal)),
    });
    // And they reconcile: money taken = revenue + credit sold + the part-paid sale's 100 (paid, not yet a sale); the
    // void was taken and given back; the deposit and the gift card spent are both money taken and revenue.
    expect(c(d.totals.taken.net)).toBe(raw.revenue + c("150") + c("100"));
    // Tomorrow: only the late refund, as negative revenue.
    const t = (await ok(revenue(s, `from=${next}&to=${next}`))) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const rawT = await rawRevenue(s.tenantId, tomorrow.s, tomorrow.e);
    expect(rawT).toMatchObject({ sales: 0, refunds: c("565") });
    expect(t.totals).toMatchObject({
      sales: 0,
      revenue: fix(rawT.revenue),
      revenueBeforeTax: fix(rawT.beforeTax),
      refunds: "565.00",
      avgSale: null,
    });
    expect(t.totals.revenue).toBe("-565.00");
    expect(t.totals.revenueBeforeTax).toBe("-500.00");
    // The previous 1-day range had nothing.
    expect(d.previous).toMatchObject({ sales: 0, revenue: "0.00" });
    void busy;
  });

  it("revenue before tax of a taxed line refunded in three parts ends at exactly 0 (running split)", async () => {
    const s = await salon();
    // 3 bottles at 10 + 13% HST = 33.90: refunds of 1, 1 and 1 bottle (11.30 each); 30.00 before tax in all.
    const x = await sell(s, {
      items: [{ type: "product", refId: s.shampoo, qty: 3 }],
      payments: [{ method: "cash", amount: "33.90" }],
    });
    for (let i = 0; i < 3; i++)
      await ok(
        call(h, "POST", `/sales/${x.id}/refund`, {
          token: s.token,
          body: { reason: "Back", items: [{ itemId: x.items[0]!.id, qty: 1 }] },
        }),
      );
    const day = today();
    const d = (await ok(revenue(s, `from=${day}&to=${day}`))) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(d.totals).toMatchObject({ revenue: "0.00", revenueBeforeTax: "0.00", refunds: "33.90" });
    // Each refund's before-tax share, from the view: they add up to the line's 30.00 exactly.
    const parts = await q(
      `SELECT ex_tax::text AS ex FROM rpt_revenue WHERE tenant_id = $1 AND kind = 'line_refund' ORDER BY at, refund_id`,
      [s.tenantId],
    );
    expect(parts.reduce((a: number, r: { ex: string }) => a + c(r.ex), 0)).toBe(-c("30.00"));
  });

  it("the payment-method view is the Z-report's, and the Z-report balances the drawer", async () => {
    const s = await salon();
    await busyDay(s);
    const day = today();
    const r = await revenue(s, `from=${day}&to=${day}`);
    const cur = await ok(call(h, "GET", "/register-sessions/current", { token: s.token }));
    const z = (
      cur.session as { report: { methods: unknown[]; expectedCash: string; openingCash: string } }
    ).report;
    expect(r.body.byMethod).toEqual(z.methods);
    // Taken less given back on the payments: what came in, every way.
    const net = (m: string) =>
      c(r.body.byMethod.find((x: { method: string }) => x.method === m)?.net ?? 0);
    expect(c(z.expectedCash)).toBe(c(z.openingCash) + net("cash"));
    // Cash: 585 + 565 (voided: given back) + 100 + 515 + 100 (part-paid) − 565.
    expect(net("cash")).toBe(c("1300"));
    // Close the drawer with what it should hold: no difference; the report under /reports is that session's.
    const id = (cur.session as { id: string }).id;
    const closed = await ok(
      call(h, "POST", `/register-sessions/${id}/close`, {
        token: s.token,
        body: { closingCash: z.expectedCash },
      }),
    );
    expect((closed.report as { difference: string }).difference).toBe("0.00");
    const zr = await call(h, "GET", `/reports/z-report?sessionId=${id}`, { token: s.token });
    expect(zr.status).toBe(200);
    expect(zr.body).toEqual(closed);
    const list = await call(h, "GET", `/reports/z-report?from=${day}&to=${day}`, {
      token: s.token,
    });
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([id]);
  });

  it("a sale counts on the local day it was paid and a refund on the day it was given back, across the clocks going back", async () => {
    const s = await salon();
    const mk = async (closedAt: string) => {
      const x = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
      await q("UPDATE sales SET closed_at = $2, created_at = $2 WHERE id = $1", [x.id, closedAt]);
      await q("UPDATE payments SET created_at = $2 WHERE sale_id = $1", [x.id, closedAt]);
      return x;
    };
    // Toronto, 2026-11-01: 02:00 EDT becomes 01:00 EST, the day lasts 25 hours.
    const s1 = await mk("2026-11-01T03:59:00Z"); // 31 Oct 23:59 EDT
    await mk("2026-11-01T04:00:00Z"); // 1 Nov 00:00 EDT
    await mk("2026-11-02T04:59:00Z"); // 1 Nov 23:59 EST
    await mk("2026-11-02T05:00:00Z"); // 2 Nov 00:00 EST
    await ok(
      call(h, "POST", `/sales/${s1.id}/refund`, { token: s.token, body: { reason: "Unhappy" } }),
    );
    await q(
      "UPDATE refunds SET created_at = '2026-11-02T05:30:00Z' WHERE payment_id IN (SELECT id FROM payments WHERE sale_id = $1)",
      [s1.id],
    );
    const r = await revenue(s, "from=2026-10-31&to=2026-11-02");
    expect(
      r.body.byDay.map((x: { date: string; sales: number; gross: string; refunds: string }) => [
        x.date,
        x.sales,
        x.gross,
        x.refunds,
      ]),
    ).toEqual([
      ["2026-10-31", 1, "565.00", "0.00"],
      ["2026-11-01", 2, "1130.00", "0.00"],
      ["2026-11-02", 1, "565.00", "565.00"],
    ]);
    const one = await revenue(s, "from=2026-11-01&to=2026-11-01");
    expect(one.body.totals).toMatchObject({ sales: 2, gross: "1130.00", refunds: "0.00" });
    expect(one.body.previous).toMatchObject({
      from: "2026-10-31",
      to: "2026-10-31",
      sales: 1,
      revenue: "565.00",
    });
    // The clocks going forward (8 March 2026, a 23-hour day): 00:30 on the 9th is the 9th.
    await mk("2026-03-09T04:30:00Z"); // 9 Mar 00:30 EDT
    await mk("2026-03-09T03:30:00Z"); // 8 Mar 23:30 EDT
    const spring = await revenue(s, "from=2026-03-08&to=2026-03-09");
    expect(
      spring.body.byDay.map((x: { date: string; sales: number }) => [x.date, x.sales]),
    ).toEqual([
      ["2026-03-08", 1],
      ["2026-03-09", 1],
    ]);
  });

  it("filters by branch and by stylist; the stylist's view leaves the tip out", async () => {
    const s = await salon();
    const b2 = await call(h, "POST", "/branches", {
      token: s.token,
      body: { name: "Uptown", timezone: TZ },
    });
    expect(b2.status).toBe(201);
    await sell(s, {
      items: [cut(s, 0), cut(s, 1)],
      tip: "10",
      payments: [{ method: "cash", amount: "1140" }],
    });
    await sell(s, {
      branchId: b2.body.id,
      items: [cut(s, 1)],
      payments: [{ method: "card", amount: "565" }],
    });
    const day = today();
    const all = (await revenue(s, `from=${day}&to=${day}`)).body;
    expect(all.totals).toMatchObject({ sales: 2, gross: "1705.00" });
    expect(
      all.byBranch.map((x: { name: string; revenue: string }) => [x.name, x.revenue]).sort(),
    ).toEqual(
      [
        [expect.any(String), "1140.00"],
        ["Uptown", "565.00"],
      ].sort(),
    );
    const up = (await revenue(s, `from=${day}&to=${day}&branchId=${b2.body.id}`)).body;
    expect(up.totals).toMatchObject({ sales: 1, gross: "565.00" });
    expect(up.byMethod).toEqual([
      { method: "card", payments: 1, taken: "565.00", refunded: "0.00", net: "565.00" },
    ]);
    const bela = (await revenue(s, `from=${day}&to=${day}&staffId=${s.staff[1]}`)).body;
    expect(bela.totals).toMatchObject({
      sales: 2,
      gross: "1130.00",
      tips: "0.00",
      receipts: null,
      taken: null,
    });
    expect(bela.byMethod).toBeNull();
    expect(bela.byType.map((x: { type: string }) => x.type)).toEqual(["service"]);
    // A branch or stylist of another salon is unknown here.
    const other = await salon();
    expect((await revenue(s, `branchId=${other.branch}`)).status).toBe(404);
    expect((await revenue(s, `staffId=${other.staff[0]}`)).body.error.fields).toEqual({
      staffId: ["Staff member not found"],
    });
  });

  it("another salon's sales never count", async () => {
    const s = await salon();
    const other = await salon();
    await sell(other, { items: [cut(other)], payments: [{ method: "cash", amount: "565" }] });
    await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    const day = today();
    expect((await revenue(s, `from=${day}&to=${day}`)).body.totals).toMatchObject({
      sales: 1,
      gross: "565.00",
    });
    // A salon with nothing sold: zeros, not someone else's.
    const empty = await salon();
    const e = (await revenue(empty, `from=${day}&to=${day}`)).body;
    expect(e.totals).toMatchObject({ sales: 0, gross: "0.00", revenue: "0.00", avgSale: null });
    expect(e.byMethod).toEqual([]);
  });

  it("owners and managers only; ranges are checked; the POS module must be on", async () => {
    const s = await salon();
    expect((await revenue(await joinAs(h, s.token, "manager"))).status).toBe(200);
    for (const role of ["receptionist", "staff"]) {
      const r = await revenue(await joinAs(h, s.token, role));
      expect([role, r.status, r.body.error.code]).toEqual([role, 403, "FORBIDDEN"]);
    }
    // Default: the last 30 days up to today.
    const d = (await revenue(s)).body;
    expect([d.to, d.days, d.byDay.length]).toEqual([today(), 30, 30]);
    expect((await revenue(s, "from=2026-01-01&to=2027-01-01")).status).toBe(200); // 366 days
    const long = await revenue(s, "from=2026-01-01&to=2027-01-02");
    expect([long.status, long.body.error.fields]).toEqual([
      400,
      { to: ["A report covers at most 366 days"] },
    ]);
    const back = await revenue(s, "from=2026-02-01&to=2026-01-01");
    expect([back.status, back.body.error.fields]).toEqual([
      400,
      { from: ["The start date is after the end date"] },
    ]);
    expect((await revenue(s, "from=2026-02-30")).status).toBe(400);
    expect((await revenue(s, "format=pdf")).status).toBe(400);
    await q(
      "UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'pos') WHERE id = $1",
      [s.tenantId],
    );
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const off = await revenue(s);
    expect([off.status, off.body.error.code]).toEqual([403, "MODULE_DISABLED"]);
  });

  it("downloads as CSV (formula-looking text quoted) and XLSX", async () => {
    const s = await salon();
    await q("UPDATE staff SET name = '=HYPERLINK(\"x\")' WHERE id = $1", [s.staff[0]]);
    await sell(s, { items: [cut(s)], tip: "20", payments: [{ method: "cash", amount: "585" }] });
    const x = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await ok(
      call(h, "POST", `/sales/${x.id}/refund`, { token: s.token, body: { reason: "Unhappy" } }),
    );
    const day = today();
    const csv = await call(h, "GET", `/reports/revenue?from=${day}&to=${day}&format=csv`, {
      token: s.token,
    });
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(csv.headers["content-disposition"]).toBe(
      `attachment; filename="revenue-${day}-${day}.csv"`,
    );
    expect(csv.headers["cache-control"]).toBe("private, no-store");
    const text = csv.body as string;
    expect(
      text.startsWith(
        "﻿By day\r\nDate,Sales,Sold (excl. credit),Refunds (excl. credit),Revenue (excl. credit),Revenue before tax (no tips),Money taken (payments - refunds),Target,Targeted stylists' revenue before tax\r\n",
      ),
    ).toBe(true);
    expect(text).toContain(`\r\n${day},2,1150.00,565.00,585.00,500.00,585.00,,\r\n`);
    expect(text).toContain('\r\n"\'=HYPERLINK(""x"")",1130.00,565.00,565.00,500.00\r\n');
    expect(text).not.toContain("\r\n=HYPERLINK");
    const file = await h.app.inject({
      method: "GET",
      url: `/api/v1/reports/revenue?from=${day}&to=${day}&format=xlsx`,
      headers: { authorization: `Bearer ${s.token}` },
    });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      "By day",
      "Totals",
      "By type",
      "By staff",
      "By branch",
      "How clients paid",
    ]);
    const row = wb.getWorksheet("By day")!.getRow(2).values as unknown[];
    expect(row.slice(1)).toEqual([day, 2, 1150, 565, 585, 500, 585]);
    const staff = wb.getWorksheet("By staff")!.getRow(2).values as unknown[];
    expect(staff[1]).toBe('=HYPERLINK("x")');
  });
});
