// Phase 15 (Dev B): GET /reports/dashboard, the home page. The right numbers for a fixed "now" (the service with a set
// clock: today's appointments, revenue today and its week, new clients, no-show rate, lead sources, reviews, the week
// calendar, the month's goals from the stylists' targets), the salon's days across both of Toronto's clock changes,
// another salon's rows never counted, what each role sees (money only with reports.all; staff only their own diary),
// modules off, and the CSV / XLSX downloads.
import { ALL_MODULES, effectivePermissions, type Role } from "@salon/shared";
import ExcelJS from "exceljs";
import type { TenantAuth } from "../src/common/auth-context";
import { DashboardService, type DashboardView } from "../src/modules/insights/dashboard.service";
import { ReportsService } from "../src/modules/reports/reports.service";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
let svc: DashboardService;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(DashboardService);
});
afterAll(async () => {
  await h.close();
});

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;

async function salon(timezone = "Asia/Kolkata") {
  const o = await register(h, { timezone });
  const [m] = await q("SELECT m.tenant_id, m.id, m.user_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]);
  const tenantId = m.tenant_id as string;
  const branchId = (await q("SELECT id FROM branches WHERE tenant_id = $1 LIMIT 1", [tenantId]))[0].id as string;
  const serviceId = (await q("INSERT INTO services (tenant_id, name, duration_min) VALUES ($1, 'Cut', 30) RETURNING id", [tenantId]))[0].id as string;
  return { ...o, tenantId, branchId, serviceId, userId: m.user_id as string, membershipId: m.id as string };
}
type Salon = Awaited<ReturnType<typeof salon>>;

/** What the guard would hand the service for a member of this role (all modules the salon has on). */
async function auth(s: Salon, role: Role = "owner", staffId: string | null = null): Promise<TenantAuth> {
  const [t] = await q("SELECT enabled_modules FROM tenants WHERE id = $1", [s.tenantId]);
  return { userId: s.userId, sessionId: "x", tenantId: s.tenantId, membershipId: s.membershipId, role, perms: effectivePermissions(role, null), staffId, modules: t.enabled_modules, ip: "127.0.0.1" };
}
const view = async (s: Salon, now: string, role: Role = "owner", week = 0, staffId: string | null = null) => svc.view(await auth(s, role, staffId), { week }, Date.parse(now));

const stylist = async (s: Salon, name: string, target: string | null = null) =>
  (await q("INSERT INTO staff (tenant_id, name, monthly_target) VALUES ($1, $2, $3) RETURNING id", [s.tenantId, name, target]))[0].id as string;

let seq = 0;
/** An appointment starting at `at` (30 minutes), with one service by `staffId` when given. */
async function appt(s: Salon, at: string, status = "confirmed", staffId?: string, clientId?: string) {
  const ends = new Date(Date.parse(at) + 30 * 60_000).toISOString();
  const [a] = await q(
    "INSERT INTO appointments (tenant_id, branch_id, ref_code, status, starts_at, ends_at, client_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    [s.tenantId, s.branchId, `D15${process.pid % 1000}${++seq}`, status, at, ends, clientId ?? null],
  );
  if (staffId)
    await q("INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min) VALUES ($1, $2, $3, $4, $5, $6, 30)", [
      s.tenantId,
      a.id,
      s.serviceId,
      staffId,
      at,
      ends,
    ]);
  return a.id as string;
}
/**
 * A sale paid in full at `at` (total tax included, in major units): one service line of that total (by `staffId` when
 * given; `type` another kind of line, e.g. a wallet top-up), paid by `method`, and a refund on that line when given.
 */
async function sale(s: Salon, at: string, total: string, over: { tax?: string; staffId?: string; refund?: string; refundAt?: string; type?: string; method?: string } = {}) {
  const [x] = await q(
    "INSERT INTO sales (tenant_id, branch_id, status, subtotal, total, paid_total, closed_at, created_at) VALUES ($1, $2, 'paid', $3, $3, $3, $4, $4) RETURNING id",
    [s.tenantId, s.branchId, total, at],
  );
  const [line] = await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, tax, staff_id) VALUES ($1, $2, $6, 'Cut', $3, $3, $4, $5) RETURNING id", [
    s.tenantId,
    x.id,
    total,
    over.tax ?? "0",
    over.staffId ?? null,
    over.type ?? "service",
  ]);
  const [p] = await q("INSERT INTO payments (tenant_id, sale_id, method, amount, created_at) VALUES ($1, $2, $5, $3, $4) RETURNING id", [s.tenantId, x.id, total, at, over.method ?? "cash"]);
  if (over.refund) await q("INSERT INTO refunds (tenant_id, payment_id, sale_item_id, amount, created_at) VALUES ($1, $2, $3, $4, $5)", [s.tenantId, p.id, line.id, over.refund, over.refundAt ?? at]);
  return x.id as string;
}
const client = (s: Salon, at: string) => q("INSERT INTO clients (tenant_id, first_name, created_at) VALUES ($1, 'Riya', $2) RETURNING id", [s.tenantId, at]);
const lead = (s: Salon, at: string, source: string | null) => q("INSERT INTO leads (tenant_id, name, source, created_at) VALUES ($1, 'Lead', $2, $3)", [s.tenantId, source, at]);
const review = (s: Salon, at: string, rating: number) => q("INSERT INTO reviews (tenant_id, rating, created_at) VALUES ($1, $2, $3)", [s.tenantId, rating, at]);
async function modules(s: Salon, off: string[]) {
  await q("UPDATE tenants SET enabled_modules = $2 WHERE id = $1", [s.tenantId, ALL_MODULES.filter((m) => !off.includes(m))]);
  for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
}
const get = (s: { token: string }, path: string) => call(h, "GET", path, { token: s.token });
async function download(s: { token: string }, path: string) {
  const r = await h.app.inject({ method: "GET", url: `/api/v1${path}`, headers: { authorization: `Bearer ${s.token}`, origin: "http://localhost:5173" } });
  return { status: r.statusCode, headers: r.headers, text: r.body, raw: r.rawPayload };
}

// Kolkata is UTC+5:30: "now" is noon on Tuesday 2026-11-10, a day that runs 2026-11-09T18:30Z → 2026-11-10T18:30Z.
const NOW = "2026-11-10T06:30:00Z";
const at = (local: string) => new Date(Date.parse(`${local}+05:30`)).toISOString();

describe("GET /reports/dashboard: the numbers", () => {
  it("counts today, the week, revenue, new clients, no-shows, leads, reviews and goals in the salon's days", async () => {
    const s = await salon();
    const asha = await stylist(s, "Asha", "30000.00");
    await stylist(s, "Ben"); // no target: not in the goals
    const riya = (await client(s, at("2026-11-10T09:00")))[0].id as string;
    await client(s, at("2026-11-10T10:00"));
    await client(s, at("2026-11-01T10:00")); // the 7 days before
    await client(s, at("2026-10-20T10:00")); // older: neither

    // Today: one of each.
    await appt(s, at("2026-11-10T09:00"), "completed", asha, riya);
    await appt(s, at("2026-11-10T10:00"), "no_show", asha);
    await appt(s, at("2026-11-10T11:00"), "checked_in", asha);
    await appt(s, at("2026-11-10T14:00"), "confirmed", asha);
    await appt(s, at("2026-11-10T15:00"), "cancelled", asha);
    // Not today: 23:45 the night before, 00:15 the next morning; one on the same day last week.
    await appt(s, at("2026-11-09T23:45"), "completed", asha);
    await appt(s, at("2026-11-11T00:15"), "confirmed", asha);
    await appt(s, at("2026-11-03T12:00"), "confirmed", asha);

    // Revenue: 1180.00 today (180.00 of it tax), 100.00 given back today on last week's 500.00, 200.00 the night before.
    await sale(s, at("2026-11-10T09:30"), "1180.00", { tax: "180.00", staffId: asha });
    await sale(s, at("2026-11-03T12:30"), "500.00", { refund: "100.00", refundAt: at("2026-11-10T10:00") });
    await sale(s, at("2026-11-09T23:30"), "200.00");

    await lead(s, at("2026-11-02T10:00"), "instagram");
    await lead(s, at("2026-11-05T10:00"), "instagram");
    await lead(s, at("2026-11-06T10:00"), null);
    await lead(s, at("2026-10-31T23:00"), "walk_in"); // last month
    await review(s, at("2026-11-10T10:00"), 5);
    await review(s, at("2026-11-01T10:00"), 4);
    await review(s, at("2026-10-01T10:00"), 1); // more than 30 days ago

    // Another salon's rows on the same days are never counted.
    const other = await salon();
    const oStaff = await stylist(other, "Other", "1000.00");
    await appt(other, at("2026-11-10T10:00"), "no_show", oStaff);
    await sale(other, at("2026-11-10T10:00"), "9999.00", { staffId: oStaff });
    await client(other, at("2026-11-10T10:00"));
    await lead(other, at("2026-11-05T10:00"), "facebook");
    await review(other, at("2026-11-10T10:00"), 1);

    const d = await view(s, NOW);
    expect(d).toMatchObject({ today: "2026-11-10", timezone: "Asia/Kolkata", currency: expect.any(String) });
    expect(d.can).toEqual({ money: true, appointments: "all", clients: true, leads: true, reviews: true, noShows: true, goals: true });
    expect(d.appointments).toMatchObject({ booked: 4, upcoming: 1, inSalon: 1, completed: 1, noShow: 1, cancelled: 1, sameDayLastWeek: 1 });
    expect(d.appointments!.last7.map((x) => x.count)).toEqual([0, 0, 0, 0, 0, 1, 4]);
    expect(d.appointments!.items.map((x) => x.status)).toEqual(["completed", "no_show", "checked_in", "confirmed"]);
    expect(d.appointments!.items[0]).toMatchObject({ client: "Riya", services: ["Cut"], staff: ["Asha"] });

    expect(d.revenue).toMatchObject({ today: "1080.00", sameDayLastWeek: "500.00", salesToday: 1 });
    expect(d.revenue!.week).toHaveLength(7);
    expect(d.revenue!.week.slice(-2)).toEqual([
      { date: "2026-11-09", amount: "200.00" },
      { date: "2026-11-10", amount: "1080.00" },
    ]);
    expect(d.revenue!.month).toHaveLength(30);
    expect(d.revenue!.year).toHaveLength(12);
    expect(d.revenue!.year[11]).toEqual({ month: "2026-11", amount: "1780.00" });
    expect(d.revenue!.year[0]!.month).toBe("2025-12");

    expect(d.newClients).toMatchObject({ last7: 2, previous7: 1 });
    expect(d.noShowRate).toEqual({ last30: 0.3333, previous30: null }); // 1 no-show ÷ (2 completed + 1 no-show)
    expect(d.leadSources).toEqual({
      month: "2026-11",
      sources: [
        { source: "instagram", count: 2 },
        { source: "other", count: 1 },
      ],
    });
    expect(d.reviews).toEqual({
      count: 2,
      average: 4.5,
      byRating: [
        { rating: 5, count: 1 },
        { rating: 4, count: 1 },
        { rating: 3, count: 0 },
        { rating: 2, count: 0 },
        { rating: 1, count: 0 },
      ],
    });
    // Monday 9th to Sunday 15th; cancelled ones are not on the calendar.
    expect(d.week!.start).toBe("2026-11-09");
    expect(d.week!.days.map((x) => x.count)).toEqual([1, 4, 1, 0, 0, 0, 0]);
    expect(d.week!.days[1]!.items).toHaveLength(3);
    // Goals: Asha's 30000.00 for November; her sales before tax so far 1000.00.
    expect(d.goals).toEqual({
      month: "2026-11",
      from: "2026-11-01",
      to: "2026-11-30",
      target: "30000.00",
      sales: "1000.00",
      attainment: 0.0333,
      staff: [{ staffId: asha, name: "Asha", target: "30000.00", sales: "1000.00", attainment: 0.0333 }],
    });

    // Another week.
    const next = await view(s, NOW, "owner", 1);
    expect(next.week!.start).toBe("2026-11-16");
    expect(next.week!.days.every((x) => x.count === 0)).toBe(true);
    const prev = await view(s, NOW, "owner", -1);
    expect(prev.week!.days.map((x) => x.count)).toEqual([0, 1, 0, 0, 0, 0, 0]);
  });

  it("answers zeros, not blanks, for a new salon, and no goals without targets", async () => {
    const s = await salon();
    const d = await view(s, NOW);
    expect(d.appointments).toMatchObject({ booked: 0, upcoming: 0, items: [] });
    expect(d.revenue).toMatchObject({ today: "0.00", sameDayLastWeek: "0.00", salesToday: 0 });
    expect(d.revenue!.week.every((x) => x.amount === "0.00")).toBe(true);
    expect(d.newClients).toMatchObject({ last7: 0, previous7: 0 });
    expect(d.noShowRate).toEqual({ last30: null, previous30: null });
    expect(d.reviews).toMatchObject({ count: 0, average: null });
    expect(d.leadSources).toEqual({ month: "2026-11", sources: [] });
    expect(d.goals).toBeNull();
  });

  it("follows the salon's clock across both of Toronto's changes (23 and 25 hour days)", async () => {
    const s = await salon("America/Toronto");
    const st = await stylist(s, "Asha");
    // 2026-03-08 (clocks go forward at 02:00): the day runs 05:00Z → 04:00Z next day.
    await appt(s, "2026-03-08T04:30:00Z", "confirmed", st); // 23:30 on the 7th
    await appt(s, "2026-03-08T05:30:00Z", "confirmed", st); // 00:30
    await appt(s, "2026-03-09T03:30:00Z", "confirmed", st); // 23:30
    await appt(s, "2026-03-09T04:30:00Z", "confirmed", st); // 00:30 on the 9th
    await sale(s, "2026-03-08T04:30:00Z", "10.00");
    await sale(s, "2026-03-09T03:30:00Z", "20.00");
    const spring = await view(s, "2026-03-08T16:00:00Z");
    expect(spring.today).toBe("2026-03-08");
    expect(spring.appointments!.booked).toBe(2);
    expect(spring.revenue!.today).toBe("20.00");
    expect(spring.revenue!.week.slice(-2)).toEqual([
      { date: "2026-03-07", amount: "10.00" },
      { date: "2026-03-08", amount: "20.00" },
    ]);
    expect(spring.week!.start).toBe("2026-03-02");
    expect(spring.week!.days.slice(5).map((x) => x.count)).toEqual([1, 2]);

    // 2026-11-01 (clocks go back at 02:00): the day runs 04:00Z → 05:00Z next day.
    await appt(s, "2026-11-01T03:30:00Z", "confirmed", st); // 23:30 on Oct 31
    await appt(s, "2026-11-01T04:30:00Z", "confirmed", st); // 00:30
    await appt(s, "2026-11-02T04:30:00Z", "confirmed", st); // 23:30
    await appt(s, "2026-11-02T05:30:00Z", "confirmed", st); // 00:30 on the 2nd
    await sale(s, "2026-11-02T04:30:00Z", "30.00");
    await sale(s, "2026-11-02T05:30:00Z", "40.00");
    const fall = await view(s, "2026-11-01T17:00:00Z");
    expect(fall.today).toBe("2026-11-01");
    expect(fall.appointments!.booked).toBe(2);
    expect(fall.revenue!.today).toBe("30.00");
    // Late evening on the 1st, UTC is already the 2nd: still the salon's 1st.
    expect((await view(s, "2026-11-02T04:45:00Z")).today).toBe("2026-11-01");
  });
});

describe("GET /reports/dashboard: who sees what", () => {
  it("gives owners everything, the front desk no money, and staff only their own day", async () => {
    const s = await salon();
    const front = await joinAs(h, s.token, "receptionist");
    const manager = await joinAs(h, s.token, "manager");
    const mine = await joinAs(h, s.token, "staff");
    const unlinked = await joinAs(h, s.token, "staff");
    const asha = await stylist(s, "Asha", "1000.00");
    const ben = await stylist(s, "Ben");
    await q("UPDATE memberships SET staff_id = $2 WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $3)", [s.tenantId, asha, mine.email]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    // Now: always the salon's today whatever the time the test runs.
    const now = new Date().toISOString();
    await appt(s, now, "confirmed", asha);
    await appt(s, now, "confirmed", ben);
    await sale(s, now, "250.00", { staffId: asha });

    const own = await get(s, "/reports/dashboard");
    expect(own.status).toBe(200);
    expect(own.body.revenue.today).toBe("250.00");
    expect(own.body.appointments.booked).toBe(2);
    expect(own.body.goals.target).toBe("1000.00");

    const mgr = await get(manager, "/reports/dashboard");
    expect(mgr.status).toBe(200);
    expect(mgr.body.can.money).toBe(true);
    expect(mgr.body.revenue.today).toBe("250.00");

    const desk = await get(front, "/reports/dashboard");
    expect(desk.status).toBe(200);
    expect(desk.body.can).toEqual({ money: false, appointments: "all", clients: true, leads: true, reviews: true, noShows: false, goals: false });
    expect(desk.body).toMatchObject({ revenue: null, noShowRate: null, goals: null });
    expect(desk.body.appointments.booked).toBe(2);
    expect(JSON.stringify(desk.body)).not.toContain("250.00");

    const st = await get(mine, "/reports/dashboard");
    expect(st.status).toBe(200);
    expect(st.body.can).toEqual({ money: false, appointments: "own", clients: false, leads: false, reviews: false, noShows: false, goals: false });
    expect(st.body).toMatchObject({ revenue: null, newClients: null, noShowRate: null, leadSources: null, reviews: null, goals: null });
    expect(st.body.appointments.booked).toBe(1);
    expect(st.body.appointments.items.map((x: { staff: string[] }) => x.staff)).toEqual([["Asha"]]);
    expect(st.body.week.days.reduce((n: number, x: { count: number }) => n + x.count, 0)).toBe(1);
    expect(JSON.stringify(st.body)).not.toContain("250.00");

    // A staff login not linked to a stylist has no appointments of its own.
    const none = await get(unlinked, "/reports/dashboard");
    expect(none.status).toBe(200);
    expect(none.body.appointments.booked).toBe(0);

    // Another salon's owner sees none of it.
    const other = await salon();
    const o = await get(other, "/reports/dashboard");
    expect(o.body.appointments.booked).toBe(0);
    expect(o.body.revenue.today).toBe("0.00");

    expect((await call(h, "GET", "/reports/dashboard")).status).toBe(401);
    expect((await get(s, "/reports/dashboard?week=200")).status).toBe(400);
    expect((await get(s, "/reports/dashboard?format=pdf")).status).toBe(400);
  });

  it("leaves out what a switched-off module holds", async () => {
    const s = await salon();
    await modules(s, ["pos"]);
    let d = (await get(s, "/reports/dashboard")).body as DashboardView;
    expect(d.can).toMatchObject({ money: false, goals: false, appointments: "all", noShows: true });
    expect(d).toMatchObject({ revenue: null, goals: null });
    await modules(s, ["bookings"]);
    d = (await get(s, "/reports/dashboard")).body;
    expect(d.can).toMatchObject({ money: true, appointments: null, reviews: false, noShows: false, goals: false });
    expect(d).toMatchObject({ appointments: null, week: null, noShowRate: null, reviews: null, goals: null });
    expect(d.revenue).not.toBeNull();
    await modules(s, ["crm"]);
    d = (await get(s, "/reports/dashboard")).body;
    expect(d.can).toMatchObject({ clients: false, leads: false });
    expect(d).toMatchObject({ newClients: null, leadSources: null });
    await modules(s, [...ALL_MODULES]);
    const r = await get(s, "/reports/dashboard");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ appointments: null, revenue: null, newClients: null, leadSources: null, reviews: null, week: null, goals: null });
  });
});

describe("GET /reports/dashboard?format=csv|xlsx", () => {
  it("downloads what the member may see", async () => {
    const s = await salon();
    const front = await joinAs(h, s.token, "receptionist");
    await sale(s, new Date().toISOString(), "75.50");

    const csv = await download(s, "/reports/dashboard?format=csv");
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(String(csv.headers["content-disposition"])).toMatch(/dashboard-\d{4}-\d{2}-\d{2}\.csv/);
    expect(csv.text).toContain("Revenue today");
    expect(csv.text).toContain("75.50");

    const xlsx = await download(s, "/reports/dashboard?format=xlsx");
    expect(xlsx.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.raw as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Today", "Today's appointments", "Revenue by day", "Week", "Lead sources"]);

    const desk = await download(front, "/reports/dashboard?format=csv");
    expect(desk.status).toBe(200);
    expect(desk.text).not.toContain("Revenue");
    expect(desk.text).not.toContain("75.50");
  });
});

// Review fixes (Phase 15 review).
describe("GET /reports/dashboard: review fixes", () => {
  it("goals: only targets above 0 count; with none, goals is null", async () => {
    const s = await salon();
    await stylist(s, "Zero", "0");
    await stylist(s, "None");
    expect((await view(s, NOW)).goals).toBeNull();
    const asha = await stylist(s, "Asha", "500.00");
    const off = await stylist(s, "Gone", "900.00");
    await q("UPDATE staff SET is_active = false WHERE id = $1", [off]);
    const g = (await view(s, NOW)).goals!;
    expect(g.target).toBe("500.00");
    expect(g.staff.map((x) => x.staffId)).toEqual([asha]);
  });

  it("goals' one query gives the staff report's sales before tax (Dev A's ReportsService.staff), stylist by stylist", async () => {
    const s = await salon();
    const asha = await stylist(s, "Asha", "30000.00");
    const ben = await stylist(s, "Ben", "20000.00");
    await stylist(s, "Cara", "1000.00"); // no sales
    // Taxed lines, a refund on a line given back later in the month, credit lines, a sale last month and next.
    await sale(s, at("2026-11-02T10:00:00"), "1180.00", { tax: "180.00", staffId: asha });
    const x = await sale(s, at("2026-11-03T10:00:00"), "590.00", { tax: "90.00", staffId: ben });
    const [line] = await q("SELECT id FROM sale_items WHERE sale_id = $1", [x]);
    const [pay] = await q("SELECT id FROM payments WHERE sale_id = $1", [x]);
    await q("INSERT INTO refunds (tenant_id, payment_id, sale_item_id, amount, created_at) VALUES ($1, $2, $3, '118.00', $4)", [s.tenantId, pay.id, line.id, at("2026-11-09T10:00:00")]);
    const y = await sale(s, at("2026-11-04T10:00:00"), "333.33", { tax: "50.85", staffId: asha });
    await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, staff_id) VALUES ($1, $2, 'wallet', 'Top-up', 500, 500, $3)", [s.tenantId, y, asha]);
    await q("INSERT INTO sale_items (tenant_id, sale_id, item_type, name, unit_price, total, staff_id) VALUES ($1, $2, 'product', 'Oil', 100, 100, $3)", [s.tenantId, y, ben]);
    await sale(s, at("2026-10-31T22:00:00"), "999.00", { staffId: asha });
    await sale(s, at("2026-12-01T09:00:00"), "999.00", { staffId: asha });

    const g = (await view(s, NOW)).goals!;
    const reports = h.app.get(ReportsService);
    const r = await reports.staff(await auth(s), { from: g.from, to: g.to, format: "json" });
    for (const st of g.staff) expect([st.name, st.sales]).toEqual([st.name, r.data.find((d) => d.staffId === st.staffId)!.netBeforeTax]);
    const total = g.staff.reduce((n, st) => n + Math.round(Number(st.sales) * 100), 0);
    expect(fromCentsTest(total)).toBe(g.sales);
    expect(g.sales).toBe(r.totals.netBeforeTax);
    expect(g.staff.map((x) => x.sales)).toEqual(["1282.48", "500.00", "0.00"]);
  });

  it("GET /reports/dashboard/week: the calendar alone, with the dashboard's rules", async () => {
    const s = await salon();
    const front = await joinAs(h, s.token, "receptionist");
    const mine = await joinAs(h, s.token, "staff");
    const asha = await stylist(s, "Asha");
    const ben = await stylist(s, "Ben");
    await q("UPDATE memberships SET staff_id = $2 WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $3)", [s.tenantId, asha, mine.email]);
    for (const k of await h.redis.keys(`mc:${s.tenantId}:*`)) await h.redis.del(k);
    const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await appt(s, nextWeek, "confirmed", asha);
    await appt(s, nextWeek, "confirmed", ben);
    await appt(s, nextWeek, "cancelled");

    const sum = (b: { week: { days: Array<{ count: number }> } }) => b.week.days.reduce((n, x) => n + x.count, 0);
    const o = await get(s, "/reports/dashboard/week?week=1");
    expect(o.status).toBe(200);
    expect(Object.keys(o.body).sort()).toEqual(["timezone", "today", "week"]);
    expect(o.body.week.days).toHaveLength(7);
    expect(sum(o.body)).toBe(2);
    expect(sum((await get(front, "/reports/dashboard/week?week=1")).body)).toBe(2);
    const own = await get(mine, "/reports/dashboard/week?week=1");
    expect(sum(own.body)).toBe(1);
    expect(own.body.week.days.flatMap((d: { items: Array<{ staff: string[] }> }) => d.items.map((i) => i.staff))).toEqual([["Asha"]]);
    expect(sum((await get(s, "/reports/dashboard/week?week=0")).body)).toBe(0);
    for (const bad of ["105", "-105", "x"]) expect((await get(s, `/reports/dashboard/week?week=${bad}`)).status).toBe(400);
    expect((await call(h, "GET", "/reports/dashboard/week")).status).toBe(401);
    await modules(s, ["bookings"]);
    expect((await get(s, "/reports/dashboard/week")).body.week).toBeNull();
  });

  it("revenue: a 1000 wallet top-up, then a 1000 visit paid from the wallet, is 1000 of revenue, not 2000", async () => {
    const s = await salon();
    await sale(s, at("2026-11-10T09:00:00"), "1000.00", { type: "wallet" });
    await sale(s, at("2026-11-10T11:00:00"), "1000.00", { method: "wallet" });
    const d = await view(s, NOW);
    expect(d.revenue!.today).toBe("1000.00");
    expect(d.revenue!.week.at(-1)).toEqual({ date: "2026-11-10", amount: "1000.00" });
    expect(d.revenue!.month.at(-1)!.amount).toBe("1000.00");
    expect(d.revenue!.year.at(-1)).toEqual({ month: "2026-11", amount: "1000.00" });
    expect(d.revenue!.salesToday).toBe(1);
  });

  it("the week calendar: counts every appointment of a day but lists its first three, in order", async () => {
    const s = await salon();
    const st = await stylist(s, "Asha");
    for (const h0 of ["15:00", "09:00", "12:00", "10:00", "18:00"]) await appt(s, at(`2026-11-12T${h0}:00`), "confirmed", st);
    const d = await view(s, NOW);
    const thu = d.week!.days[3]!;
    expect(thu.count).toBe(5);
    expect(thu.items.map((i) => i.startsAt)).toEqual([at("2026-11-12T09:00:00"), at("2026-11-12T10:00:00"), at("2026-11-12T12:00:00")]);
  });
});

const fromCentsTest = (c: number) => (c / 100).toFixed(2);

describe("GET /reports/dashboard/week: coverage (QA gap)", () => {
  const week = async (s: Salon, now: string, w: number, role: Role = "owner", staffId: string | null = null) => svc.weekView(await auth(s, role, staffId), { week: w }, Date.parse(now));

  it("±104 weeks answer, ±105 are refused; the front desk sees the salon's week, a stylist their own", async () => {
    const s = await salon();
    for (const w of [104, -104]) expect((await get(s, `/reports/dashboard/week?week=${w}`)).status).toBe(200);
    for (const w of [105, -105]) expect((await get(s, `/reports/dashboard/week?week=${w}`)).body.error.code).toBe("VALIDATION_ERROR");
    const far = (await get(s, "/reports/dashboard/week?week=104")).body;
    expect(far.week.days).toHaveLength(7);
    const asha = await stylist(s, "Asha");
    const ben = await stylist(s, "Ben");
    await appt(s, at("2026-11-11T10:00:00"), "confirmed", asha);
    await appt(s, at("2026-11-11T10:00:00"), "confirmed", ben);
    expect((await week(s, NOW, 0, "receptionist")).week!.days[2]!.count).toBe(2);
    expect((await week(s, NOW, 0, "staff", asha)).week!.days[2]!.count).toBe(1);
    expect((await week(s, NOW, 0, "staff", null)).week!.days[2]!.count).toBe(0);
    expect((await week(s, NOW, 0, "staff", asha)).week!.days[2]!.items.map((i) => i.staff)).toEqual([["Asha"]]);
  });

  it("weeks across Toronto's clock changes put each appointment on its salon day", async () => {
    const s = await salon("America/Toronto");
    const st = await stylist(s, "Asha");
    // Week of Mon 2026-03-02 … Sun 03-08 (clocks forward on the 8th) and of Mon 10-26 … Sun 11-01 (clocks back on the 1st).
    await appt(s, "2026-03-08T04:30:00Z", "confirmed", st); // 23:30 Sat 7th
    await appt(s, "2026-03-09T03:30:00Z", "confirmed", st); // 23:30 EDT Sun 8th
    await appt(s, "2026-03-09T04:30:00Z", "confirmed", st); // 00:30 Mon 9th: next week
    await appt(s, "2026-11-01T03:30:00Z", "confirmed", st); // 23:30 EDT Sat Oct 31
    await appt(s, "2026-11-02T04:30:00Z", "confirmed", st); // 23:30 EST Sun Nov 1
    await appt(s, "2026-11-02T05:30:00Z", "confirmed", st); // 00:30 Mon Nov 2: next week
    // "Now" Wed 2026-03-11: last week (−1) has the spring change; "now" Wed 2026-10-28: this week has the fall one.
    const spring = await week(s, "2026-03-11T16:00:00Z", -1);
    expect(spring.week!.start).toBe("2026-03-02");
    expect(spring.week!.days.map((d) => d.count)).toEqual([0, 0, 0, 0, 0, 1, 1]);
    const fall = await week(s, "2026-10-28T16:00:00Z", 0);
    expect(fall.week!.start).toBe("2026-10-26");
    expect(fall.week!.days.map((d) => d.count)).toEqual([0, 0, 0, 0, 0, 1, 1]);
    const after = await week(s, "2026-10-28T16:00:00Z", 1);
    expect(after.week!.days[0]!.count).toBe(1);
  });
});
