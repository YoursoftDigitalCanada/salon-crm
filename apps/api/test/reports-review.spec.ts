// Phase 15 code review (Dev A): one test per fix outside the revenue report.
// - targets: a stylist deleted meanwhile is skipped (not a 404); attainment counts only stylists with a target;
// - clients: a fully refunded sale is no visit and no spend; the lifetime part says when it is out of date;
// - leads: a removed stage is its own row so the stages add up; lost sits outside the funnel; every won stage shows;
// - campaigns: only messages sent in the range; a fully refunded sale makes no buyer; salon-wide with its note;
// - utilisation: a class's attendees at once are booked time once; overlapping shifts count once;
// - the Z-report list stops at 200 (truncated) and a Z-report file is named by the salon's local date;
// - the exporter: plain negative numbers stay numbers, formula-like text (full-width too) is guarded, duplicate sheet
//   names get one suffix;
// - QA fixes: a tip given back carries no tax (tax and revenue before tax are the lines' only); a report's totals sheet
//   holds money and counts as numbers (XLSX) and plain values (CSV); the Z-report list's edge (200 vs 201 sessions);
//   the lifetime flag after a failed refresh; the removed-stage row in the leads export.
import { localDate } from "@salon/domain";
import ExcelJS from "exceljs";
import { csvCell, renderExport, sheetName } from "../src/modules/reports/export";
import { salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const TZ = "America/Toronto";
const today = () => localDate(Date.now(), TZ);
const DAY = 86_400_000;
let refs = 0;

async function salon() {
  const s = await salonIn(h, { timezone: TZ });
  const p = await call(h, "POST", "/tax-rates/presets", {
    token: s.token,
    body: { province: "ON" },
  });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  const client = async (firstName: string) =>
    (await call(h, "POST", "/clients", { token: s.token, body: { firstName } })).body.id as string;
  const branch = (
    await q("SELECT id FROM branches WHERE tenant_id = $1 AND is_default", [s.tenantId])
  )[0].id as string;
  return { ...s, isha: await client("Isha"), ravi: await client("Ravi"), branch };
}
type S = Awaited<ReturnType<typeof salon>>;
const sell = async (s: S, body: Record<string, unknown>) => {
  const r = await call(h, "POST", "/sales", { token: s.token, body });
  if (r.status !== 201) throw new Error(`sale: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; total: string; items: { id: string }[] };
};
const refundAll = async (s: S, id: string) => {
  const r = await call(h, "POST", `/sales/${id}/refund`, {
    token: s.token,
    body: { reason: "Unhappy" },
  });
  if (r.status !== 200) throw new Error(`refund: ${r.status} ${JSON.stringify(r.body)}`);
};
const dated = async (saleId: string, at: string) => {
  await q("UPDATE sales SET closed_at = $2, created_at = $2 WHERE id = $1", [saleId, at]);
  await q("UPDATE payments SET created_at = $2 WHERE sale_id = $1", [saleId, at]);
};
const get = (s: { token: string }, path: string) => call(h, "GET", path, { token: s.token });
const cut = (s: S, staff = 0) => ({ type: "service", refId: s.svc.cut, staffId: s.staff[staff] });
async function appt(
  s: S,
  o: {
    start: string;
    minutes?: number;
    staff?: number;
    client?: string | null;
    status?: string;
    service?: string;
  },
) {
  const end = new Date(new Date(o.start).getTime() + (o.minutes ?? 30) * 60_000).toISOString();
  const a = (
    await q(
      `INSERT INTO appointments (tenant_id, branch_id, client_id, ref_code, status, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        s.tenantId,
        s.branch,
        o.client === undefined ? s.isha : o.client,
        `RV${Date.now().toString(36)}${++refs}`,
        o.status ?? "completed",
        o.start,
        end,
      ],
    )
  )[0].id as string;
  await q(
    `INSERT INTO appointment_items (tenant_id, appointment_id, service_id, staff_id, starts_at, ends_at, duration_min, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      s.tenantId,
      a,
      o.service ?? s.svc.cut,
      s.staff[o.staff ?? 0],
      o.start,
      end,
      o.minutes ?? 30,
      o.status ?? "completed",
    ],
  );
  return a;
}

describe("staff targets", () => {
  it("a stylist deleted meanwhile is skipped (listed), the rest saved; another salon's id is still a 404", async () => {
    const s = await salon();
    await q("UPDATE staff SET deleted_at = now() WHERE id = $1", [s.staff[1]]);
    const r = await call(h, "PUT", "/reports/staff/targets", {
      token: s.token,
      body: {
        targets: [
          { staffId: s.staff[0], monthlyTarget: "3000" },
          { staffId: s.staff[1], monthlyTarget: "100" },
        ],
      },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      data: [{ staffId: s.staff[0], monthlyTarget: "3000.00" }],
      skipped: [s.staff[1]],
    });
    expect(
      (await q("SELECT monthly_target::text AS t FROM staff WHERE id = $1", [s.staff[1]]))[0].t,
    ).toBeNull();
    // Only the deleted one: nothing saved, nothing audited.
    const only = await call(h, "PUT", "/reports/staff/targets", {
      token: s.token,
      body: { targets: [{ staffId: s.staff[1], monthlyTarget: "100" }] },
    });
    expect(only.body).toEqual({ data: [], skipped: [s.staff[1]] });
    expect(
      (
        await q(
          "SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'staff.targets'",
          [s.tenantId],
        )
      )[0].n,
    ).toBe(1);
    const other = await salon();
    expect(
      (
        await call(h, "PUT", "/reports/staff/targets", {
          token: s.token,
          body: { targets: [{ staffId: other.staff[0], monthlyTarget: "1" }] },
        })
      ).status,
    ).toBe(404);
    // Ten digits is too many (as the Analytics page's form checks too).
    expect(
      (
        await call(h, "PUT", "/reports/staff/targets", {
          token: s.token,
          body: { targets: [{ staffId: s.staff[0], monthlyTarget: "1234567890" }] },
        })
      ).status,
    ).toBe(400);
  });

  it("attainment counts only stylists with a target; the salon's total is shown apart", async () => {
    const s = await salon();
    await call(h, "PUT", "/reports/staff/targets", {
      token: s.token,
      body: { targets: [{ staffId: s.staff[0], monthlyTarget: "3000" }] },
    });
    // November: 100 a day. Asha sells a 500 cut, Bela (no target) a 2000 colour, both on 3 Nov.
    const a = await sell(s, { items: [cut(s, 0)], payments: [{ method: "cash", amount: "565" }] });
    const b = await sell(s, {
      items: [{ type: "service", refId: s.svc.colour, staffId: s.staff[1] }],
      payments: [{ method: "cash", amount: "2825" }],
    });
    for (const x of [a, b]) await dated(x.id, "2026-11-03T18:00:00Z");
    const rev = (await get(s, "/reports/revenue?from=2026-11-01&to=2026-11-10")).body;
    // Bela's colour is 2500 before tax (her own price).
    expect(rev.target).toEqual({
      amount: "1000.00",
      achieved: "500.00",
      attainment: 0.5,
      stylists: 1,
      salonRevenueBeforeTax: "3000.00",
    });
    expect(rev.byDay.find((d: { date: string }) => d.date === "2026-11-03")).toMatchObject({
      revenueBeforeTax: "3000.00",
      target: "100.00",
      targetAchieved: "500.00",
    });
    const st = (await get(s, "/reports/staff?from=2026-11-01&to=2026-11-10")).body;
    expect(st.totals).toMatchObject({
      netBeforeTax: "3000.00",
      target: "1000.00",
      targetedNetBeforeTax: "500.00",
      attainment: 0.5,
    });
  });
});

describe("clients", () => {
  it("a fully refunded sale is no visit and no spend: not active, not returning", async () => {
    const s = await salon();
    // Isha: 20 days ago (refunded in full) and today (paid). Ravi: today, refunded in full.
    const old = await sell(s, {
      clientId: s.isha,
      items: [cut(s)],
      payments: [{ method: "cash", amount: "565" }],
    });
    await refundAll(s, old.id);
    await dated(old.id, new Date(Date.now() - 20 * DAY).toISOString());
    await sell(s, {
      clientId: s.isha,
      items: [cut(s)],
      payments: [{ method: "cash", amount: "565" }],
    });
    const r = await sell(s, {
      clientId: s.ravi,
      items: [cut(s)],
      payments: [{ method: "cash", amount: "565" }],
    });
    await refundAll(s, r.id);
    const day = today();
    const c = (await get(s, `/reports/clients?from=${day}&to=${day}`)).body;
    expect(c.range).toMatchObject({
      activeClients: 1,
      returningClients: 0,
      firstTimeClients: 1,
      sales: 1,
      spent: "565.00",
    });
  });

  it("the lifetime part says when it was built, and is flagged out of date past 36 hours", async () => {
    const s = await salon();
    await q("SELECT app_rpt_refresh()");
    const fresh = (await get(s, "/reports/clients")).body.lifetime;
    expect(fresh).toMatchObject({ stale: false, lastAttemptOk: true });
    await q(
      "UPDATE rpt.refreshes SET refreshed_at = now() - interval '37 hours' WHERE name = 'client_visits'",
    );
    try {
      const old = (await get(s, "/reports/clients")).body.lifetime;
      expect(old.stale).toBe(true);
      expect(Date.now() - new Date(old.asOf).getTime()).toBeGreaterThan(36 * 3_600_000);
    } finally {
      await q("SELECT app_rpt_refresh()");
    }
  });
});

describe("leads", () => {
  it("a removed stage is its own row (the stages add up to the total); lost is apart from the funnel; each won stage shows by name", async () => {
    const s = await salon();
    const st = await q(
      "SELECT id, name, kind FROM lead_stages WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort",
      [s.tenantId],
    );
    const id = (name: string) => st.find((x: { name: string }) => x.name === name).id as string;
    const vip = (
      await q(
        "INSERT INTO lead_stages (tenant_id, name, kind, sort) VALUES ($1, 'Became VIP', 'won', 99) RETURNING id",
        [s.tenantId],
      )
    )[0].id as string;
    const lead = (stage: string) =>
      q("INSERT INTO leads (tenant_id, name, stage_id, value) VALUES ($1, 'L', $2, 100)", [
        s.tenantId,
        stage,
      ]);
    await lead(id("New"));
    await lead(id("Contacted"));
    await lead(id("Booked"));
    await lead(vip);
    await lead(id("Lost"));
    await lead(id("Interested"));
    await lead(id("Interested"));
    await q("UPDATE lead_stages SET deleted_at = now() WHERE id = $1", [id("Interested")]);
    const day = today();
    const r = (await get(s, `/reports/leads?from=${day}&to=${day}`)).body;
    expect(r.note).toBe("Funnel by each lead's current stage.");
    expect(r.totals).toMatchObject({ leads: 7, won: 2, lost: 1 });
    expect(r.lost).toBe(1);
    expect(r.byStage.reduce((x: number, b: { leads: number }) => x + b.leads, 0)).toBe(7);
    expect(r.byStage.find((b: { removed: boolean }) => b.removed)).toMatchObject({
      name: "Removed stage",
      leads: 2,
      value: "200.00",
    });
    expect(r.funnel.map((f: { name: string; kind: string }) => [f.name, f.kind])).toEqual([
      ["New", "open"],
      ["Contacted", "open"],
      ["Booked", "won"],
      ["Became VIP", "won"],
    ]);
    expect(r.funnel.find((f: { name: string }) => f.name === "Became VIP").reached).toBe(1);
  });
});

describe("campaigns", () => {
  it("only messages sent in the range count; a fully refunded sale makes no buyer; salon-wide, with its note", async () => {
    const s = await salon();
    const camp = (
      await q(
        "INSERT INTO campaigns (tenant_id, name, channel, body, status) VALUES ($1, 'Winter', 'email', 'Hi', 'sent') RETURNING id",
        [s.tenantId],
      )
    )[0].id as string;
    const send = (client: string, at: string) =>
      q(
        "INSERT INTO campaign_recipients (tenant_id, campaign_id, client_id, status, sent_at) VALUES ($1, $2, $3, 'sent', $4)",
        [s.tenantId, camp, client, at],
      );
    // Isha's message before the range, Ravi's in it.
    await send(s.isha, new Date(Date.now() - 20 * DAY).toISOString());
    await send(s.ravi, new Date(Date.now() - 2 * DAY).toISOString());
    await sell(s, {
      clientId: s.isha,
      items: [cut(s)],
      payments: [{ method: "cash", amount: "565" }],
    });
    const back = await sell(s, {
      clientId: s.ravi,
      items: [cut(s)],
      payments: [{ method: "cash", amount: "565" }],
    });
    await refundAll(s, back.id);
    const r = (
      await get(s, `/reports/campaigns?from=${localDate(Date.now() - 5 * DAY, TZ)}&to=${today()}`)
    ).body;
    expect(r).toMatchObject({
      salonWide: true,
      note: "Sales up to 30 days after the range are counted, so recent numbers can still change.",
    });
    expect(r.data).toEqual([
      expect.objectContaining({ campaignId: camp, sent: 1, buyers: 0, sales: 0, revenue: "0.00" }),
    ]);
    // A second, paid sale of Ravi's is his.
    await sell(s, {
      clientId: s.ravi,
      items: [cut(s)],
      payments: [{ method: "cash", amount: "565" }],
    });
    const again = (
      await get(s, `/reports/campaigns?from=${localDate(Date.now() - 5 * DAY, TZ)}&to=${today()}`)
    ).body;
    expect(again.data[0]).toMatchObject({ buyers: 1, sales: 1, revenue: "565.00" });
  });
});

describe("utilisation", () => {
  it("a class's attendees at the same time are booked time once; overlapping shifts count once", async () => {
    const s = await salon();
    // Asha: Monday 2 Nov two shifts 10–14 and 12–16 (6 h together, not 8).
    await q(
      "INSERT INTO staff_shifts (tenant_id, staff_id, weekday, start_time, end_time) VALUES ($1, $2, 1, '10:00', '14:00'), ($1, $2, 1, '12:00', '16:00')",
      [s.tenantId, s.staff[0]],
    );
    // (The shifts form refuses overlaps; rows written before, or by hand, can still overlap.)
    // Two attendees of a 60-minute class at 10:00 (capacity 2) and a 30-minute cut overlapping its end: 75 min booked.
    await appt(s, { start: "2026-11-02T15:00:00Z", minutes: 60, service: s.svc.yoga });
    await appt(s, {
      start: "2026-11-02T15:00:00Z",
      minutes: 60,
      service: s.svc.yoga,
      client: s.ravi,
    });
    await appt(s, { start: "2026-11-02T15:45:00Z", minutes: 30 });
    const r = (await get(s, "/reports/staff?from=2026-11-02&to=2026-11-02")).body;
    const asha = r.data.find((x: { staffId: string }) => x.staffId === s.staff[0]);
    expect(asha).toMatchObject({ appointments: 3, bookedMinutes: 75, workingMinutes: 360 });
  });
});

describe("Z-reports", () => {
  it("the list stops at 200 sessions (truncated says so); a file is named by the salon's local date", async () => {
    const s = await salon();
    await q(
      `INSERT INTO register_sessions (tenant_id, branch_id, status, opening_cash, opened_at, closed_at, report)
       SELECT $1, $2, 'closed', 0, $3::timestamptz + make_interval(mins => g), $3::timestamptz + make_interval(mins => g + 1), '{"methods": [], "takenTotal": "0.00", "refundedTotal": "0.00", "sales": {"count": 0, "total": "0.00"}}'::jsonb
         FROM generate_series(1, 201) g`,
      [s.tenantId, s.branch, "2026-11-02T03:00:00Z"],
    );
    const list = (await get(s, "/reports/z-report?from=2026-11-01&to=2026-11-02")).body;
    expect(list.truncated).toBe(true);
    expect(list.data).toHaveLength(200);
    // 2 Nov in Toronto starts at 05:00 UTC: the sessions from minute 120 on.
    const fewer = (await get(s, "/reports/z-report?from=2026-11-02&to=2026-11-02")).body;
    expect([fewer.truncated, fewer.data.length]).toEqual([false, 82]);
    // A real session opened at 03:30 UTC on 2 Nov: 1 Nov in Toronto (UTC−5).
    const open = await call(h, "POST", "/register-sessions", {
      token: s.token,
      body: { openingCash: "10" },
    });
    expect(open.status).toBe(201);
    const first = open.body.id as string;
    await q("UPDATE register_sessions SET opened_at = '2026-11-02T03:30:00Z' WHERE id = $1", [
      first,
    ]);
    const csv = await get(s, `/reports/z-report?sessionId=${first}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers["content-disposition"]).toBe(
      `attachment; filename="z-report-2026-11-01-${first.slice(0, 8)}.csv"`,
    );
  });
});

describe("the exporter", () => {
  it("leaves plain numbers alone and guards formula-like text, full-width signs and leading blanks too", () => {
    expect(["-5.00", "-12", "12", "0.5"].map((v) => csvCell(v))).toEqual([
      "-5.00",
      "-12",
      "12",
      "0.5",
    ]);
    expect(
      [
        "=1+1",
        "+1",
        "-1+2",
        "@SUM(A1)",
        "\tx",
        "\rx",
        " =1",
        "  @x",
        "＝1",
        "＋1",
        "－1",
        "＠x",
        "-5.00e3",
        "1,5",
      ].map((v) => csvCell(v)),
    ).toEqual([
      "'=1+1",
      "'+1",
      "'-1+2",
      "'@SUM(A1)",
      "'\tx",
      '"\'\rx"',
      "' =1",
      "'  @x",
      "'＝1",
      "'＋1",
      "'－1",
      "'＠x",
      "'-5.00e3",
      '"1,5"',
    ]);
    expect(csvCell("Plain")).toBe("Plain");
    expect(csvCell(-5)).toBe("-5");
  });

  it("names duplicate sheets once each: X, X (2), X (3), within 31 characters", async () => {
    const used = new Set<string>();
    expect(["X", "X", "x", "A".repeat(40), "A".repeat(40)].map((t) => sheetName(t, used))).toEqual([
      "X",
      "X (2)",
      "x (3)",
      "A".repeat(31),
      `${"A".repeat(27)} (2)`,
    ]);
    const f = await renderExport("xlsx", "t", [
      { title: "Totals", columns: [{ header: "A", get: () => 1 }], rows: [{}] },
      { title: "Totals", columns: [{ header: "A", get: () => 2 }], rows: [{}] },
      { title: "Totals", columns: [{ header: "A", get: () => 3 }], rows: [{}] },
    ]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(f.body as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Totals", "Totals (2)", "Totals (3)"]);
  });
});

/* ---------------------------------------------------------------------------------------------- QA fixes */

const file = async (s: { token: string }, path: string) => {
  const r = await h.app.inject({
    method: "GET",
    url: `/api/v1${path}`,
    headers: { authorization: `Bearer ${s.token}` },
  });
  expect(r.statusCode).toBe(200);
  return r;
};
const workbook = async (s: { token: string }, path: string) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await file(s, path)).rawPayload as unknown as ArrayBuffer);
  return wb;
};
/** A label / value sheet's value for a label (column 2). */
const valueOf = (ws: ExcelJS.Worksheet, label: string) => {
  let v: unknown;
  ws.eachRow((row) => {
    if (String(row.getCell(1).value) === label) v = row.getCell(2).value;
  });
  return v;
};

describe("tips carry no tax", () => {
  it("a tip given back takes nothing off tax or revenue before tax (by total, day and branch)", async () => {
    const s = await salon();
    const x = await sell(s, {
      items: [cut(s), cut(s, 1)],
      tip: "10.00",
      payments: [{ method: "cash", amount: "1200.00" }],
    });
    const lines = await q(
      "SELECT id, total::numeric AS total, tax::numeric AS tax FROM sale_items WHERE sale_id = $1 ORDER BY id",
      [x.id],
    );
    const before = (await get(s, `/reports/revenue?from=${today()}&to=${today()}`)).body;
    const r = await call(h, "POST", `/sales/${x.id}/refund`, {
      token: s.token,
      body: { items: [{ itemId: lines[0].id, qty: 1 }], tip: true, reason: "Unhappy" },
    });
    expect(r.status).toBe(200);
    const kept = lines[1];
    const after = (await get(s, `/reports/revenue?from=${today()}&to=${today()}`)).body;
    const money = (n: number) => n.toFixed(2);
    expect(after.totals).toMatchObject({
      tips: "10.00",
      tipRefunds: "10.00",
      tax: money(Number(kept.tax)),
      revenueBeforeTax: money(Number(kept.total) - Number(kept.tax)),
      revenue: money(Number(kept.total)),
    });
    expect(Number(before.totals.tax) - Number(after.totals.tax)).toBeCloseTo(
      Number(lines[0].tax),
      2,
    );
    // The view itself: the tip refund row has no tax and no before-tax part.
    const tipBack = await q(
      "SELECT amount::text, tax::text, ex_tax::text FROM rpt_revenue WHERE sale_id = $1 AND kind = 'tip_refund'",
      [x.id],
    );
    expect(tipBack).toEqual([{ amount: "-10.00", tax: "0", ex_tax: "0" }]);
    expect(after.byDay[0].revenueBeforeTax).toBe(after.totals.revenueBeforeTax);
  });
});

describe("totals sheets are typed per line", () => {
  it("revenue: money and counts are numbers in the XLSX (formatted), plain in the CSV; text stays text", async () => {
    const s = await salon();
    await sell(s, { items: [cut(s)], payments: [{ method: "cash", amount: "565.00" }] });
    const day = today();
    const wb = await workbook(s, `/reports/revenue?from=${day}&to=${day}&format=xlsx`);
    const totals = wb.getWorksheet("Totals")!;
    expect(valueOf(totals, "Sales")).toBe(1);
    expect(valueOf(totals, "Revenue (excl. credit)")).toBe(565);
    expect(valueOf(totals, "Tax")).toBe(65);
    expect(valueOf(totals, "Currency")).toBe("CAD");
    expect(valueOf(totals, "From")).toBe(day);
    totals.eachRow((row) => {
      if (row.getCell(1).value === "Revenue (excl. credit)")
        expect(row.getCell(2).numFmt).toBe("#,##0.00");
    });
    const csv = (await file(s, `/reports/revenue?from=${day}&to=${day}&format=csv`)).payload;
    expect(csv).toContain("\r\nRevenue (excl. credit),565.00\r\n");
    expect(csv).toContain("\r\nSales,1\r\n");
    expect(csv).toContain("\r\nCurrency,CAD\r\n");
  });

  it("a negative total stays a plain number: -565.00 in the CSV, -565 in the XLSX", async () => {
    const sheets = [
      {
        title: "Totals",
        columns: [
          {
            header: "Item",
            get: (r: [string, number | string, "money" | "percent" | undefined]) => r[0],
          },
          {
            header: "Value",
            get: (r: [string, number | string, "money" | "percent" | undefined]) => r[1],
            typeOf: (r: [string, number | string, "money" | "percent" | undefined]) => r[2],
          },
        ],
        rows: [
          ["Revenue", "-565.00", "money"],
          ["Rate", 0.25, "percent"],
          ["Note", "=1+1", undefined],
        ] as [string, number | string, "money" | "percent" | undefined][],
      },
    ];
    const csv = (await renderExport("csv", "t", sheets)).body.toString("utf8");
    expect(csv).toContain("\r\nRevenue,-565.00\r\nRate,25.0%\r\nNote,'=1+1\r\n");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await renderExport("xlsx", "t", sheets)).body as unknown as ArrayBuffer);
    const ws = wb.getWorksheet("Totals")!;
    expect([ws.getCell("B2").value, ws.getCell("B3").value, ws.getCell("B4").value]).toEqual([
      -565,
      0.25,
      "=1+1",
    ]);
    expect([ws.getCell("B2").numFmt, ws.getCell("B3").numFmt]).toEqual(["#,##0.00", "0.0%"]);
  });
});

describe("Z-report list edge", () => {
  it("exactly 200 sessions is not truncated; the 201st makes it truncated and the oldest is the one left out", async () => {
    const s = await salon();
    const add = (from: number, to: number) =>
      q(
        `INSERT INTO register_sessions (tenant_id, branch_id, status, opening_cash, opened_at, closed_at, report)
         SELECT $1, $2, 'closed', g, $3::timestamptz + make_interval(mins => g), $3::timestamptz + make_interval(mins => g + 1), '{"methods": [], "takenTotal": "0.00", "refundedTotal": "0.00", "sales": {"count": 0, "total": "0.00"}}'::jsonb
           FROM generate_series($4::int, $5::int) g`,
        [s.tenantId, s.branch, "2026-11-10T12:00:00Z", from, to],
      );
    await add(1, 200);
    const range = "/reports/z-report?from=2026-11-10&to=2026-11-10";
    const full = (await get(s, range)).body;
    expect([full.truncated, full.data.length]).toEqual([false, 200]);
    await add(0, 0); // the oldest of the day
    const over = (await get(s, range)).body;
    expect([over.truncated, over.data.length]).toEqual([true, 200]);
    const opening = over.data.map((d: { openingCash: string }) => Number(d.openingCash));
    expect(opening[0]).toBe(200); // newest first
    expect(opening).not.toContain(0);
  });
});

describe("lifetime flag after a failed refresh", () => {
  it("a failed refresh on top of a build older than 36 h: stale, lastAttemptOk false, asOf the last good build", async () => {
    const s = await salon();
    await q("SELECT app_rpt_refresh()");
    try {
      await q(
        `UPDATE rpt.refreshes SET refreshed_at = now() - interval '37 hours', last_attempt_at = now() - interval '1 hour',
                ok = false, error = 'canceling statement due to lock timeout' WHERE name = 'client_visits'`,
      );
      const l = (await get(s, "/reports/clients")).body.lifetime;
      expect(l).toMatchObject({ stale: true, lastAttemptOk: false });
      expect(Date.now() - new Date(l.asOf).getTime()).toBeGreaterThan(36 * 3_600_000);
      // A failed attempt on a recent build is not stale yet, but says the last attempt failed.
      await q(
        "UPDATE rpt.refreshes SET refreshed_at = now() - interval '2 hours' WHERE name = 'client_visits'",
      );
      expect((await get(s, "/reports/clients")).body.lifetime).toMatchObject({
        stale: false,
        lastAttemptOk: false,
      });
    } finally {
      await q("SELECT app_rpt_refresh()");
    }
  });
});

describe("leads export", () => {
  it("the removed-stage row is in the By stage sheet, so the sheet adds up to the total", async () => {
    const s = await salon();
    const st = await q(
      "SELECT id, name FROM lead_stages WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort",
      [s.tenantId],
    );
    const id = (name: string) => st.find((x: { name: string }) => x.name === name).id as string;
    for (const stage of [id("New"), id("Interested"), id("Interested")])
      await q("INSERT INTO leads (tenant_id, name, stage_id, value) VALUES ($1, 'L', $2, 50)", [
        s.tenantId,
        stage,
      ]);
    await q("UPDATE lead_stages SET deleted_at = now() WHERE id = $1", [id("Interested")]);
    const day = today();
    const wb = await workbook(s, `/reports/leads?from=${day}&to=${day}&format=xlsx`);
    const ws = wb.getWorksheet("By stage")!;
    const rows: unknown[][] = [];
    ws.eachRow((row, n) => {
      if (n > 1) rows.push((row.values as unknown[]).slice(1));
    });
    expect(rows).toContainEqual(["Removed stage", undefined, 2, 100]);
    expect(rows.reduce((x, r) => x + Number(r[2]), 0)).toBe(3);
    expect(valueOf(wb.getWorksheet("Totals")!, "Leads")).toBe(3);
  });
});
