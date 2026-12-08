// Phase 15 reports other than revenue (PLAN.md §2K "Analytics", §6 "GET /reports/{…}", §7 "Reports (all / own
// commission)"): top services and products, staff utilisation and targets, client lifetime value and visit frequency
// (the nightly materialised view), retention and rebooking, no-shows, the lead funnel, campaign returns, CSAT, and the
// Phase 8 commission and Z-reports under /reports. Right numbers on seeded rows, another salon's rows never counted,
// who may read each, the modules, and every report as CSV and XLSX.
import { localDate } from "@salon/domain";
import ExcelJS from "exceljs";
import { salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const TZ = "America/Toronto";
const today = () => localDate(Date.now(), TZ);
let refs = 0;

async function salon(tz = TZ) {
  const s = await salonIn(h, { timezone: tz });
  if (tz === TZ) {
    const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
    if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  }
  const client = async (firstName: string) => (await call(h, "POST", "/clients", { token: s.token, body: { firstName } })).body.id as string;
  const shampoo = (await q("INSERT INTO products (tenant_id, name, sell_price, sku, brand) VALUES ($1, 'Shampoo', '10', 'SH-1', 'Aveda') RETURNING id", [s.tenantId]))[0].id as string;
  const branch = (await q("SELECT id FROM branches WHERE tenant_id = $1 AND is_default", [s.tenantId]))[0].id as string;
  return { ...s, isha: await client("Isha"), ravi: await client("Ravi"), zed: await client("Zed"), shampoo, branch };
}
type S = Awaited<ReturnType<typeof salon>>;
const sell = async (s: S, body: Record<string, unknown>) => {
  const r = await call(h, "POST", "/sales", { token: s.token, body });
  if (r.status !== 201) throw new Error(`sale: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; total: string; items: { id: string }[] };
};
/** Move a sale (and its payments) to another time. */
const dated = async (saleId: string, at: string) => {
  await q("UPDATE sales SET closed_at = $2, created_at = $2 WHERE id = $1", [saleId, at]);
  await q("UPDATE payments SET created_at = $2 WHERE sale_id = $1", [saleId, at]);
};
const get = (s: { token: string }, path: string) => call(h, "GET", path, { token: s.token });
const cut = (s: S, staff = 0) => ({ type: "service", refId: s.svc.cut, staffId: s.staff[staff] });

/** An appointment written straight to the tables (its time in the past), one service by one stylist. */
async function appt(s: S, o: { start: string; minutes?: number; staff?: number; client?: string | null; status?: string; createdAt?: string; service?: string; branch?: string }) {
  const end = new Date(new Date(o.start).getTime() + (o.minutes ?? 30) * 60_000).toISOString();
  const status = o.status ?? "completed";
  const a = (
    await q(
      `INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, status, starts_at, ends_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($8::timestamptz, now())) RETURNING id`,
      [s.tenantId, o.branch ?? s.branch, o.client === undefined ? s.isha : o.client, `R${Date.now().toString(36)}${++refs}`, status, o.start, end, o.createdAt ?? null],
    )
  )[0].id as string;
  await q(`INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
    s.tenantId,
    a,
    o.service ?? s.svc.cut,
    s.staff[o.staff ?? 0],
    o.start,
    end,
    o.minutes ?? 30,
    status,
  ]);
  return a;
}
const offModule = async (s: S, m: string) => {
  await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, $2) WHERE id = $1", [s.tenantId, m]);
  for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
};

describe("services and products", () => {
  it("each sold in the range with refunds, best first, with the appointments done; another salon's never", async () => {
    const s = await salon();
    const other = await salon();
    await sell(other, { items: [cut(other)], payments: [{ method: "cash", amount: "565" }] });
    await sell(s, { items: [cut(s), { type: "service", refId: s.svc.colour, staffId: s.staff[1] }], payments: [{ method: "cash", amount: "5000" }] });
    const back = await sell(s, { items: [cut(s), { type: "product", refId: s.shampoo, qty: 3 }], payments: [{ method: "cash", amount: "1000" }] });
    await call(h, "POST", `/sales/${back.id}/refund`, { token: s.token, body: { reason: "x", items: [{ itemId: back.items[0]!.id, qty: 1 }, { itemId: back.items[1]!.id, qty: 1 }] } });
    await appt(s, { start: new Date(Date.now() - 3_600_000).toISOString() });
    const day = today();
    const sv = (await get(s, `/reports/services?from=${day}&to=${day}`)).body;
    expect(sv.data.map((x: { name: string; appointments: number; qty: number; refundedQty: number; gross: string; refunds: string; net: string }) => [x.name, x.appointments, x.qty, x.refundedQty, x.gross, x.refunds, x.net])).toEqual([
      ["Colour", 0, 1, 0, "2825.00", "0.00", "2825.00"],
      ["Cut", 1, 2, 1, "1130.00", "565.00", "565.00"],
    ]);
    expect(sv.data[0].share + sv.data[1].share).toBeCloseTo(1, 3);
    expect(sv.totals).toMatchObject({ gross: "3955.00", refunds: "565.00", net: "3390.00", netBeforeTax: "3000.00" });
    const pr = (await get(s, `/reports/products?from=${day}&to=${day}`)).body;
    expect(pr.data).toEqual([expect.objectContaining({ productId: s.shampoo, name: "Shampoo", sku: "SH-1", brand: "Aveda", qty: 3, refundedQty: 1, gross: "33.90", refunds: "11.30", net: "22.60", netBeforeTax: "20.00", share: 1 })]);
    // By stylist: Bela did the colour only.
    expect((await get(s, `/reports/services?from=${day}&to=${day}&staffId=${s.staff[1]}`)).body.data.map((x: { name: string }) => x.name)).toEqual(["Colour"]);
  });
});

describe("staff utilisation and targets", () => {
  it("booked time against the time each could be booked (shifts, breaks, time off, closures), sales against the target", async () => {
    const s = await salon();
    // Asha: Monday to Friday 10:00–18:00 with lunch 13:00–14:00 (7 h a day). Bela: no shifts, so the opening hours (Mon–Sat 10–20).
    const shifts = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startTime: "10:00", endTime: "18:00", breakStart: "13:00", breakEnd: "14:00" }));
    expect((await call(h, "PUT", `/staff/${s.staff[0]}/shifts`, { token: s.token, body: { shifts } })).status).toBe(200);
    // Wednesday 4 Nov: Asha off 10:00–14:00 (3 h of work); Friday 6 Nov: the salon closed.
    await q("INSERT INTO staff_time_off (tenant_id, staff_id, starts_at, ends_at) VALUES ($1, $2, '2026-11-04T15:00:00Z', '2026-11-04T19:00:00Z')", [s.tenantId, s.staff[0]]);
    await q("INSERT INTO closures (tenant_id, starts_on, ends_on, reason) VALUES ($1, '2026-11-06', '2026-11-06', 'Holiday')", [s.tenantId]);
    // Booked: Monday 60 min done, Tuesday a no-show, Wednesday cancelled, Thursday 60 min done (Toronto is UTC−5).
    await appt(s, { start: "2026-11-02T15:00:00Z", minutes: 60 });
    await appt(s, { start: "2026-11-03T15:00:00Z", status: "no_show" });
    await appt(s, { start: "2026-11-04T20:00:00Z", status: "cancelled" });
    await appt(s, { start: "2026-11-05T16:00:00Z", minutes: 60 });
    await appt(s, { start: "2026-11-05T16:00:00Z", minutes: 90, staff: 1 });
    const sale = await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await dated(sale.id, "2026-11-03T18:00:00Z");
    // Targets: Asha 3000 a month (November: 100 a day).
    const bad = await call(h, "PUT", "/reports/staff/targets", { token: s.token, body: { targets: [{ staffId: s.staff[0], monthlyTarget: "-1" }] } });
    expect(bad.status).toBe(400);
    const set = await call(h, "PUT", "/reports/staff/targets", { token: s.token, body: { targets: [{ staffId: s.staff[0], monthlyTarget: "3000" }, { staffId: s.staff[1], monthlyTarget: null }] } });
    expect([set.status, set.body.data[0]]).toEqual([200, { staffId: s.staff[0], monthlyTarget: "3000.00" }]);
    expect((await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'staff.targets'", [s.tenantId])).length).toBe(1);
    const r = await get(s, "/reports/staff?from=2026-11-02&to=2026-11-08");
    expect(r.status).toBe(200);
    const asha = r.body.data.find((x: { staffId: string }) => x.staffId === s.staff[0]);
    const bela = r.body.data.find((x: { staffId: string }) => x.staffId === s.staff[1]);
    // Asha: 5 × 420 − 180 (time off) − 420 (closed Friday) = 1500 min; booked 120 → 8 %.
    expect(asha).toMatchObject({ appointments: 2, noShows: 1, bookedMinutes: 120, workingMinutes: 1500, utilisation: 0.08, net: "565.00", netBeforeTax: "500.00", monthlyTarget: "3000.00", target: "700.00", attainment: 0.7143 });
    // Bela: Mon–Sat 10–20 less the closed Friday = 5 × 600 = 3000 min; booked 90.
    expect(bela).toMatchObject({ bookedMinutes: 90, workingMinutes: 3000, utilisation: 0.03, monthlyTarget: null, target: null, attainment: null });
    expect(r.body.totals).toMatchObject({ bookedMinutes: 210, workingMinutes: 4500, target: "700.00" });
    // The revenue report carries the salon's target too (the stylists' together).
    const rev = (await get(s, "/reports/revenue?from=2026-11-02&to=2026-11-08")).body;
    expect(rev.target).toEqual({ amount: "700.00", achieved: "500.00", attainment: 0.7143, stylists: 1, salonRevenueBeforeTax: "500.00" });
    expect(rev.byDay[0].target).toBe("100.00");
    // Targets: a manager may set them, a receptionist may not; another salon's stylist is unknown.
    const other = await salon();
    expect((await call(h, "PUT", "/reports/staff/targets", { token: s.token, body: { targets: [{ staffId: other.staff[0], monthlyTarget: "1" }] } })).status).toBe(404);
    const rec = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "PUT", "/reports/staff/targets", { token: rec.token, body: { targets: [{ staffId: s.staff[0], monthlyTarget: "1" }] } })).status).toBe(403);
  });
});

describe("clients", () => {
  it("lifetime value and visit frequency from the nightly view (as of its refresh); new and returning clients in the range", async () => {
    const s = await salon("Asia/Kolkata");
    const other = await salon("Asia/Kolkata");
    await sell(other, { clientId: other.isha, items: [{ type: "service", refId: other.svc.cut }], payments: [{ method: "cash", amount: "500" }] });
    // Isha: 20 days ago and today; Ravi: today; Zed: only a wallet top-up (not a visit).
    const old = await sell(s, { clientId: s.isha, items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "cash", amount: "500" }] });
    await dated(old.id, new Date(Date.now() - 20 * 86_400_000).toISOString());
    await sell(s, { clientId: s.isha, items: [{ type: "service", refId: s.svc.colour }], payments: [{ method: "cash", amount: "2000" }] });
    await sell(s, { clientId: s.ravi, items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "cash", amount: "500" }] });
    await sell(s, { clientId: s.zed, items: [{ type: "wallet", amount: "300" }], payments: [{ method: "cash", amount: "300" }] });
    await q("SELECT app_rpt_refresh()");
    const day = localDate(Date.now(), "Asia/Kolkata");
    const r = await get(s, `/reports/clients?from=${day}&to=${day}`);
    expect(r.status).toBe(200);
    expect(r.body.range).toMatchObject({ newClients: 3, activeClients: 2, returningClients: 1, firstTimeClients: 1, sales: 2, spent: "2500.00", spendPerClient: "1250.00" });
    const l = r.body.lifetime;
    expect(l).toMatchObject({ clients: 2, avgValue: "1500.00", medianValue: "1500.00", avgVisits: 1.5, repeatRate: 0.5 });
    expect(l.avgDaysBetweenVisits).toBeCloseTo(20, 0);
    expect(l.frequency).toEqual([
      { visits: "1", clients: 1 },
      { visits: "2", clients: 1 },
      { visits: "3-5", clients: 0 },
      { visits: "6-10", clients: 0 },
      { visits: "11+", clients: 0 },
    ]);
    expect(l.top.map((x: { name: string; visits: number; spent: string }) => [x.name, x.visits, x.spent])).toEqual([
      ["Isha", 2, "2500.00"],
      ["Ravi", 1, "500.00"],
    ]);
    expect(Date.now() - new Date(l.asOf).getTime()).toBeLessThan(60_000);
    // The view's numbers are the client stats' (Phase 8).
    const stats = await q("SELECT id, visits_count, total_spent FROM clients WHERE tenant_id = $1 AND id = $2", [s.tenantId, s.isha]);
    expect([stats[0].visits_count, stats[0].total_spent]).toEqual([2, "2500.00"]);
    // A sale after the refresh shows in the range part at once, in the lifetime part after the next refresh.
    await sell(s, { clientId: s.zed, items: [{ type: "service", refId: s.svc.cut }], payments: [{ method: "cash", amount: "500" }] });
    const later = (await get(s, `/reports/clients?from=${day}&to=${day}`)).body;
    expect([later.range.activeClients, later.lifetime.clients]).toEqual([3, 2]);
  });

  it("the materialised view is never readable raw, and a salon's function call returns only its own rows", async () => {
    const s = await salon();
    await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await q("SELECT app_rpt_refresh()");
    const pg = (await import("pg")).default;
    const app = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await app.connect();
    try {
      await expect(app.query("SELECT * FROM rpt.client_visits")).rejects.toThrow(/permission denied/);
      expect((await app.query("SELECT count(*)::int AS n FROM app_rpt_client_visits()")).rows[0].n).toBe(0);
      await app.query("BEGIN");
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [s.tenantId]);
      // A row per client of this salon (Phase 15 review: clients with no visit yet have visits 0), none of another's.
      const rows = (await app.query("SELECT client_id, visits FROM app_rpt_client_visits() ORDER BY visits DESC, client_id")).rows as { client_id: string; visits: number }[];
      expect(rows.map((x) => x.client_id).sort()).toEqual([s.isha, s.ravi, s.zed].sort());
      expect(rows.filter((x) => x.visits > 0)).toEqual([{ client_id: s.isha, visits: 1 }]);
      await app.query("COMMIT");
    } finally {
      await app.end();
    }
  });
});

describe("retention and rebooking", () => {
  it("rebooked before the visit's day was out; clients from the period before who came back; new clients who returned", async () => {
    const s = await salon();
    const [a, b, cc, d] = [s.isha, s.ravi, s.zed, (await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Dev" } })).body.id as string];
    // October: A and D. November: A (rebooked the same day), B (booked again two days later), C (nothing booked).
    await appt(s, { start: "2026-10-10T15:00:00Z", client: a });
    await appt(s, { start: "2026-10-12T15:00:00Z", client: d });
    await appt(s, { start: "2026-11-03T15:00:00Z", client: a });
    await appt(s, { start: "2026-12-01T15:00:00Z", client: a, status: "confirmed", createdAt: "2026-11-03T20:00:00Z" });
    await appt(s, { start: "2026-11-04T15:00:00Z", client: b });
    await appt(s, { start: "2026-11-20T15:00:00Z", client: b, createdAt: "2026-11-06T15:00:00Z" });
    await appt(s, { start: "2026-11-05T15:00:00Z", client: cc });
    // A cancelled next booking doesn't count.
    await appt(s, { start: "2026-12-02T15:00:00Z", client: cc, status: "cancelled", createdAt: "2026-11-05T16:00:00Z" });
    const r = await get(s, "/reports/retention?from=2026-11-01&to=2026-11-30");
    expect(r.status).toBe(200);
    // Visits: A, B, C on the 3rd–5th and B again on the 20th; rebooked: A (same day), B on the 4th (the 20th was booked on the 6th? no: later day).
    expect(r.body.rebooking).toEqual({ visits: 4, rebooked: 1, rate: 0.25 });
    expect(r.body.retention).toMatchObject({ previousFrom: "2026-10-02", previousTo: "2026-10-31", previousClients: 2, returned: 1, rate: 0.5 });
    expect(r.body.newClients).toEqual({ clients: 2, returned: 1, rate: 0.5 });
    expect(r.body.byMonth).toEqual([{ month: "2026-11", visits: 4, rebooked: 1, rate: 0.25 }]);
  });
});

describe("no-shows", () => {
  it("no-shows out of the appointments that came to an end, by day (the salon's days, across the clocks going back), by stylist, the clients missing most", async () => {
    const s = await salon();
    await appt(s, { start: "2026-11-02T04:30:00Z", status: "no_show", client: s.ravi }); // 1 Nov 23:30 EST
    await appt(s, { start: "2026-11-02T05:30:00Z" }); // 2 Nov 00:30 EST
    await appt(s, { start: "2026-11-02T15:00:00Z", staff: 1 });
    await appt(s, { start: "2026-11-02T16:00:00Z", status: "no_show", client: s.ravi, staff: 1 });
    await appt(s, { start: "2026-11-02T17:00:00Z", status: "cancelled" });
    await appt(s, { start: "2026-11-02T18:00:00Z", status: "confirmed" });
    const r = await get(s, "/reports/no-shows?from=2026-11-01&to=2026-11-02");
    expect(r.body.totals).toEqual({ appointments: 5, completed: 2, noShows: 2, cancelled: 1, rate: 0.5 });
    expect(r.body.byDay.map((x: { date: string; appointments: number; noShows: number }) => [x.date, x.appointments, x.noShows])).toEqual([
      ["2026-11-01", 1, 1],
      ["2026-11-02", 4, 1],
    ]);
    expect(r.body.byStaff.map((x: { name: string; noShows: number; appointments: number; rate: number }) => [x.name, x.noShows, x.appointments, x.rate])).toEqual([
      ["Asha", 1, 3, 0.5],
      ["Bela", 1, 2, 0.5],
    ]);
    expect(r.body.topClients).toEqual([{ clientId: s.ravi, name: "Ravi", noShows: 2, appointments: 2 }]);
    expect((await get(s, `/reports/no-shows?from=2026-11-01&to=2026-11-02&staffId=${s.staff[1]}`)).body.totals).toMatchObject({ appointments: 2, noShows: 1 });
  });
});

describe("leads, campaigns, CSAT", () => {
  it("the lead funnel by stage (Phase 14's stages), won, lost and by source", async () => {
    const s = await salon();
    const st = await q("SELECT id, name, kind FROM lead_stages WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort", [s.tenantId]);
    const id = (name: string) => st.find((x: { name: string }) => x.name === name).id as string;
    const lead = (stage: string, source: string | null, at = new Date().toISOString(), clientId: string | null = null) =>
      q("INSERT INTO leads (tenant_id, name, stage_id, source, created_at, value, client_id) VALUES ($1, 'L', $2, $3, $4, 100, $5)", [s.tenantId, id(stage), source, at, clientId]);
    await lead("New", "instagram");
    await lead("New", "instagram");
    await lead("Contacted", "web");
    await lead("Interested", "web");
    await lead("Booked", "instagram", undefined, s.isha);
    await lead("Booked", null);
    await lead("Lost", "web");
    await lead("New", "web", "2025-01-01T00:00:00Z");
    const day = today();
    const r = (await get(s, `/reports/leads?from=${day}&to=${day}`)).body;
    expect(r.totals).toEqual({ leads: 7, won: 2, lost: 1, open: 4, converted: 1, winRate: 0.2857, value: "700.00" });
    expect(r.funnel.map((f: { name: string; reached: number }) => [f.name, f.reached])).toEqual([
      ["New", 6],
      ["Contacted", 4],
      ["Interested", 3],
      ["Booked", 2],
    ]);
    expect(r.funnel[1].fromPrevious).toBe(0.6667);
    expect(r.bySource).toEqual([
      { source: "instagram", leads: 3, won: 1, winRate: 0.3333 },
      { source: "web", leads: 3, won: 0, winRate: 0 },
      { source: null, leads: 1, won: 1, winRate: 1 },
    ]);
    expect(r.byStage.find((x: { name: string }) => x.name === "Lost")).toMatchObject({ kind: "lost", leads: 1, value: "100.00" });
  });

  it("campaign returns: sales and bookings within 30 days go to the last campaign message the client got", async () => {
    const s = await salon();
    const camp = async (name: string) => (await q("INSERT INTO campaigns (tenant_id, name, channel, body, status) VALUES ($1, $2, 'email', 'Hi', 'sent') RETURNING id", [s.tenantId, name]))[0].id as string;
    const x = await camp("Winter");
    const y = await camp("Holiday");
    const DAY = 86_400_000;
    const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
    const send = (cid: string, client: string, at: string, opened = false) =>
      q("INSERT INTO campaign_recipients (tenant_id, campaign_id, client_id, status, sent_at, opened_at) VALUES ($1, $2, $3, 'sent', $4, $5)", [s.tenantId, cid, client, at, opened ? at : null]);
    await send(x, s.isha, ago(10), true);
    await send(x, s.ravi, ago(10));
    await send(y, s.isha, ago(5));
    // Isha buys today (Holiday was her last message), Ravi buys today (Winter), Zed got nothing.
    await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await sell(s, { clientId: s.ravi, items: [cut(s)], tip: "10", payments: [{ method: "cash", amount: "575" }] });
    await sell(s, { clientId: s.zed, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    // A sale 40 days after the message is not the campaign's.
    const late = await sell(s, { clientId: s.ravi, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    await dated(late.id, ago(-30));
    await appt(s, { start: new Date(Date.now() + 3 * DAY).toISOString(), client: s.ravi, status: "confirmed" });
    const res = await get(s, `/reports/campaigns?from=${localDate(Date.now() - 11 * DAY, TZ)}&to=${today()}`);
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    const r = res.body;
    expect(r.windowDays).toBe(30);
    const row = (id: string) => r.data.find((d: { campaignId: string }) => d.campaignId === id);
    expect(row(x)).toMatchObject({ name: "Winter", channel: "email", sent: 2, opened: 1, openRate: 0.5, bookings: 1, buyers: 1, sales: 1, revenue: "575.00", revenuePerMessage: "287.50", conversion: 0.5 });
    expect(row(y)).toMatchObject({ name: "Holiday", sent: 1, bookings: 0, buyers: 1, sales: 1, revenue: "565.00" });
    expect(r.totals).toMatchObject({ campaigns: 2, sent: 3, revenue: "1140.00", sales: 2 });
  });

  it("CSAT from reviews: average, share of 4 and 5 stars, by stylist and month", async () => {
    const s = await salon();
    const review = (rating: number, staff: number | null, at = new Date().toISOString(), source = "web") =>
      q("INSERT INTO reviews (tenant_id, rating, staff_id, created_at, source) VALUES ($1, $2, $3, $4, $5)", [s.tenantId, rating, staff === null ? null : s.staff[staff], at, source]);
    await review(5, 0);
    await review(4, 0);
    await review(2, 1, undefined, "whatsapp");
    await review(1, null, "2025-01-01T00:00:00Z");
    await q("UPDATE reviews SET deleted_at = now() WHERE tenant_id = $1 AND rating = 1", [s.tenantId]);
    await review(3, 1);
    const day = today();
    const r = (await get(s, `/reports/csat?from=${day}&to=${day}`)).body;
    expect(r.totals).toEqual({ reviews: 4, average: 3.5, csat: 0.5 });
    expect(r.distribution).toEqual([
      { rating: 5, reviews: 1 },
      { rating: 4, reviews: 1 },
      { rating: 3, reviews: 1 },
      { rating: 2, reviews: 1 },
      { rating: 1, reviews: 0 },
    ]);
    expect(r.byStaff.map((x: { name: string; reviews: number; average: number; csat: number }) => [x.name, x.reviews, x.average, x.csat])).toEqual([
      ["Asha", 2, 4.5, 1],
      ["Bela", 2, 2.5, 0],
    ]);
    expect(r.bySource.find((x: { source: string }) => x.source === "whatsapp")).toMatchObject({ reviews: 1, average: 2 });
    expect((await get(s, `/reports/csat?from=${day}&to=${day}&staffId=${s.staff[0]}`)).body.totals).toEqual({ reviews: 2, average: 4.5, csat: 1 });
  });
});

describe("commissions and Z-reports under /reports", () => {
  it("the commission report is Phase 8's: everyone's for owners, a stylist's own only, nothing for the front desk", async () => {
    const s = await salon();
    await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { commissionServicePct: "40" } });
    await sell(s, { items: [cut(s), cut(s, 1)], payments: [{ method: "cash", amount: "1130" }] });
    const period = today().slice(0, 7);
    const mine = await get(s, `/reports/commissions?period=${period}`);
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual((await get(s, `/commissions/report?period=${period}`)).body);
    expect(mine.body.data.find((x: { staffId: string }) => x.staffId === s.staff[0]).commission).toBe("200.00");
    const stylist = await joinAs(h, s.token, "staff");
    expect((await get(stylist, `/reports/commissions?period=${period}`)).body.data).toEqual([]);
    await q("UPDATE staff SET user_id = (SELECT id FROM users WHERE email = $1) WHERE id = $2", [stylist.email, s.staff[0]]);
    const own = await get(stylist, `/reports/commissions?period=${period}`);
    expect(own.body.data.map((x: { name: string }) => x.name)).toEqual(["Asha"]);
    // Their own commission only: no other report.
    for (const p of ["revenue", "services", "products", "staff", "clients", "retention", "no-shows", "leads", "campaigns", "csat", "z-report"]) expect([p, (await get(stylist, `/reports/${p}`)).status]).toEqual([p, 403]);
    const rec = await joinAs(h, s.token, "receptionist");
    expect((await get(rec, `/reports/commissions?period=${period}`)).status).toBe(403);
    expect((await get(rec, "/reports/z-report")).status).toBe(403);
    const csv = await get(s, `/reports/commissions?period=${period}&format=csv`);
    expect(csv.headers["content-disposition"]).toBe(`attachment; filename="commissions-${period}.csv"`);
    expect(csv.body).toContain("Staff,Service %,Product %,Sales,Services,Products,Commission,Paid,Owed\r\nAsha,40,0,1,500.00,0.00,200.00,0.00,200.00\r\n");
    expect((await get(s, "/reports/commissions?period=2026-13")).status).toBe(400);
  });

  it("a register session of another salon is not found", async () => {
    const s = await salon();
    const other = await salon();
    const open = await call(h, "POST", "/register-sessions", { token: other.token, body: { openingCash: "50" } });
    expect((await get(s, `/reports/z-report?sessionId=${open.body.id}`)).status).toBe(404);
    expect((await get(s, `/reports/z-report?from=${today()}&to=${today()}`)).body.data).toEqual([]);
    const zr = await get(other, `/reports/z-report?sessionId=${open.body.id}&format=xlsx`);
    expect(zr.status).toBe(200);
  });
});

describe("every report", () => {
  const ALL = ["revenue", "services", "products", "staff", "clients", "retention", "no-shows", "leads", "campaigns", "csat", "z-report"];

  it("a salon with nothing sees nothing of a busy salon's", async () => {
    const busy = await salon();
    await sell(busy, { clientId: busy.isha, items: [cut(busy)], payments: [{ method: "cash", amount: "565" }] });
    await appt(busy, { start: new Date(Date.now() - 7_200_000).toISOString(), status: "no_show" });
    await q("INSERT INTO reviews (tenant_id, rating) VALUES ($1, 5)", [busy.tenantId]);
    await q("INSERT INTO leads (tenant_id, name) VALUES ($1, 'L')", [busy.tenantId]);
    await q("SELECT app_rpt_refresh()");
    const empty = await salon();
    const day = today();
    const r = async (p: string) => (await get(empty, `/reports/${p}?from=${day}&to=${day}`)).body;
    expect((await r("revenue")).totals.gross).toBe("0.00");
    expect((await r("services")).data).toEqual([]);
    expect((await r("products")).data).toEqual([]);
    expect((await r("staff")).data.every((x: { bookedMinutes: number; net: string }) => x.bookedMinutes === 0 && x.net === "0.00")).toBe(true);
    expect((await r("clients")).range.activeClients).toBe(0);
    expect((await r("clients")).lifetime.clients).toBe(0);
    expect((await r("retention")).rebooking.visits).toBe(0);
    expect((await r("no-shows")).totals.noShows).toBe(0);
    expect((await r("leads")).totals.leads).toBe(0);
    expect((await r("campaigns")).data).toEqual([]);
    expect((await r("csat")).totals.reviews).toBe(0);
    expect((await r("z-report")).data).toEqual([]);
  });

  it("each module off hides its reports; managers read them all", async () => {
    const s = await salon();
    const mgr = await joinAs(h, s.token, "manager");
    for (const p of ALL) expect([p, (await get(mgr, `/reports/${p}`)).status]).toEqual([p, 200]);
    await offModule(s, "crm");
    for (const p of ["clients", "leads"]) expect([p, (await get(s, `/reports/${p}`)).body.error?.code]).toEqual([p, "MODULE_DISABLED"]);
    await offModule(s, "bookings");
    for (const p of ["staff", "retention", "no-shows"]) expect([p, (await get(s, `/reports/${p}`)).body.error?.code]).toEqual([p, "MODULE_DISABLED"]);
    await offModule(s, "notifications");
    expect((await get(s, "/reports/campaigns")).body.error?.code).toBe("MODULE_DISABLED");
    expect((await get(s, "/reports/csat")).status).toBe(200);
    expect((await get(s, "/reports/revenue")).status).toBe(200);
  });

  it("each downloads as CSV and as XLSX", async () => {
    const s = await salon();
    await sell(s, { clientId: s.isha, items: [cut(s)], payments: [{ method: "cash", amount: "565" }] });
    const day = today();
    for (const p of ALL) {
      const csv = await get(s, `/reports/${p}?from=${day}&to=${day}&format=csv`);
      expect([p, csv.status, csv.headers["content-type"]]).toEqual([p, 200, "text/csv; charset=utf-8"]);
      expect(csv.headers["content-disposition"]).toBe(`attachment; filename="${p === "z-report" ? "z-reports" : p}-${day}-${day}.csv"`);
      expect((csv.body as string).startsWith("﻿")).toBe(true);
      const file = await h.app.inject({ method: "GET", url: `/api/v1/reports/${p}?from=${day}&to=${day}&format=xlsx`, headers: { authorization: `Bearer ${s.token}` } });
      expect([p, file.statusCode]).toEqual([p, 200]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(file.rawPayload as unknown as ArrayBuffer);
      expect(wb.worksheets.length).toBeGreaterThan(0);
    }
    const sv = await h.app.inject({ method: "GET", url: `/api/v1/reports/services?from=${day}&to=${day}&format=xlsx`, headers: { authorization: `Bearer ${s.token}` } });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(sv.rawPayload as unknown as ArrayBuffer);
    const ws = wb.getWorksheet("Services")!;
    expect((ws.getRow(1).values as unknown[]).slice(1)).toEqual(["Service", "Category", "Appointments done", "Sold", "Refunded", "Gross", "Refunds", "Net", "Net before tax", "Share"]);
    expect(["A2", "B2", "C2", "D2", "F2", "H2", "I2", "J2"].map((k) => ws.getCell(k).value)).toEqual(["Cut", null, 0, 1, 565, 565, 500, 1]);
    expect(ws.getCell("F2").numFmt).toBe("#,##0.00");
    expect(ws.getCell("J2").numFmt).toBe("0.0%");
  });
});
