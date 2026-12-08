// QA edge cases for Phase 15 (Dev A): the reports under /api/v1/reports. Sales are built through the real POS API
// (Phase 8's endpoints) and every revenue figure is checked against the raw rows and the register's Z-report
// (PLAN.md acceptance #11); then cross-salon isolation (API, rpt views, SECURITY DEFINER functions), roles and
// permission overrides, modules switched off, dates and time zones, zero-division metrics and the CSV / XLSX files.
// Each test makes its own salons, so the file runs alongside the other suites.
import { localDate } from "@salon/domain";
import ExcelJS from "exceljs";
import pg from "pg";
import { csvCell, renderExport, safeName } from "../src/modules/reports/export";
import { salonIn } from "./booking-fixtures";
import { expectIsolated, type Probe } from "./isolation";
import { call, type Harness, joinAs, openHarness } from "./support";

jest.setTimeout(240_000);

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const TO = "America/Toronto";
const IN = "Asia/Kolkata";
const todayIn = (tz: string) => localDate(Date.now(), tz);
const c = (v: string | number | null | undefined) => Math.round(Number(v ?? 0) * 100);
const m = (cents: number) => (cents / 100).toFixed(2);
const sumC = <T>(rows: T[], f: (r: T) => string | number | null | undefined) => rows.reduce((x, r) => x + c(f(r)), 0);

/** Every report Dev A owns, with the module that gates it (null: none). */
const REPORTS: Record<string, string | null> = {
  revenue: "pos",
  services: "pos",
  products: "pos",
  staff: "bookings",
  clients: "crm",
  retention: "bookings",
  "no-shows": "bookings",
  leads: "crm",
  campaigns: "notifications",
  csat: null,
  "z-report": "pos",
};
const RANGE_REPORTS = Object.keys(REPORTS);

async function salon(tz = TO, preset = true) {
  const s = await salonIn(h, { timezone: tz });
  if (tz === TO && preset) {
    const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
    if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  }
  const client = async (firstName: string) => {
    const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName } });
    if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.id as string;
  };
  const product = async (name: string, price: string) => (await q("INSERT INTO products (tenant_id, name, sell_price) VALUES ($1, $2, $3) RETURNING id", [s.tenantId, name, price]))[0].id as string;
  const branch = (await q("SELECT id FROM branches WHERE tenant_id = $1 AND is_default", [s.tenantId]))[0].id as string;
  return { ...s, tz, client, product, branch, shampoo: await product("Shampoo", tz === TO ? "10" : "118"), isha: await client("Isha") };
}
type S = Awaited<ReturnType<typeof salon>>;

/** A call that must answer `status` (default 200 / 201 for POST). */
async function must(s: { token: string }, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown, status?: number) {
  const r = await call(h, method, url, { token: s.token, body });
  const want = status ?? (method === "POST" ? 201 : 200);
  if (r.status !== want && !(method === "POST" && status === undefined && r.status === 200)) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
type Sale = { id: string; total: string; status: string; items: { id: string; name: string; total: string; itemType?: string }[] };
const sell = (s: S, body: Record<string, unknown>) => must(s, "POST", "/sales", body) as Promise<Sale>;
const refund = (s: S, id: string, body: Record<string, unknown> = {}) => must(s, "POST", `/sales/${id}/refund`, { reason: "QA", ...body }, 200);
const quote = async (s: S, body: Record<string, unknown>) => (await must(s, "POST", "/sales/quote", body, 200)).total as string;
const get = (s: { token: string }, path: string) => call(h, "GET", path, { token: s.token });
const ok = async (s: { token: string }, path: string) => {
  const r = await get(s, path);
  if (r.status !== 200) throw new Error(`GET ${path}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const cut = (s: S, staff = 0) => ({ type: "service", refId: s.svc.cut, staffId: s.staff[staff] });
/** Move a sale (and its payments) to another instant. */
const dated = async (saleId: string, at: string) => {
  await q("UPDATE sales SET closed_at = CASE WHEN closed_at IS NULL THEN NULL ELSE $2::timestamptz END, created_at = $2 WHERE id = $1", [saleId, at]);
  await q("UPDATE payments SET created_at = $2 WHERE sale_id = $1", [saleId, at]);
};
const offModule = async (s: { tenantId: string }, mod: string) => {
  await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, $2) WHERE id = $1", [s.tenantId, mod]);
  for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
};
const membershipOf = async (email: string) => (await q("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [email]))[0].id as string;
const override = async (owner: { token: string }, email: string, grant: string[], revoke: string[]) =>
  must(owner, "PATCH", `/members/${await membershipOf(email)}`, { permissions: { grant, revoke } }, 200);
const xlsx = async (s: { token: string }, path: string) => {
  const r = await h.app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${s.token}` } });
  if (r.statusCode !== 200) throw new Error(`${path}: ${r.statusCode} ${r.body}`);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.rawPayload as unknown as ArrayBuffer);
  return { wb, headers: r.headers };
};

/**
 * The raw truth for one local day of a salon, straight from the tables (never the rpt_ views), by the coordinator's
 * revenue rule: revenue = lines (not wallet / gift card) and tips of sales paid in full, on the day paid, less money
 * given back on them, on the day given back; credit (wallet top-ups, gift cards sold, less their refunds) apart; money
 * taken = payments less refunds by the day they happened (the Z-report's).
 */
async function rawDay(s: S, day: string, branchId?: string) {
  const br = branchId ? "AND x.branch_id = $4" : "";
  const p = branchId ? [s.tenantId, s.tz, day, branchId] : [s.tenantId, s.tz, day];
  const counted = `x.tenant_id = $1 AND x.deleted_at IS NULL AND x.closed_at IS NOT NULL AND x.status IN ('paid', 'refunded') ${br}`;
  const receipts = (await q(
    `SELECT count(*)::int AS n, coalesce(sum(total), 0)::text AS total, coalesce(sum(tip_total), 0)::text AS tips,
            coalesce(sum(subtotal), 0)::text AS subtotal, coalesce(sum(discount_total), 0)::text AS discounts,
            count(*) FILTER (WHERE x.tip_total <> 0 OR EXISTS (SELECT 1 FROM sale_items i WHERE i.sale_id = x.id AND i.deleted_at IS NULL AND i.item_type::text NOT IN ('wallet', 'gift_card')))::int AS sales
       FROM sales x WHERE ${counted} AND (x.closed_at AT TIME ZONE $2)::date = $3::date`,
    p,
  ))[0];
  const lines = (await q(
    `SELECT i.item_type::text AS type, i.staff_id, coalesce(sum(i.total), 0)::text AS total, coalesce(sum(i.tax), 0)::text AS tax
       FROM sale_items i JOIN sales x ON x.id = i.sale_id
      WHERE ${counted} AND i.deleted_at IS NULL AND (x.closed_at AT TIME ZONE $2)::date = $3::date
      GROUP BY 1, 2`,
    p,
  )) as { type: string; staff_id: string | null; total: string; tax: string }[];
  // Refunds given back that day, each with its before-tax part by the running-total split of its line's refunds.
  const refunds = (await q(
    `SELECT r.amount::text AS amount, i.item_type::text AS type, i.staff_id, i.total::text AS line_total, i.tax::text AS line_tax, r.cum::text AS cum
       FROM (SELECT r.*, sum(r.amount) OVER (PARTITION BY r.sale_item_id ORDER BY r.created_at, r.id) AS cum FROM refunds r WHERE r.deleted_at IS NULL) r
       JOIN payments py ON py.id = r.payment_id JOIN sales x ON x.id = py.sale_id LEFT JOIN sale_items i ON i.id = r.sale_item_id
      WHERE ${counted} AND (r.created_at AT TIME ZONE $2)::date = $3::date`,
    p,
  )) as { amount: string; type: string | null; staff_id: string | null; line_total: string | null; line_tax: string | null; cum: string }[];
  const taken = (await q(
    `SELECT coalesce((SELECT sum(py.amount) FROM payments py JOIN sales x ON x.id = py.sale_id
                       WHERE x.tenant_id = $1 AND py.deleted_at IS NULL ${br} AND (py.created_at AT TIME ZONE $2)::date = $3::date), 0)::text AS paid,
            coalesce((SELECT sum(r.amount) FROM refunds r JOIN payments py ON py.id = r.payment_id JOIN sales x ON x.id = py.sale_id
                       WHERE x.tenant_id = $1 AND r.deleted_at IS NULL ${br} AND (r.created_at AT TIME ZONE $2)::date = $3::date), 0)::text AS back`,
    p,
  ))[0];
  const credit = (t: string | null) => t === "wallet" || t === "gift_card";
  const half = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
  const exTax = (r: (typeof refunds)[number]) => {
    const lt = c(r.line_total);
    if (!lt) return c(r.amount);
    const ex = lt - c(r.line_tax);
    return half((c(r.cum) * ex) / lt) - half(((c(r.cum) - c(r.amount)) * ex) / lt);
  };
  const goods = lines.filter((l) => !credit(l.type));
  const backGoods = refunds.filter((r) => !credit(r.type)); // lines that aren't credit, and the tip (no line)
  const tips = c(receipts.tips);
  const gross = sumC(goods, (l) => l.total) + tips;
  const back = sumC(backGoods, (r) => r.amount);
  return {
    sales: receipts.sales as number,
    receipts: { n: receipts.n as number, total: c(receipts.total), subtotal: c(receipts.subtotal), discounts: c(receipts.discounts) },
    gross,
    refunds: back,
    revenue: gross - back,
    tax: sumC(goods, (l) => l.tax) - backGoods.filter((r) => r.type !== null).reduce((x, r) => x + c(r.amount) - exTax(r), 0),
    tips,
    tipRefunds: sumC(refunds.filter((r) => r.type === null), (r) => r.amount),
    creditSold: sumC(lines.filter((l) => credit(l.type)), (l) => l.total),
    creditBack: sumC(refunds.filter((r) => credit(r.type)), (r) => r.amount),
    allLines: sumC(lines, (l) => l.total),
    byType: (t: string) => sumC(lines.filter((l) => l.type === t), (l) => l.total),
    refundsOfType: (t: string) => sumC(refunds.filter((r) => r.type === t), (r) => r.amount),
    byStaffLines: (id: string | null) => sumC(goods.filter((l) => l.staff_id === id), (l) => l.total),
    refundsOfStaff: (id: string | null) => sumC(backGoods.filter((r) => r.type !== null && r.staff_id === id), (r) => r.amount),
    beforeTax: goods.reduce((x, l) => x + c(l.total) - c(l.tax), 0) - backGoods.filter((r) => r.type !== null).reduce((x, r) => x + exTax(r), 0),
    taken: { paid: c(taken.paid), back: c(taken.back), net: c(taken.paid) - c(taken.back) },
  };
}

/* ====================================================================================================== */

describe("reconciliation with the raw sales and the Z-report (acceptance #11)", () => {
  it("a busy Toronto day: tips, change, split payments, line + cart discounts, a coupon, part and full refunds, a refund of an earlier day's sale, a void, open and part-paid sales, wallet and gift card bought and spent, two branches", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const uptown = await must(s, "POST", "/branches", { name: "Uptown", timezone: TO });
    const session = await must(s, "POST", "/register-sessions", { openingCash: "200" });
    await must(s, "POST", `/register-sessions/${session.id}/cash`, { type: "cash_in", amount: "50", reason: "Float top-up" });
    await must(s, "POST", `/register-sessions/${session.id}/cash`, { type: "cash_out", amount: "20.25", reason: "Milk" });
    await must(s, "POST", "/coupons", { code: "QA10", type: "percent", value: "10" });

    // a: a cut by Asha with a 15 tip, 600 cash handed over (20 change).
    const a = await sell(s, { items: [cut(s)], tip: "15", payments: [{ method: "cash", amount: "600" }] });
    expect(a.total).toBe("580.00");
    // b: Bela's colour 15 % off and two bottles sold by Asha, split card + cash.
    const bBody = { items: [{ type: "service", refId: s.svc.colour, staffId: s.staff[1], discount: { type: "percent", value: "15" } }, { type: "product", refId: s.shampoo, qty: 2, staffId: s.staff[0] }] };
    const bTotal = await quote(s, bBody);
    const b = await sell(s, { ...bBody, payments: [{ method: "card", amount: "1000" }, { method: "cash", amount: m(c(bTotal) - 100_000) }] });
    expect(b.status).toBe("paid");
    // c: a coupon (10 % off) on a cut by Bela and a bottle, UPI.
    const cBody = { items: [cut(s, 1), { type: "product", refId: s.shampoo }], couponCode: "qa10" };
    await sell(s, { ...cBody, payments: [{ method: "upi", amount: await quote(s, cBody) }] });
    // d: a 5.55 cart discount on a cut, card.
    const dBody = { items: [cut(s)], cartDiscount: { type: "fixed", amount: "5.55" } };
    await sell(s, { ...dBody, payments: [{ method: "card", amount: await quote(s, dBody) }] });
    // e: cut + 3 bottles + 10 tip by card; one bottle and the tip given back, then a second bottle (pieces).
    const eBody = { items: [cut(s, 1), { type: "product", refId: s.shampoo, qty: 3 }], tip: "10" };
    const e = await sell(s, { ...eBody, payments: [{ method: "card", amount: await quote(s, eBody) }] });
    await refund(s, e.id, { items: [{ itemId: e.items[1]!.id, qty: 1 }], tip: true });
    await refund(s, e.id, { items: [{ itemId: e.items[1]!.id, qty: 1 }] });
    // f: a cut refunded in full.
    const f = await sell(s, { items: [cut(s)], payments: [{ method: "card", amount: "565" }] });
    await refund(s, f.id);
    // g: a cut voided.
    const g = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await must(s, "POST", `/sales/${g.id}/void`, { reason: "Wrong" }, 200);
    // h: a sale two days ago, refunded today.
    const hh = await sell(s, { items: [cut(s, 1)], payments: [{ method: "card", amount: "565" }] });
    await dated(hh.id, new Date(Date.now() - 2 * 86_400_000).toISOString());
    await refund(s, hh.id);
    // i / j: 600 on Isha's wallet (cash), then a cut paid from it.
    await sell(s, { clientId: s.isha, items: [{ type: "wallet", amount: "600" }], payments: [{ method: "cash", amount: "600" }] });
    await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "wallet", amount: "565" }] });
    // k / l: a 100 gift card (card), spent on a cut with cash for the rest; a second 40 gift card refunded.
    const k = await sell(s, { items: [{ type: "gift_card", amount: "100" }], payments: [{ method: "card", amount: "100" }] });
    const code = k.items[0]!.name.replace("Gift card ", "");
    await sell(s, { items: [cut(s)], payments: [{ method: "gift_card", amount: "100", reference: code }, { method: "cash", amount: "465" }] });
    const k2 = await sell(s, { items: [{ type: "gift_card", amount: "40" }], payments: [{ method: "cash", amount: "40" }] });
    await refund(s, k2.id);
    // m: open; n: part-paid (100 cash); o: part-paid then paid in full by card.
    await sell(s, { items: [cut(s)] });
    await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "100" }] });
    const o = await sell(s, { items: [cut(s, 1)], payments: [{ method: "cash", amount: "50" }] });
    await must(s, "POST", `/sales/${o.id}/payments`, { payments: [{ method: "card", amount: "515" }] }, 200);
    // p: Uptown.
    const p = await sell(s, { branchId: uptown.id, items: [cut(s)], payments: [{ method: "card", amount: "565" }] });

    const raw = await rawDay(s, day);
    // The raw rows' own sanity: a receipt is its lines plus its tip (every discount and the coupon inside the lines).
    expect(raw.allLines + raw.tips).toBe(raw.receipts.total);
    expect(raw.receipts.n).toBe(13); // a b c d e f i j k l k2 o p (not g void, h another day, m n open)
    expect(raw.sales).toBe(10); // without the credit-only sales i, k, k2

    const r = await ok(s, `/reports/revenue?from=${day}&to=${day}`);
    expect(r.totals).toMatchObject({
      sales: raw.sales,
      gross: m(raw.gross),
      refunds: m(raw.refunds),
      revenue: m(raw.revenue),
      tips: m(raw.tips),
      tipRefunds: m(raw.tipRefunds),
      revenueBeforeTax: m(raw.beforeTax),
      tax: m(raw.tax),
      avgSale: m(Math.round(raw.revenue / raw.sales)),
      credit: { sold: m(raw.creditSold), refunded: m(raw.creditBack), net: m(raw.creditSold - raw.creditBack) },
      taken: { payments: m(raw.taken.paid), refunded: m(raw.taken.back), net: m(raw.taken.net) },
      receipts: { total: m(raw.receipts.total), subtotal: m(raw.receipts.subtotal), discounts: m(raw.receipts.discounts) },
    });
    expect(r.totals.credit).toEqual({ sold: "740.00", refunded: "40.00", net: "700.00" });
    expect(r.totals.tipRefunds).toBe("10.00");
    // Revenue + credit = receipts − every refund on counted sales; money taken also holds the part-paid sale's 100.
    expect(c(r.totals.revenue) + c(r.totals.credit.net)).toBe(raw.receipts.total - raw.refunds - raw.creditBack);
    expect(c(r.totals.taken.net)).toBe(c(r.totals.revenue) + c(r.totals.credit.net) + 100_00);
    expect(sumC(r.byMethod, (x: { net: string }) => x.net)).toBe(c(r.totals.taken.net));
    // By day, by type, by stylist (+ tips less tips given back), by branch: each adds up to the revenue.
    expect(r.byDay).toHaveLength(1);
    expect(r.byDay[0]).toMatchObject({ sales: raw.sales, gross: m(raw.gross), refunds: m(raw.refunds), revenue: m(raw.revenue), revenueBeforeTax: m(raw.beforeTax), taken: m(raw.taken.net) });
    const inRev = r.byType.filter((x: { inRevenue: boolean }) => x.inRevenue);
    expect(sumC(inRev, (x: { net: string }) => x.net)).toBe(raw.revenue);
    for (const t of ["service", "product", "wallet", "gift_card"]) {
      const row = r.byType.find((x: { type: string }) => x.type === t);
      expect([t, row?.gross, row?.refunds, row?.inRevenue]).toEqual([t, m(raw.byType(t)), m(raw.refundsOfType(t)), t === "service" || t === "product"]);
    }
    expect(r.byType.find((x: { type: string }) => x.type === "tip")).toMatchObject({ gross: m(raw.tips), refunds: m(raw.tipRefunds) });
    expect(sumC(r.byStaff, (x: { revenue: string }) => x.revenue) + raw.tips - raw.tipRefunds).toBe(raw.revenue);
    for (const id of [s.staff[0]!, s.staff[1]!, null]) {
      const row = r.byStaff.find((x: { staffId: string | null }) => x.staffId === id);
      expect([id, row?.gross ?? "0.00", row?.refunds ?? "0.00"]).toEqual([id, m(raw.byStaffLines(id)), m(raw.refundsOfStaff(id))]);
    }
    expect(sumC(r.byBranch, (x: { revenue: string }) => x.revenue)).toBe(raw.revenue);
    expect(r.byBranch.find((x: { branchId: string }) => x.branchId === uptown.id)).toMatchObject({ sales: 1, gross: p.total, revenue: p.total });

    // Each branch's own report is its row of byBranch; the branches together are the salon.
    let branchRev = 0;
    for (const b of [s.branch, uptown.id as string]) {
      const rb = await ok(s, `/reports/revenue?from=${day}&to=${day}&branchId=${b}`);
      const rawB = await rawDay(s, day, b);
      expect([b, rb.totals.revenue, rb.totals.refunds, rb.totals.sales, rb.totals.taken.net]).toEqual([b, m(rawB.revenue), m(rawB.refunds), rawB.sales, m(rawB.taken.net)]);
      expect(rb.totals.revenue).toBe(r.byBranch.find((x: { branchId: string }) => x.branchId === b).revenue);
      branchRev += c(rb.totals.revenue);
    }
    expect(branchRev).toBe(c(r.totals.revenue));

    // Each stylist's own report is their row of byStaff; services + products and the staff report agree.
    for (const id of s.staff) {
      const rs = await ok(s, `/reports/revenue?from=${day}&to=${day}&staffId=${id}`);
      expect([id, rs.totals.gross, rs.totals.refunds, rs.totals.taken]).toEqual([id, m(raw.byStaffLines(id!)), m(raw.refundsOfStaff(id!)), null]);
    }
    const sv = await ok(s, `/reports/services?from=${day}&to=${day}`);
    expect([sv.totals.gross, sv.totals.refunds]).toEqual([m(raw.byType("service")), m(raw.refundsOfType("service"))]);
    const pr = await ok(s, `/reports/products?from=${day}&to=${day}`);
    expect([pr.totals.gross, pr.totals.refunds]).toEqual([m(raw.byType("product")), m(raw.refundsOfType("product"))]);
    expect(c(sv.totals.netBeforeTax) + c(pr.totals.netBeforeTax)).toBe(c(r.totals.revenueBeforeTax));
    expect(c(sv.totals.net) + c(pr.totals.net) + raw.tips - raw.tipRefunds).toBe(c(r.totals.revenue));
    const st = await ok(s, `/reports/staff?from=${day}&to=${day}`);
    for (const id of s.staff) {
      const a1 = st.data.find((x: { staffId: string }) => x.staffId === id);
      const b1 = r.byStaff.find((x: { staffId: string }) => x.staffId === id);
      expect([id, a1.net ?? a1.revenue, a1.netBeforeTax ?? a1.revenueBeforeTax]).toEqual([id, b1.revenue, b1.revenueBeforeTax]);
    }

    // The default branch's payment view is its register's Z-report, and the drawer balances.
    const rb = await ok(s, `/reports/revenue?from=${day}&to=${day}&branchId=${s.branch}`);
    const cur = await ok(s, "/register-sessions/current");
    const z = cur.session.report;
    expect(rb.byMethod).toEqual(z.methods);
    expect(rb.totals.taken).toEqual({ payments: z.takenTotal, refunded: z.refundedTotal, net: m(c(z.takenTotal) - c(z.refundedTotal)) });
    const cashNet = c(z.methods.find((x: { method: string }) => x.method === "cash")?.net);
    expect(c(z.expectedCash)).toBe(200_00 + cashNet + 50_00 - 20_25);
    const closed = await must(s, "POST", `/register-sessions/${session.id}/close`, { closingCash: z.expectedCash }, 200);
    expect(closed.report.difference).toBe("0.00");
    expect(await ok(s, `/reports/z-report?sessionId=${session.id}`)).toEqual(closed);
    // A closed Z-report is frozen: what /reports says stays what the drawer said, even after more sales.
    await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    expect((await ok(s, `/reports/z-report?sessionId=${session.id}`)).report).toEqual(closed.report);
  });

  it("the earlier day's sale and today's refund of it fall on their own days; a refund-only day is negative", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const x = await sell(s, { items: [cut(s)], tip: "5", payments: [{ method: "card", amount: "570" }] });
    const twoAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await dated(x.id, twoAgo);
    await refund(s, x.id, { items: [{ itemId: x.items[0]!.id, qty: 1 }] });
    const saleDay = localDate(new Date(twoAgo).getTime(), TO);
    const r = await ok(s, `/reports/revenue?from=${saleDay}&to=${day}`);
    const first = r.byDay.find((d: { date: string }) => d.date === saleDay);
    const last = r.byDay.find((d: { date: string }) => d.date === day);
    expect(first).toMatchObject({ sales: 1, gross: "570.00", refunds: "0.00", revenue: "570.00", revenueBeforeTax: "500.00", taken: "570.00" });
    expect(last).toMatchObject({ sales: 0, gross: "0.00", refunds: "565.00", revenue: "-565.00", revenueBeforeTax: "-500.00", taken: "-565.00" });
    expect(r.totals).toMatchObject({ sales: 1, gross: "570.00", refunds: "565.00", revenue: "5.00", revenueBeforeTax: "0.00" });
    const only = await ok(s, `/reports/revenue?from=${day}&to=${day}`);
    expect(only.totals).toMatchObject({ sales: 0, gross: "0.00", refunds: "565.00", revenue: "-565.00", avgSale: null });
    expect(only.byStaff).toEqual([expect.objectContaining({ staffId: s.staff[0], gross: "0.00", refunds: "565.00", revenue: "-565.00" })]);
    const sv = await ok(s, `/reports/services?from=${day}&to=${day}`);
    expect(sv.data).toEqual([expect.objectContaining({ name: "Cut", qty: 0, refundedQty: 1, gross: "0.00", refunds: "565.00", net: "-565.00", netBeforeTax: "-500.00" })]);
    // CSV: a negative amount is a plain number, never guarded as if it were a formula, in every sheet (Totals too).
    const csv = (await get(s, `/reports/revenue?from=${day}&to=${day}&format=csv`)).body as string;
    expect(csv).toMatch(new RegExp(`\\r\\n${day},0,0\\.00,565\\.00,-565\\.00,-500\\.00`));
    expect(csv).not.toContain("'-565.00");
    expect(csv).not.toContain("'-500.00");
    // XLSX: the totals sheet's money is numbers, as every other money cell.
    const { wb } = await xlsx(s, `/reports/revenue?from=${day}&to=${day}&format=xlsx`);
    const totals = wb.worksheets.find((w) => /total/i.test(w.name))!;
    const value = (label: RegExp) => {
      let v: unknown;
      totals.eachRow((row) => {
        if (label.test(String(row.getCell(1).value))) v = row.getCell(2).value;
      });
      return v;
    };
    expect([value(/^Revenue \(excl/), value(/^Refunds \(excl/)]).toEqual([-565, 565]);
  });

  it("refunding a line in pieces ends at exactly its before-tax amount (running-total split), across days", async () => {
    const s = await salon();
    const day = todayIn(TO);
    // 7 bottles at 10 + 13 % = 79.10; given back one at a time over two days: 7 × 11.30.
    const x = await sell(s, { items: [{ type: "product", refId: s.shampoo, qty: 7, unitPrice: "9.99" }], payments: [{ method: "card", amount: await quote(s, { items: [{ type: "product", refId: s.shampoo, qty: 7, unitPrice: "9.99" }] }) }] });
    const ago = new Date(Date.now() - 86_400_000).toISOString();
    await dated(x.id, ago);
    for (let i = 0; i < 7; i++) {
      await refund(s, x.id, { items: [{ itemId: x.items[0]!.id, qty: 1 }] });
      if (i < 3) await q("UPDATE refunds SET created_at = $2 WHERE id = (SELECT r.id FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE p.sale_id = $1 ORDER BY r.created_at DESC LIMIT 1)", [x.id, new Date(Date.parse(ago) + (i + 1) * 60_000).toISOString()]);
    }
    const line = (await q("SELECT total::text AS total, tax::text AS tax FROM sale_items WHERE id = $1", [x.items[0]!.id]))[0];
    const r = await ok(s, `/reports/revenue?from=${localDate(Date.parse(ago), TO)}&to=${day}`);
    expect(r.totals).toMatchObject({ revenue: "0.00", revenueBeforeTax: "0.00", tax: "0.00" });
    expect(c(r.byDay[0].revenueBeforeTax) + c(r.byDay[1].revenueBeforeTax)).toBe(0);
    expect(c(r.byDay[0].gross)).toBe(c(line.total));
    const pr = await ok(s, `/reports/products?from=${localDate(Date.parse(ago), TO)}&to=${day}`);
    expect(pr.data[0]).toMatchObject({ qty: 7, refundedQty: 7, net: "0.00", netBeforeTax: "0.00" });
    // Today's part alone is exactly the raw running split.
    const raw = await rawDay(s, day);
    expect((await ok(s, `/reports/revenue?from=${day}&to=${day}`)).totals.revenueBeforeTax).toBe(m(raw.beforeTax));
  });

  it("a Z-report of a day of paid sales only: its sales totals are the revenue report's receipts, its takings the money taken", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const session = await must(s, "POST", "/register-sessions", { openingCash: "0" });
    await sell(s, { items: [cut(s), { type: "product", refId: s.shampoo, qty: 2 }], tip: "3.33", cartDiscount: { type: "percent", value: "7.5" }, payments: [{ method: "cash", amount: "1000" }] });
    const bBody = { items: [{ type: "service", refId: s.svc.colour, staffId: s.staff[1] }] };
    await sell(s, { ...bBody, payments: [{ method: "card", amount: "0.01" }, { method: "upi", amount: m(c(await quote(s, bBody)) - 1) }] });
    const z = (await ok(s, `/reports/z-report?sessionId=${session.id}`)).report;
    const r = await ok(s, `/reports/revenue?from=${day}&to=${day}`);
    expect({ count: z.sales.count, total: z.sales.total, tips: z.sales.tips, discounts: z.sales.discounts, subtotal: z.sales.subtotal }).toEqual({
      count: r.totals.sales,
      total: r.totals.receipts.total,
      tips: r.totals.tips,
      discounts: r.totals.receipts.discounts,
      subtotal: r.totals.receipts.subtotal,
    });
    expect(z.sales.total).toBe(r.totals.revenue); // no credit, no refunds: the same
    expect(z.sales.tax).toBe(r.totals.tax);
    expect(z.takenTotal).toBe(r.totals.taken.payments);
    expect(r.byMethod).toEqual(z.methods);
    // The list of sessions of the range is this one, with the same report (an open session's "to" is now).
    const list = await ok(s, `/reports/z-report?from=${day}&to=${day}`);
    expect(list.data.map((x: { id: string; report: { to: string } }) => [x.id, { ...x.report, to: null }])).toEqual([[session.id, { ...z, to: null }]]);
  });

  it("India: GST inside the price (CGST + SGST and IGST), a part refund, before-tax figures match the raw lines", async () => {
    const s = await salon(IN);
    const day = todayIn(IN);
    await q("UPDATE branches SET region = 'MH' WHERE tenant_id = $1", [s.tenantId]);
    const a = await sell(s, { items: [cut(s), { type: "product", refId: s.shampoo, qty: 3, staffId: s.staff[1] }], tip: "50", payments: [{ method: "upi", amount: "904" }] });
    expect(a.status).toBe("paid");
    await refund(s, a.id, { items: [{ itemId: a.items[1]!.id, qty: 1 }] });
    await sell(s, { items: [cut(s, 1)], placeOfSupply: "KA", payments: [{ method: "cash", amount: "500" }] });
    await sell(s, { items: [{ type: "service", refId: s.svc.colour, staffId: s.staff[0], discount: { type: "fixed", amount: "33.33" } }], payments: [{ method: "card", amount: "1966.67" }] });
    const raw = await rawDay(s, day);
    expect(raw.allLines + raw.tips).toBe(raw.receipts.total);
    const r = await ok(s, `/reports/revenue?from=${day}&to=${day}`);
    expect(r).toMatchObject({ timezone: IN, currency: "INR" });
    expect(r.totals).toMatchObject({ sales: 3, gross: m(raw.gross), tax: m(raw.tax), tips: "50.00", refunds: m(raw.refunds), revenue: m(raw.revenue), revenueBeforeTax: m(raw.beforeTax) });
    expect(raw.tax).toBeGreaterThan(0);
    const sv = await ok(s, `/reports/services?from=${day}&to=${day}`);
    const pr = await ok(s, `/reports/products?from=${day}&to=${day}`);
    expect(c(sv.totals.netBeforeTax) + c(pr.totals.netBeforeTax)).toBe(raw.beforeTax);
    expect(sumC(r.byMethod, (x: { net: string }) => x.net)).toBe(raw.taken.net);
    expect(raw.taken.net).toBe(raw.revenue);
  });

  it("many small amounts add up to the cent (no float drift): 0.10, 0.20 and 0.07 × 3, 150 sales", async () => {
    const s = await salon(TO, false);
    const day = todayIn(TO);
    const ten = await s.product("Pin", "0.10");
    const twenty = await s.product("Clip", "0.20");
    const seven = await s.product("Band", "0.07");
    let want = 0;
    for (let i = 0; i < 150; i++) {
      const item = i % 3 === 0 ? { type: "product", refId: ten } : i % 3 === 1 ? { type: "product", refId: twenty } : { type: "product", refId: seven, qty: 3 };
      const t = await quote(s, { items: [item] });
      await sell(s, { items: [item], payments: [{ method: i % 2 ? "cash" : "card", amount: t }] });
      want += c(t);
    }
    const raw = await rawDay(s, day);
    expect(raw.gross).toBe(want);
    const r = await ok(s, `/reports/revenue?from=${day}&to=${day}`);
    expect(r.totals).toMatchObject({ sales: 150, gross: m(want), revenue: m(want), revenueBeforeTax: m(raw.beforeTax), taken: { net: m(want) } });
    expect(sumC(r.byMethod, (x: { net: string }) => x.net)).toBe(want);
    const pr = await ok(s, `/reports/products?from=${day}&to=${day}`);
    expect(pr.totals.gross).toBe(m(want));
    expect(pr.data.map((x: { name: string; qty: number }) => [x.name, x.qty]).sort()).toEqual([
      ["Band", 150],
      ["Clip", 50],
      ["Pin", 50],
    ]);
    expect(pr.data.reduce((x: number, d: { share: number }) => x + d.share, 0)).toBeCloseTo(1, 3);
  });
});

/* ====================================================================================================== */

describe("cross-salon isolation", () => {
  it("another salon's branch, stylist, register session or stylist targets are 404 on every report", async () => {
    const s = await salon();
    const other = await salon();
    const session = await must(other, "POST", "/register-sessions", { openingCash: "10" });
    const day = todayIn(TO);
    const probes: Probe[] = [];
    for (const p of RANGE_REPORTS) {
      probes.push({ method: "GET", url: `/reports/${p}?from=${day}&to=${day}&branchId=${other.branch}` });
      probes.push({ method: "GET", url: `/reports/${p}?branchId=${other.branch}&format=csv` });
      if (p !== "z-report") probes.push({ method: "GET", url: `/reports/${p}?staffId=${other.staff[0]}` });
      if (p !== "z-report") probes.push({ method: "GET", url: `/reports/${p}?branchId=${s.branch}&staffId=${other.staff[1]}&format=xlsx` });
    }
    probes.push({ method: "GET", url: `/reports/z-report?sessionId=${session.id}` });
    probes.push({ method: "GET", url: `/reports/z-report?sessionId=${session.id}&format=csv` });
    probes.push({ method: "PUT", url: "/reports/staff/targets", body: { targets: [{ staffId: other.staff[0], monthlyTarget: "1" }] } });
    await expectIsolated(h, s.token, probes);
    // A list with one of ours and one of theirs changes nothing.
    const mixed = await call(h, "PUT", "/reports/staff/targets", { token: s.token, body: { targets: [{ staffId: s.staff[0], monthlyTarget: "123" }, { staffId: other.staff[0], monthlyTarget: "1" }] } });
    expect([mixed.status, mixed.body.error.fields]).toEqual([404, { "targets.1.staffId": ["Staff member not found"] }]);
    expect((await q("SELECT monthly_target FROM staff WHERE id = ANY($1)", [[s.staff[0], other.staff[0]]])).map((x) => x.monthly_target)).toEqual([null, null]);
  });

  it("a busy salon's sales, clients, reviews, leads, campaigns and no-shows never show in another salon's reports or files", async () => {
    const busy = await salon();
    const quiet = await salon();
    const day = todayIn(TO);
    await sell(busy, { clientId: busy.isha, items: [cut(busy)], tip: "7", payments: [{ method: "cash", amount: "572" }] });
    const camp = (await q("INSERT INTO campaigns (tenant_id, name, channel, body, status) VALUES ($1, 'Secret promo', 'email', 'x', 'sent') RETURNING id", [busy.tenantId]))[0].id;
    await q("INSERT INTO campaign_recipients (tenant_id, campaign_id, client_id, status, sent_at) VALUES ($1, $2, $3, 'sent', now())", [busy.tenantId, camp, busy.isha]);
    await q("INSERT INTO reviews (tenant_id, rating, staff_id) VALUES ($1, 5, $2)", [busy.tenantId, busy.staff[0]]);
    await q("INSERT INTO leads (tenant_id, name) VALUES ($1, 'Secret lead')", [busy.tenantId]);
    await q("UPDATE clients SET first_name = 'SecretIsha' WHERE id = $1", [busy.isha]);
    await q("UPDATE staff SET name = 'SecretAsha' WHERE id = $1", [busy.staff[0]]);
    await q("SELECT app_rpt_refresh()");
    for (const p of RANGE_REPORTS) {
      for (const fmt of ["json", "csv"]) {
        const r = await get(quiet, `/reports/${p}?from=${day}&to=${day}&format=${fmt}`);
        expect([p, fmt, r.status]).toEqual([p, fmt, 200]);
        const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
        for (const secret of ["Secret", busy.tenantId, busy.isha, busy.staff[0], busy.branch, camp]) expect([p, fmt, text.includes(secret)]).toEqual([p, fmt, false]);
      }
    }
    const { wb } = await xlsx(quiet, `/reports/clients?from=${day}&to=${day}&format=xlsx`);
    const cells: string[] = [];
    wb.eachSheet((ws) => ws.eachRow((row) => cells.push(JSON.stringify(row.values))));
    expect(cells.join("").includes("Secret")).toBe(false);
  });

  it("the rpt and report views read as app_user give only the salon set in the session, nothing without one", async () => {
    const a = await salon();
    const b = await salon();
    for (const s of [a, b]) {
      const x = await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
      await refund(s, x.id, { items: [{ itemId: x.items[0]!.id, qty: 1 }] });
      await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    }
    const views = (await q(
      `SELECT c.relname AS name, coalesce(array_to_string(c.reloptions, ','), '') AS opts FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'v' AND (c.relname LIKE 'rpt\\_%' OR c.relname LIKE 'report\\_%') ORDER BY 1`,
    )) as { name: string; opts: string }[];
    expect(views.map((v) => v.name)).toEqual(expect.arrayContaining(["rpt_refunds", "rpt_sale_lines", "rpt_sales"]));
    for (const v of views) expect([v.name, v.opts]).toEqual([v.name, expect.stringContaining("security_invoker=true")]);
    const app = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    try {
      for (const v of views) {
        const cols = (await q("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [v.name])).map((x) => x.column_name);
        if (!cols.includes("tenant_id")) continue;
        expect([v.name, (await app.query(`SELECT count(*)::int AS n FROM ${v.name}`)).rows[0].n]).toEqual([v.name, 0]);
        await app.query("BEGIN");
        await app.query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
        const seen = (await app.query(`SELECT DISTINCT tenant_id::text AS t FROM ${v.name}`)).rows.map((x: { t: string }) => x.t);
        const theirs = (await app.query(`SELECT count(*)::int AS n FROM ${v.name} WHERE tenant_id = $1`, [b.tenantId])).rows[0].n;
        await app.query("COMMIT");
        expect([v.name, seen.filter((t: string) => t !== a.tenantId), theirs]).toEqual([v.name, [], 0]);
      }
      // As the owner role (no RLS) both salons have rows in the sales views, so the zeros above are RLS at work.
      expect((await q("SELECT count(DISTINCT tenant_id)::int AS n FROM rpt_refunds WHERE tenant_id = ANY($1)", [[a.tenantId, b.tenantId]]))[0].n).toBe(2);
    } finally {
      await app.end();
    }
  });

  it("the materialised view and the rpt schema are closed to app_user; app_rpt_client_visits() returns only the session's salon", async () => {
    const a = await salon();
    const b = await salon();
    for (const s of [a, b]) await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await q("SELECT app_rpt_refresh()");
    const app = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    try {
      for (const sql of [
        "SELECT * FROM rpt.client_visits",
        "SELECT * FROM rpt.refreshes",
        "REFRESH MATERIALIZED VIEW rpt.client_visits",
        "UPDATE rpt.refreshes SET refreshed_at = now()",
        "CREATE TABLE rpt.qa_probe (x int)",
      ])
        await expect(app.query(sql)).rejects.toThrow(/permission denied|must be owner/);
      expect((await app.query("SELECT has_schema_privilege('rpt', 'USAGE') AS u")).rows[0].u).toBe(false);
      // No salon in the session: nothing. A salon that doesn't exist: nothing. Each salon: its own client only.
      expect((await app.query("SELECT count(*)::int AS n FROM app_rpt_client_visits()")).rows[0].n).toBe(0);
      const as = async (tenant: string) => {
        await app.query("BEGIN");
        await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
        const rows = (await app.query("SELECT client_id::text AS id FROM app_rpt_client_visits()")).rows.map((x: { id: string }) => x.id);
        await app.query("COMMIT");
        return rows;
      };
      expect(await as("00000000-0000-4000-8000-000000000000")).toEqual([]);
      expect(await as(a.tenantId)).toEqual([a.isha]);
      expect(await as(b.tenantId)).toEqual([b.isha]);
      // Every SECURITY DEFINER report function is owned by app_admin and pins its search_path.
      const fns = (await q(
        `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner, array_to_string(p.proconfig, ',') AS cfg FROM pg_proc p
          WHERE p.proname LIKE 'app\\_rpt\\_%' AND p.prosecdef ORDER BY 1`,
      )) as { name: string; owner: string; cfg: string }[];
      expect(fns.map((f) => f.name)).toEqual(expect.arrayContaining(["app_rpt_client_visits", "app_rpt_rebuild_client_stats", "app_rpt_refresh", "app_rpt_refreshed_at", "app_rpt_tenants"]));
      for (const f of fns) expect([f.name, f.owner, f.cfg]).toEqual([f.name, "app_admin", expect.stringContaining("search_path=")]);
    } finally {
      await app.end();
    }
  });

  it("app_rpt_rebuild_client_stats() refuses any salon but the session's own (another salon, or none)", async () => {
    const a = await salon();
    const b = await salon();
    await sell(b, { clientId: b.isha, items: [cut(b)], payments: [{ method: "cash", amount: "565" }] });
    await q("UPDATE clients SET visits_count = 42, total_spent = 1 WHERE id = $1", [b.isha]);
    const app = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    try {
      await expect(app.query("SELECT app_rpt_rebuild_client_stats($1::uuid) AS n", [b.tenantId])).rejects.toThrow(/only the current salon/);
      await app.query("BEGIN");
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [a.tenantId]);
      await expect(app.query("SELECT app_rpt_rebuild_client_stats($1::uuid) AS n", [b.tenantId])).rejects.toThrow(/only the current salon/);
      await app.query("ROLLBACK");
      await app.query("BEGIN");
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [b.tenantId]);
      expect((await app.query("SELECT app_rpt_rebuild_client_stats($1::uuid) AS n", [b.tenantId])).rows[0].n).toBe(1);
      await app.query("COMMIT");
    } finally {
      await app.end();
    }
    expect((await q("SELECT visits_count FROM clients WHERE id = $1", [b.isha]))[0].visits_count).toBe(1);
  });

  it("app_rpt_tenants() is an id-only lookup (every live salon's id, nothing else) for the worker's login only (Phase 17: app_user, the API's login, is refused)", async () => {
    const a = await salon();
    const b = await salon();
    await q("UPDATE tenants SET deleted_at = now() WHERE id = $1", [b.tenantId]);
    const app = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    try {
      await expect(app.query("SELECT * FROM app_rpt_tenants()")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.end();
    }
    const worker = new pg.Client({ connectionString: process.env.TEST_WORKER_URL });
    await worker.connect();
    try {
      const r = await worker.query("SELECT * FROM app_rpt_tenants()");
      expect(r.fields.map((f: { name: string }) => f.name)).toEqual(["tenant_id"]);
      const ids = r.rows.map((x: { tenant_id: string }) => x.tenant_id);
      expect([ids.includes(a.tenantId), ids.includes(b.tenantId)]).toEqual([true, false]);
    } finally {
      await worker.end();
    }
  });

});

/* ====================================================================================================== */

describe("roles and permission overrides", () => {
  it("each role on each report; overrides grant and revoke reports.all / reports.own", async () => {
    const s = await salon();
    const period = todayIn(TO).slice(0, 7);
    const mgr = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");
    const sty = await joinAs(h, s.token, "staff");
    const status = async (who: { token: string }, p: string) => (await get(who, p === "commissions" ? `/reports/commissions?period=${period}` : `/reports/${p}`)).status;
    const all = [...RANGE_REPORTS, "commissions"];
    for (const p of all) {
      expect([p, await status(s, p), await status(mgr, p), await status(desk, p)]).toEqual([p, 200, 200, 403]);
      expect([p, "staff", await status(sty, p)]).toEqual([p, "staff", p === "commissions" ? 200 : 403]);
    }
    // Front desk granted reports.all: every report; a manager without it: none, except their own (empty) commissions
    // (managers also hold reports.own); without both: no commissions either.
    await override(s, desk.email, ["reports.all"], []);
    await override(s, mgr.email, [], ["reports.all"]);
    for (const p of RANGE_REPORTS) expect([p, await status(desk, p), await status(mgr, p)]).toEqual([p, 200, 403]);
    expect(await status(desk, "commissions")).toBe(200);
    expect((await ok(mgr, `/reports/commissions?period=${period}`)).data).toEqual([]);
    await override(s, mgr.email, [], ["reports.all", "reports.own"]);
    expect(await status(mgr, "commissions")).toBe(403);
    // A stylist without reports.own: no commission report; with reports.all: everyone's.
    await override(s, sty.email, [], ["reports.own"]);
    expect(await status(sty, "commissions")).toBe(403);
    await override(s, sty.email, ["reports.all"], ["reports.own"]);
    expect(await status(sty, "revenue")).toBe(200);
  });

  it("reports.own: only the stylist's own commission, in the JSON and in both files; nothing when not linked", async () => {
    const s = await salon();
    await must(s, "PATCH", `/staff/${s.staff[0]}`, { commissionServicePct: "40" }, 200);
    await must(s, "PATCH", `/staff/${s.staff[1]}`, { commissionServicePct: "30" }, 200);
    await q("UPDATE staff SET name = 'Bela-Secret' WHERE id = $1", [s.staff[1]]);
    await sell(s, { items: [cut(s), cut(s, 1)], payments: [{ method: "cash", amount: "1130" }] });
    const period = todayIn(TO).slice(0, 7);
    const sty = await joinAs(h, s.token, "staff");
    // Not linked yet: an empty report and header-only files.
    expect((await ok(sty, `/reports/commissions?period=${period}`)).data).toEqual([]);
    const empty = (await get(sty, `/reports/commissions?period=${period}&format=csv`)).body as string;
    expect(empty).not.toMatch(/Asha|Bela/);
    await q("UPDATE staff SET user_id = (SELECT id FROM users WHERE email = $1) WHERE id = $2", [sty.email, s.staff[0]]);
    const own = await ok(sty, `/reports/commissions?period=${period}`);
    expect(own.data.map((x: { name: string }) => x.name)).toEqual(["Asha"]);
    expect(JSON.stringify(own)).not.toContain("Bela");
    const csv = await get(sty, `/reports/commissions?period=${period}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.body).toContain("Asha");
    expect(csv.body).not.toContain("Bela");
    const { wb } = await xlsx(sty, `/reports/commissions?period=${period}&format=xlsx`);
    const text: string[] = [];
    wb.eachSheet((ws) => ws.eachRow((row) => text.push(JSON.stringify(row.values))));
    expect(text.join("")).toContain("Asha");
    expect(text.join("")).not.toContain("Bela");
    // The owner's file has both.
    expect((await get(s, `/reports/commissions?period=${period}&format=csv`)).body).toContain("Bela-Secret");
  });

  it("PUT /reports/staff/targets: settings.manage needed, values checked, nothing half-saved", async () => {
    const s = await salon();
    const put = (who: { token: string }, targets: unknown) => call(h, "PUT", "/reports/staff/targets", { token: who.token, body: { targets } });
    const one = (v: unknown) => [{ staffId: s.staff[0], monthlyTarget: v }];
    const mgr = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");
    const sty = await joinAs(h, s.token, "staff");
    expect((await put(mgr, one("100"))).status).toBe(200);
    expect((await put(desk, one("100"))).status).toBe(403);
    expect((await put(sty, one("100"))).status).toBe(403);
    // A manager without settings.manage: refused; a receptionist with reports.all but not settings.manage: refused; with both: fine.
    await override(s, mgr.email, [], ["settings.manage"]);
    expect((await put(mgr, one("1"))).status).toBe(403);
    await override(s, desk.email, ["reports.all"], []);
    expect((await put(desk, one("1"))).status).toBe(403);
    await override(s, desk.email, ["reports.all", "settings.manage"], []);
    expect((await put(desk, one("2"))).status).toBe(200);
    // Values.
    for (const bad of ["-1", "1.234", "abc", "1e3", "", "1,000", "10000000000", "0x10", 12.5, true, "NaN", "Infinity"]) {
      const r = await put(s, one(bad));
      expect([bad, r.status, r.body.error?.code]).toEqual([bad, 400, "VALIDATION_ERROR"]);
    }
    for (const bad of [[], [{ staffId: "nope", monthlyTarget: "1" }], [...one("1"), ...one("2")], [{ staffId: s.staff[0] }]]) expect([JSON.stringify(bad), (await put(s, bad)).status]).toEqual([JSON.stringify(bad), 400]);
    expect((await call(h, "PUT", "/reports/staff/targets", { token: s.token, body: {} })).status).toBe(400);
    expect((await put(s, one(" 999999999.99 "))).body.data).toEqual([{ staffId: s.staff[0], monthlyTarget: "999999999.99" }]);
    expect((await put(s, one("0"))).body.data[0].monthlyTarget).toBe("0.00");
    expect((await put(s, one(null))).body.data[0].monthlyTarget).toBeNull();
    // A deleted stylist is skipped (review decision), the live one next to it saved; only a deleted one: nothing saved.
    await q("UPDATE staff SET deleted_at = now() WHERE id = $1", [s.staff[1]]);
    const del = await put(s, [{ staffId: s.staff[0], monthlyTarget: "5" }, { staffId: s.staff[1], monthlyTarget: "5" }]);
    expect([del.status, del.body]).toEqual([200, { data: [{ staffId: s.staff[0], monthlyTarget: "5.00" }], skipped: [s.staff[1]] }]);
    expect((await q("SELECT monthly_target::text AS t FROM staff WHERE id = ANY($1) ORDER BY id = $2 DESC", [[s.staff[0], s.staff[1]], s.staff[0]])).map((x) => x.t)).toEqual(["5.00", null]);
    const onlyDel = await put(s, [{ staffId: s.staff[1], monthlyTarget: "9" }]);
    expect([onlyDel.status, onlyDel.body]).toEqual([200, { data: [], skipped: [s.staff[1]] }]);
    // The bookings module off: 403 MODULE_DISABLED before anything else.
    await offModule(s, "bookings");
    const off = await put(s, one("1"));
    expect([off.status, off.body.error.code]).toEqual([403, "MODULE_DISABLED"]);
  });
});

/* ====================================================================================================== */

describe("modules switched off", () => {
  it("each gated report (JSON and files) answers 403 MODULE_DISABLED; CSAT has no module", async () => {
    for (const mod of ["pos", "bookings", "crm", "notifications"]) {
      const s = await salon();
      await offModule(s, mod);
      const mgr = await joinAs(h, s.token, "manager");
      for (const [p, gate] of Object.entries({ ...REPORTS, commissions: "pos" })) {
        const path = p === "commissions" ? `/reports/commissions?period=2026-12` : `/reports/${p}`;
        for (const who of [s, mgr]) {
          const r = await get(who, path);
          const want = gate === mod ? [403, "MODULE_DISABLED"] : [200, undefined];
          expect([mod, p, r.status, r.body?.error?.code]).toEqual([mod, p, ...want]);
        }
        if (gate === mod) {
          const f = await get(s, `${path}${path.includes("?") ? "&" : "?"}format=csv`);
          expect([mod, p, "csv", f.status]).toEqual([mod, p, "csv", 403]);
        }
      }
    }
  });
});

/* ====================================================================================================== */

describe("dates and time zones", () => {
  it("Kolkata: a sale at 23:59:59 and one at 00:00:00 local fall on their own days; so do leads, reviews and no-shows", async () => {
    const s = await salon(IN);
    const mk = async (at: string) => {
      const x = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "500" }] });
      await dated(x.id, at);
    };
    await mk("2026-06-14T18:29:59.000Z"); // 14 Jun 23:59:59 IST
    await mk("2026-06-14T18:30:00.000Z"); // 15 Jun 00:00:00 IST
    await mk("2026-06-15T18:29:59.999Z"); // 15 Jun 23:59:59.999 IST
    await mk("2026-06-15T18:30:00.000Z"); // 16 Jun 00:00 IST
    const r = await ok(s, "/reports/revenue?from=2026-06-14&to=2026-06-16");
    expect(r.byDay.map((x: { date: string; sales: number }) => [x.date, x.sales])).toEqual([
      ["2026-06-14", 1],
      ["2026-06-15", 2],
      ["2026-06-16", 1],
    ]);
    expect((await ok(s, "/reports/revenue?from=2026-06-15&to=2026-06-15")).totals.sales).toBe(2);
    for (const at of ["2026-06-14T18:29:59Z", "2026-06-14T18:30:00Z", "2026-06-15T18:29:59Z", "2026-06-15T18:30:00Z"]) {
      await q("INSERT INTO leads (tenant_id, name, created_at) VALUES ($1, 'L', $2)", [s.tenantId, at]);
      await q("INSERT INTO reviews (tenant_id, rating, created_at) VALUES ($1, 5, $2)", [s.tenantId, at]);
    }
    expect((await ok(s, "/reports/leads?from=2026-06-15&to=2026-06-15")).totals.leads).toBe(2);
    expect((await ok(s, "/reports/csat?from=2026-06-15&to=2026-06-15")).totals.reviews).toBe(2);
  });

  it("Toronto DST: 23:59:59 and 00:00 local on the spring-forward and fall-back days", async () => {
    const s = await salon();
    const mk = async (at: string) => {
      const x = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
      await dated(x.id, at);
      return x;
    };
    // Spring: 8 Mar 2026 (EST → EDT at 02:00, a 23-hour day).
    await mk("2026-03-08T04:59:59Z"); // 7 Mar 23:59:59 EST
    await mk("2026-03-08T05:00:00Z"); // 8 Mar 00:00:00 EST
    await mk("2026-03-09T03:59:59Z"); // 8 Mar 23:59:59 EDT
    await mk("2026-03-09T04:00:00Z"); // 9 Mar 00:00:00 EDT
    // Fall: 1 Nov 2026 (EDT → EST at 02:00, a 25-hour day), with a sale in the repeated hour.
    await mk("2026-11-01T03:59:59Z"); // 31 Oct 23:59:59 EDT
    await mk("2026-11-01T04:00:00Z"); // 1 Nov 00:00:00 EDT
    await mk("2026-11-01T05:30:00Z"); // 1 Nov 01:30 EDT
    const r130 = await mk("2026-11-01T06:30:00Z"); // 1 Nov 01:30 EST (the second one)
    await mk("2026-11-02T04:59:59Z"); // 1 Nov 23:59:59 EST
    await mk("2026-11-02T05:00:00Z"); // 2 Nov 00:00:00 EST
    const days = async (from: string, to: string) => (await ok(s, `/reports/revenue?from=${from}&to=${to}`)).byDay.map((x: { date: string; sales: number }) => [x.date, x.sales]);
    expect(await days("2026-03-07", "2026-03-09")).toEqual([
      ["2026-03-07", 1],
      ["2026-03-08", 2],
      ["2026-03-09", 1],
    ]);
    expect(await days("2026-10-31", "2026-11-02")).toEqual([
      ["2026-10-31", 1],
      ["2026-11-01", 4],
      ["2026-11-02", 1],
    ]);
    // The 25-hour day alone, and a refund in its repeated hour counts on it.
    await refund(s, r130.id);
    await q("UPDATE refunds SET created_at = '2026-11-01T06:45:00Z' WHERE payment_id IN (SELECT id FROM payments WHERE sale_id = $1)", [r130.id]);
    const one = await ok(s, "/reports/revenue?from=2026-11-01&to=2026-11-01");
    expect(one.totals).toMatchObject({ sales: 4, refunds: "565.00" });
    expect(one.previous).toMatchObject({ from: "2026-10-31", to: "2026-10-31", sales: 1 });
    // No-shows on the same edges.
    const appt = async (start: string, status: string) => {
      const a = (await q(`INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, status, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $6::timestamptz + interval '30 min') RETURNING id`, [s.tenantId, s.branch, s.isha, `Q${Math.random().toString(36).slice(2, 10)}`, status, start]))[0].id;
      await q(`INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min, status) VALUES ($1, $2, $3, $4, $5, $5::timestamptz + interval '30 min', 30, $6)`, [s.tenantId, a, s.svc.cut, s.staff[0], start, status]);
    };
    await appt("2026-03-08T04:59:59Z", "no_show");
    await appt("2026-03-08T05:00:00Z", "no_show");
    await appt("2026-03-09T03:59:59Z", "completed");
    await appt("2026-03-09T04:00:00Z", "no_show");
    const ns = await ok(s, "/reports/no-shows?from=2026-03-08&to=2026-03-08");
    expect(ns.totals).toMatchObject({ appointments: 2, completed: 1, noShows: 1, rate: 0.5 });
  });

  it("ranges: from = to, from > to, 366 and 367 days, defaults, malformed dates, on every report", async () => {
    const s = await salon();
    for (const p of RANGE_REPORTS) {
      const st = async (qs: string) => {
        const r = await get(s, `/reports/${p}?${qs}`);
        return [r.status, r.body?.error?.fields ? Object.keys(r.body.error.fields) : null];
      };
      expect([p, "same", await st("from=2026-12-01&to=2026-12-01")]).toEqual([p, "same", [200, null]]);
      expect([p, "back", await st("from=2026-12-02&to=2026-12-01")]).toEqual([p, "back", [400, ["from"]]]);
      expect([p, "366", await st("from=2026-01-01&to=2027-01-01")]).toEqual([p, "366", [200, null]]);
      expect([p, "leap 366", await st("from=2028-01-01&to=2028-12-31")]).toEqual([p, "leap 366", [200, null]]);
      expect([p, "367", await st("from=2026-01-01&to=2027-01-02")]).toEqual([p, "367", [400, ["to"]]]);
      expect([p, "leap 367", await st("from=2027-12-31&to=2028-12-31")]).toEqual([p, "leap 367", [400, ["to"]]]);
      for (const bad of ["from=2026-02-30", "from=2026-13-01", "from=2026-1-01", "to=abc", "from=", "from=2026-12-01T00:00", "from=20261201", "to=2026-12-01Z", "from=+2026-12-01", "from=2026-12-01&from=2026-12-02"])
        expect([p, bad, (await st(bad))[0]]).toEqual([p, bad, 400]);
      for (const bad of ["branchId=abc", ...(p === "z-report" ? [] : ["staffId=1"]), "format=pdf", "format=CSV"]) expect([p, bad, (await get(s, `/reports/${p}?${bad}`)).status]).toEqual([p, bad, 400]);
    }
    // Only one end: the other is 29 days away.
    const r1 = await ok(s, "/reports/revenue?from=2026-02-01");
    expect([r1.from, r1.to, r1.days]).toEqual(["2026-02-01", "2026-03-02", 30]);
    const r2 = await ok(s, "/reports/revenue?to=2026-03-01");
    expect([r2.from, r2.to, r2.days, r2.previous.to]).toEqual(["2026-01-31", "2026-03-01", 30, "2026-01-30"]);
    // Only a far start: the 30 days it implies are fine; only a far `to` with a later `from` is not.
    expect((await get(s, "/reports/revenue?from=2027-12-31&to=2026-01-01")).status).toBe(400);
    // The commission month.
    for (const bad of ["2026-13", "abc", "2026-00", "2026-1", "26-12", "2026-12-01", ""]) expect([bad, (await get(s, `/reports/commissions?period=${bad}`)).status]).toEqual([bad, 400]);
    expect((await get(s, "/reports/commissions")).status).toBe(400);
    expect((await get(s, "/reports/commissions?period=2026-02")).status).toBe(200);
    expect((await get(s, "/reports/z-report?sessionId=abc")).status).toBe(400);
    expect((await get(s, "/reports/z-report?sessionId=00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("targets split over 28/29/30/31-day months add up to the monthly target exactly; ranges across months add up", async () => {
    const s = await salon();
    const target = (from: string, to: string) => ok(s, `/reports/staff?from=${from}&to=${to}`).then((r) => r.data.find((x: { staffId: string }) => x.staffId === s.staff[0]).target as string);
    const revTarget = async (from: string, to: string) => {
      const r = await ok(s, `/reports/revenue?from=${from}&to=${to}`);
      expect(sumC(r.byDay, (x: { target: string }) => x.target)).toBe(c(r.target.amount));
      return r.target.amount as string;
    };
    for (const monthly of ["1000.00", "999.99", "0.01", "333.33", "100000.07"]) {
      await must(s, "PUT", "/reports/staff/targets", { targets: [{ staffId: s.staff[0], monthlyTarget: monthly }] }, 200);
      for (const [from, to] of [
        ["2027-02-01", "2027-02-28"],
        ["2028-02-01", "2028-02-29"],
        ["2027-04-01", "2027-04-30"],
        ["2027-01-01", "2027-01-31"],
      ] as const) {
        expect([monthly, from, await target(from, to)]).toEqual([monthly, from, monthly]);
        expect([monthly, from, await revTarget(from, to)]).toEqual([monthly, from, monthly]);
      }
      // A month cut in two adds up; a range over three months is the sum of its parts.
      expect(c(await target("2028-02-01", "2028-02-14")) + c(await target("2028-02-15", "2028-02-29"))).toBe(c(monthly));
      const whole = c(await target("2027-01-17", "2027-03-16"));
      expect(whole).toBe(c(await target("2027-01-17", "2027-01-31")) + c(monthly) + c(await target("2027-03-01", "2027-03-16")));
      expect(c(await revTarget("2027-01-17", "2027-03-16"))).toBe(whole);
      // A whole year (366 days, from 1 Jan to 1 Jan) is 12 months plus one day.
      expect(c(await target("2027-01-01", "2028-01-01"))).toBe(12 * c(monthly) + c(await target("2028-01-01", "2028-01-01")));
    }
    // Two stylists: the revenue target is both together; an inactive stylist's target doesn't count.
    await must(s, "PUT", "/reports/staff/targets", { targets: [{ staffId: s.staff[0], monthlyTarget: "3000" }, { staffId: s.staff[1], monthlyTarget: "1000.01" }] }, 200);
    expect(await revTarget("2027-04-01", "2027-04-30")).toBe("4000.01");
    await q("UPDATE staff SET is_active = false WHERE id = $1", [s.staff[1]]);
    expect(await revTarget("2027-04-01", "2027-04-30")).toBe("3000.00");
  });
});

/* ====================================================================================================== */

describe("metrics with nothing to divide", () => {
  it("a brand-new salon: every rate and average is null (never NaN, Infinity or 0 %), in JSON and in the files", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const r = async (p: string) => ok(s, `/reports/${p}?from=${day}&to=${day}`);
    expect((await r("revenue")).totals).toMatchObject({ sales: 0, avgSale: null });
    expect((await r("revenue")).target).toBeNull();
    const ns = await r("no-shows");
    expect(ns.totals).toEqual({ appointments: 0, completed: 0, noShows: 0, cancelled: 0, rate: null });
    expect(ns.byDay).toEqual([{ date: day, appointments: 0, noShows: 0, rate: null }]);
    const ret = await r("retention");
    expect(ret.rebooking).toEqual({ visits: 0, rebooked: 0, rate: null });
    expect(ret.retention).toMatchObject({ previousClients: 0, returned: 0, rate: null });
    expect(ret.newClients).toEqual({ clients: 0, returned: 0, rate: null });
    const cl = await r("clients");
    expect(cl.range).toMatchObject({ activeClients: 0, spendPerClient: null });
    expect(cl.lifetime).toMatchObject({ clients: 0, avgValue: null, medianValue: null, avgVisits: null, avgDaysBetweenVisits: null, repeatRate: null, top: [] });
    const ld = await r("leads");
    expect(ld.totals).toMatchObject({ leads: 0, winRate: null });
    for (const f of ld.funnel) expect(f.rate).toBeNull();
    expect((await r("campaigns")).totals).toMatchObject({ campaigns: 0, sent: 0, revenuePerMessage: null });
    const cs = await r("csat");
    expect(cs.totals).toEqual({ reviews: 0, average: null, csat: null });
    expect(cs.distribution.map((x: { reviews: number }) => x.reviews)).toEqual([0, 0, 0, 0, 0]);
    expect(cs.byMonth).toEqual([{ month: day.slice(0, 7), reviews: 0, average: null, csat: null }]);
    // Staff with no working time (not bookable): utilisation null, not a division by zero.
    await q("UPDATE staff SET is_bookable = false WHERE id = $1", [s.staff[0]]);
    const st = await r("staff");
    expect(st.data.find((x: { staffId: string }) => x.staffId === s.staff[0])).toMatchObject({ workingMinutes: 0, bookedMinutes: 0, utilisation: null, attainment: null });
    for (const p of RANGE_REPORTS) {
      for (const fmt of ["csv", "json"]) {
        const text = JSON.stringify((await get(s, `/reports/${p}?from=${day}&to=${day}&format=${fmt}`)).body);
        expect([p, fmt, /NaN|Infinity|undefined/.test(text)]).toEqual([p, fmt, false]);
      }
    }
  });

  it("no-shows: only cancelled appointments is still no rate; one no-show of one is 100 %", async () => {
    const s = await salon();
    const appt = async (start: string, status: string) =>
      q(`INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, status, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $6::timestamptz + interval '30 min')`, [s.tenantId, s.branch, s.isha, `Q${Math.random().toString(36).slice(2, 10)}`, status, start]);
    await appt("2026-10-05T15:00:00Z", "cancelled");
    await appt("2026-10-05T16:00:00Z", "confirmed");
    expect((await ok(s, "/reports/no-shows?from=2026-10-05&to=2026-10-05")).totals).toEqual({ appointments: 1, completed: 0, noShows: 0, cancelled: 1, rate: null });
    await appt("2026-10-06T15:00:00Z", "no_show");
    expect((await ok(s, "/reports/no-shows?from=2026-10-06&to=2026-10-06")).totals.rate).toBe(1);
  });

  it("retention: a no-show next booking still counts as rebooked (pinned), another client's booking never does; nobody in the period before → null", async () => {
    const s = await salon();
    const other = await s.client("Other");
    const appt = async (o: { start: string; client: string; status?: string; createdAt?: string }) =>
      q(`INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, status, starts_at, ends_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $6::timestamptz + interval '30 min', coalesce($7::timestamptz, now()))`, [
        s.tenantId,
        s.branch,
        o.client,
        `Q${Math.random().toString(36).slice(2, 10)}`,
        o.status ?? "completed",
        o.start,
        o.createdAt ?? null,
      ]);
    await appt({ start: "2026-09-10T15:00:00Z", client: s.isha });
    await appt({ start: "2026-09-25T15:00:00Z", client: s.isha, status: "no_show", createdAt: "2026-09-10T16:00:00Z" });
    await appt({ start: "2026-09-11T15:00:00Z", client: other });
    await appt({ start: "2026-09-20T15:00:00Z", client: s.isha, status: "confirmed", createdAt: "2026-09-11T16:00:00Z" });
    const r = await ok(s, "/reports/retention?from=2026-09-01&to=2026-09-30");
    expect(r.rebooking).toEqual({ visits: 2, rebooked: 1, rate: 0.5 });
    expect(r.retention).toMatchObject({ previousClients: 0, returned: 0, rate: null });
    expect(r.newClients).toEqual({ clients: 2, returned: 0, rate: 0 });
  });

  it("the lead funnel stays consistent when stages are removed (leads moved), and with a lead in no stage", async () => {
    const s = await salon();
    const stages = (await ok(s, "/lead-stages")).data as { id: string; name: string; kind: string }[];
    const id = (n: string) => stages.find((x) => x.name === n)!.id;
    const lead = (stage: string | null) => q("INSERT INTO leads (tenant_id, name, stage_id, value) VALUES ($1, 'L', $2, 10)", [s.tenantId, stage]);
    for (const n of ["New", "Contacted", "Contacted", "Interested", "Booked", "Lost"]) await lead(id(n));
    await lead(null);
    const day = todayIn(TO);
    const before = await ok(s, `/reports/leads?from=${day}&to=${day}`);
    const inv = (r: { totals: { leads: number; won: number; lost: number }; byStage: { leads: number }[]; funnel: { reached: number; kind: string }[] }) => {
      expect(r.byStage.reduce((x, y) => x + y.leads, 0)).toBe(r.totals.leads);
      const open = r.funnel.filter((f) => f.kind === "open");
      for (let i = 1; i < open.length; i++) expect(open[i]!.reached).toBeLessThanOrEqual(open[i - 1]!.reached);
      expect(open[0]!.reached).toBe(r.totals.leads - r.totals.lost - 1); // the stageless lead is in no stage of the funnel
    };
    inv(before);
    // Remove "Contacted" (its two leads move to "Interested") and the "Lost" stage (its lead moves to the first open stage).
    expect((await call(h, "DELETE", `/lead-stages/${id("Contacted")}?moveTo=${id("Interested")}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/lead-stages/${id("Lost")}`, { token: s.token })).status).toBe(204);
    const after = await ok(s, `/reports/leads?from=${day}&to=${day}`);
    inv(after);
    expect(after.totals).toMatchObject({ leads: 7, lost: 0, won: 1 });
    expect(after.funnel.map((f: { name: string; reached: number }) => [f.name, f.reached])).toEqual([
      ["New", 6],
      ["Interested", 4],
      ["Booked", 1],
    ]);
    expect(after.byStage.some((x: { name: string | null }) => x.name === "Contacted" || x.name === "Lost")).toBe(false);
  });

  it("campaigns: none sent in the range (or recipients never sent) → nothing listed; sent with no sales → 0.00 a message", async () => {
    const s = await salon();
    const camp = async (name: string) => (await q("INSERT INTO campaigns (tenant_id, name, channel, body, status) VALUES ($1, $2, 'sms', 'Hi', 'sent') RETURNING id", [s.tenantId, name]))[0].id as string;
    const draft = await camp("Draft");
    await q("INSERT INTO campaign_recipients (tenant_id, campaign_id, client_id, status, sent_at) VALUES ($1, $2, $3, 'queued', NULL)", [s.tenantId, draft, s.isha]);
    const day = todayIn(TO);
    expect((await ok(s, `/reports/campaigns?from=${day}&to=${day}`)).data).toEqual([]);
    const sent = await camp("Quiet");
    await q("INSERT INTO campaign_recipients (tenant_id, campaign_id, client_id, status, sent_at) VALUES ($1, $2, $3, 'sent', now())", [s.tenantId, sent, s.isha]);
    const r = await ok(s, `/reports/campaigns?from=${day}&to=${day}`);
    expect(r.data).toEqual([expect.objectContaining({ campaignId: sent, sent: 1, sales: 0, revenue: "0.00", revenuePerMessage: "0.00", conversion: 0, openRate: 0 })]);
    expect(r.totals).toMatchObject({ campaigns: 1, sent: 1, revenue: "0.00", revenuePerMessage: "0.00" });
    // A void or open sale after the message is not campaign revenue.
    const v = await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await must(s, "POST", `/sales/${v.id}/void`, { reason: "x" }, 200);
    await sell(s, { clientId: s.isha, items: [cut(s)] });
    expect((await ok(s, `/reports/campaigns?from=${day}&to=${day}`)).totals.revenue).toBe("0.00");
  });

  it("clients: lifetime leaves out wallet top-ups, gift cards and fully refunded sales; lifetime.asOf only moves on a refresh", async () => {
    const s = await salon();
    await sell(s, { clientId: s.isha, items: [{ type: "wallet", amount: "1000" }], payments: [{ method: "cash", amount: "1000" }] });
    await sell(s, { clientId: s.isha, items: [{ type: "gift_card", amount: "50" }], payments: [{ method: "cash", amount: "50" }] });
    await sell(s, { clientId: s.isha, items: [cut(s), { type: "wallet", amount: "100" }], payments: [{ method: "card", amount: "665" }] });
    const back = await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "card", amount: "565" }] });
    await refund(s, back.id);
    await q("SELECT app_rpt_refresh()");
    const day = todayIn(TO);
    const r1 = await ok(s, `/reports/clients?from=${day}&to=${day}`);
    expect(r1.lifetime.top).toEqual([expect.objectContaining({ clientId: s.isha, visits: 1, spent: "565.00" })]);
    // The range part: one visit-sale counted (the refunded one still counts as a sale that day; the credit-only ones don't).
    expect(r1.range).toMatchObject({ activeClients: 1 });
    const stats = (await q("SELECT visits_count, total_spent::text AS spent FROM clients WHERE id = $1", [s.isha]))[0];
    expect(stats).toEqual({ visits_count: 1, spent: "565.00" });
    const asOf1 = r1.lifetime.asOf;
    await new Promise((res) => setTimeout(res, 20));
    expect((await ok(s, `/reports/clients?from=${day}&to=${day}`)).lifetime.asOf).toBe(asOf1);
    await q("SELECT app_rpt_refresh()");
    const asOf2 = (await ok(s, `/reports/clients?from=${day}&to=${day}`)).lifetime.asOf;
    expect(new Date(asOf2).getTime()).toBeGreaterThan(new Date(asOf1).getTime());
  });
});

/* ====================================================================================================== */

/** CSV lines, honouring quoted cells (a quoted cell may hold a comma, a quote or a line break). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

describe("exports", () => {
  const NASTY = ["=1+1", "+SUM(A1:A9)", "-2+3", "@cmd|' /C calc'!A0", "\tTabbed", "\rCarriage", 'Comma, "quoted"\nand a new line', "=HYPERLINK(\"http://x\",\"y\")"];

  it("CSV: formula-looking names are guarded, quotes / commas / line breaks quoted, one BOM, CRLF only; XLSX keeps them as text", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const svcIds: string[] = [];
    for (let i = 0; i < NASTY.length; i++) {
      const sv = await must(s, "POST", "/services", { name: `Svc ${i}`, durationMin: 30, price: "10" });
      svcIds.push(sv.id);
      await sell(s, { clientId: s.isha, items: [{ type: "service", refId: sv.id, staffId: s.staff[0] }], payments: [{ method: "cash", amount: "11.30" }] });
      await q("UPDATE services SET name = $2 WHERE id = $1", [sv.id, NASTY[i]]);
    }
    await q("UPDATE clients SET first_name = $2, last_name = NULL WHERE id = $1", [s.isha, "=cmd()"]);
    await q("UPDATE staff SET name = $2 WHERE id = $1", [s.staff[0], "+Asha, \"the\" boss"]);
    await q("SELECT app_rpt_refresh()");
    const csv = await get(s, `/reports/services?from=${day}&to=${day}&format=csv`);
    const text = csv.body as string;
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.charCodeAt(1)).not.toBe(0xfeff);
    expect(text.endsWith("\r\n")).toBe(true);
    const rows = parseCsv(text.slice(1));
    const names = rows.slice(1).map((r) => r[0]);
    for (const n of NASTY) {
      const want = /^[=+\-@\t\r]/.test(n) ? `'${n}` : n;
      expect([n, names.includes(want)]).toEqual([n, true]);
    }
    // Outside quoted cells, every line ends in CRLF (no bare LF or CR).
    const unquoted = text.replace(/"(?:[^"]|"")*"/g, "");
    expect(/[^\r]\n|\r(?!\n)/.test(unquoted)).toBe(false);
    // No raw cell starts like a formula.
    for (const r of rows.slice(1)) for (const cell of r) expect([cell, /^[=+@\t\r]/.test(cell)]).toEqual([cell, false]);
    // Clients (top client) and revenue (stylist) carry the guard too.
    expect((await get(s, `/reports/clients?from=${day}&to=${day}&format=csv`)).body).toContain("'=cmd()");
    const rev = (await get(s, `/reports/revenue?from=${day}&to=${day}&format=csv`)).body as string;
    expect(rev).toContain(`"'+Asha, ""the"" boss"`);
    // XLSX: the same names as plain strings (never formulas), money as numbers with a money format.
    const { wb } = await xlsx(s, `/reports/services?from=${day}&to=${day}&format=xlsx`);
    const ws = wb.getWorksheet("Services")!;
    const got: unknown[] = [];
    ws.eachRow((row, i) => {
      if (i === 1) return;
      const name = row.getCell(1);
      expect([name.value, name.type, (name as unknown as { formula?: string }).formula]).toEqual([name.value, ExcelJS.ValueType.String, undefined]);
      got.push(name.value);
      const gross = row.getCell(6);
      expect([typeof gross.value, gross.numFmt]).toEqual(["number", "#,##0.00"]);
      expect(typeof row.getCell(10).value).toBe("number");
    });
    // XML keeps no bare CR: a CR inside a cell reads back as a line feed (exceljs / OOXML, not the exporter).
    expect(got.sort()).toEqual(NASTY.map((n) => n.replace(/\r/g, "\n")).sort());
  });

  it("every report's file name is safe ([a-z0-9-]) in Content-Disposition, for JSON-less downloads of every kind", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const session = await must(s, "POST", "/register-sessions", { openingCash: "1" });
    const paths = [...RANGE_REPORTS.map((p) => `/reports/${p}?from=${day}&to=${day}`), `/reports/commissions?period=${day.slice(0, 7)}`, `/reports/z-report?sessionId=${session.id}`];
    for (const p of paths)
      for (const fmt of ["csv", "xlsx"]) {
        const r = await h.app.inject({ method: "GET", url: `/api/v1${p}&format=${fmt}`, headers: { authorization: `Bearer ${s.token}` } });
        expect([p, fmt, r.statusCode]).toEqual([p, fmt, 200]);
        expect([p, String(r.headers["content-disposition"])]).toEqual([p, expect.stringMatching(new RegExp(`^attachment; filename="[a-z0-9-]+\\.${fmt}"$`))]);
        expect(r.headers["x-content-type-options"]).toBe("nosniff");
      }
    // The JSON answer is not a download.
    const json = await get(s, `/reports/revenue?from=${day}&to=${day}`);
    expect(json.headers["content-disposition"]).toBeUndefined();
    // The exporter's own name cleaning, on odd input.
    for (const odd of ['Révenue "Q4"/../..\\évil\r\nX-Header: 1.csv', "ரிப்போர்ட்", "", "---", "a".repeat(200), "z-report 2026-12-08 ; rm -rf /"]) {
      const n = safeName(odd);
      expect([odd, /^[a-z0-9-]{1,80}$/.test(n), n.startsWith("-") || n.endsWith("-")]).toEqual([odd, true, false]);
    }
    const f = await renderExport("csv", '../x"y\r\n', [{ title: "T", columns: [{ header: "A", get: (r: { a: string }) => r.a }], rows: [{ a: "1" }] }]);
    expect(f.name).toBe("x-y.csv");
    // Plain numbers stay numbers (coordinator: "-5", "-5.00", "-12" written as is); formula-like text is guarded.
    for (const plain of ["-5", "-5.00", "-12", "0", "12.5"]) expect([plain, csvCell(plain)]).toEqual([plain, plain]);
    expect(csvCell(-5)).toBe("-5");
    for (const f of ["-cmd", "=1+1", "+1-2", "@SUM(A1)", "\tx", "  =x", "\uFF1D1+1", "\uFF0Bx", "\uFF0Dx", "\uFF20x", "-5-5", "-1e3", "--5"]) expect([f, csvCell(f).replace(/^"/, "").startsWith("'")]).toEqual([f, true]);
  });

  it("a large export: a 366-day revenue file and 300 products, CSV and XLSX, row for row", async () => {
    const s = await salon();
    const day = todayIn(TO);
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) ids.push(await s.product(`Item ${String(i).padStart(3, "0")}`, `${(i % 50) + 1}.99`));
    for (let k = 0; k < 3; k++) {
      const items = ids.slice(k * 100, k * 100 + 100).map((refId) => ({ type: "product", refId }));
      await sell(s, { items, payments: [{ method: "card", amount: await quote(s, { items }) }] });
    }
    const t0 = Date.now();
    const csv = (await get(s, `/reports/products?from=${day}&to=${day}&format=csv`)).body as string;
    const rows = parseCsv(csv.slice(1));
    expect(rows).toHaveLength(301);
    const pr = await ok(s, `/reports/products?from=${day}&to=${day}`);
    expect(sumC(rows.slice(1), (r) => r[rows[0]!.indexOf("Gross")]!)).toBe(c(pr.totals.gross));
    const { wb } = await xlsx(s, `/reports/products?from=${day}&to=${day}&format=xlsx`);
    expect(wb.worksheets[0]!.rowCount).toBe(301);
    const from = localDate(Date.now() - 365 * 86_400_000, TO);
    const year = parseCsv(((await get(s, `/reports/revenue?from=${from}&to=${day}&format=csv`)).body as string).slice(1));
    const byDay = year.slice(0, year.findIndex((r, i) => i > 0 && r.length === 1 && r[0] === ""));
    expect(byDay.length - 2).toBe(366); // "By day" title + header
    const { wb: wy } = await xlsx(s, `/reports/revenue?from=${from}&to=${day}&format=xlsx`);
    expect(wy.getWorksheet("By day")!.rowCount).toBe(367);
    expect(Date.now() - t0).toBeLessThan(60_000);
  });
});
