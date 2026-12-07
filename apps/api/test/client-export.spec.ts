import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, ORIGIN, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-client-export-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

async function finished(token: string, id: string) {
  for (let i = 0; i < 300; i++) {
    const r = await call(h, "GET", `/clients/exports/${id}`, { token });
    if (r.body.status === "completed" || r.body.status === "failed") return r.body;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("export did not finish in 30s");
}
async function exported(token: string, body: unknown) {
  const s = await call(h, "POST", "/clients/export", { token, body });
  if (s.status !== 202) throw new Error(`export failed to start: ${s.status} ${JSON.stringify(s.body)}`);
  const done = await finished(token, s.body.id);
  const r = await h.app.inject({ method: "GET", url: `/api/v1/clients/exports/${s.body.id}/download`, headers: { authorization: `Bearer ${token}`, origin: ORIGIN } });
  return { id: s.body.id as string, done, status: r.statusCode, headers: r.headers, raw: r.rawPayload };
}
const csvLines = (raw: Buffer) => raw.toString("utf8").replace(/^\uFEFF/, "").trim().split("\r\n");
const client = (token: string, body: Record<string, unknown>) => call(h, "POST", "/clients", { token, body });

describe("client export", () => {
  it("exports every client to Excel, in name order, with tags, consent and stats as real values", async () => {
    const o = await register(h);
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } })).body.id;
    const bridal = (await call(h, "POST", "/tags", { token: o.token, body: { name: "Bridal" } })).body.id;
    await client(o.token, { firstName: "Zara", lastName: "Khan", phone: "+919876500001", email: "zara@x.test", tagIds: [vip, bridal], optInWhatsapp: true, birthday: "1991-02-03" });
    await client(o.token, { firstName: "आशा", lastName: "राव" });
    const gone = await client(o.token, { firstName: "Removed" });
    await call(h, "DELETE", `/clients/${gone.body.id}`, { token: o.token });

    const x = await exported(o.token, { format: "xlsx" });
    expect(x.done).toMatchObject({ format: "xlsx", status: "completed", ready: true, totals: { rows: 2 } });
    expect(x.status).toBe(200);
    expect(x.headers["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(x.headers["content-disposition"]).toMatch(/^attachment; filename="clients-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    expect(x.headers["cache-control"]).toBe("private, no-store");

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.raw as unknown as ArrayBuffer);
    const ws = wb.worksheets[0]!;
    expect(ws.name).toBe("Clients");
    const header = (ws.getRow(1).values as unknown[]).slice(1);
    expect(header.slice(0, 6)).toEqual(["Client ID", "First name", "Last name", "Phone", "Email", "Gender"]);
    expect(ws.actualRowCount).toBe(3);
    const at = (row: number, name: string) => ws.getRow(row).getCell(header.indexOf(name) + 1).value;
    expect(at(2, "First name")).toBe("Zara"); // Latin before Devanagari
    expect(at(2, "Tags")).toBe("Bridal, VIP");
    expect(at(2, "Birthday")).toBe("1991-02-03");
    expect(at(2, "WhatsApp opt-in")).toBe(true);
    expect(at(2, "Marketing opt-in")).toBe(false);
    expect(at(2, "Visits")).toBe(0);
    expect(at(2, "Total spent")).toBe(0);
    expect(at(3, "First name")).toBe("आशा");
  });

  it("exports CSV (UTF-8 with BOM, formula-safe) and JSON, for ticked clients, a filter or a saved segment", async () => {
    const o = await register(h);
    const vip = (await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } })).body.id;
    const a = await client(o.token, { firstName: "Asha", notes: '=HYPERLINK("http://evil.test","click")', tagIds: [vip] });
    const b = await client(o.token, { firstName: "Bina", lastName: "Das, Jr", gender: "female" });
    await client(o.token, { firstName: "Chitra", gender: "female" });

    const ticked = await exported(o.token, { format: "csv", ids: [b.body.id, a.body.id] });
    expect(ticked.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(ticked.raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const lines = csvLines(ticked.raw);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(`'=HYPERLINK(""http://evil.test"",""click"")"`);
    expect(lines[2]).toContain('"Das, Jr"');

    expect((await exported(o.token, { format: "csv", filter: { gender: "female" } })).done.totals.rows).toBe(2);
    const seg = await call(h, "POST", "/segments", { token: o.token, body: { name: "VIPs", filter: { tagIds: [vip] } } });
    const json = await exported(o.token, { format: "json", segmentId: seg.body.id });
    expect(json.headers["content-type"]).toBe("application/json; charset=utf-8");
    const rows = JSON.parse(json.raw.toString("utf8"));
    expect(rows).toEqual([expect.objectContaining({ id: a.body.id, firstName: "Asha", tags: "VIP", optInMarketing: false, visits: 0, totalSpent: 0 })]);

    // Another salon's ids are simply not matched.
    const other = await register(h);
    const theirs = await client(other.token, { firstName: "Theirs" });
    expect((await exported(o.token, { format: "csv", ids: [theirs.body.id] })).done.totals.rows).toBe(0);
  });

  it("pages through thousands of clients", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    await h.owner.query(
      `INSERT INTO clients (tenant_id, first_name, last_name, phone_e164) SELECT $1, 'Client', lpad(g::text, 5, '0'), '+9198' || lpad(g::text, 8, '0') FROM generate_series(1, 2500) g`,
      [t],
    );
    const x = await exported(o.token, { format: "csv" });
    expect(x.done.totals.rows).toBe(2500);
    const lines = csvLines(x.raw);
    expect(lines).toHaveLength(2501);
    expect(new Set(lines.slice(1).map((l) => l.split(",")[0])).size).toBe(2500);
    expect(lines[1]!.split(",")[2]).toBe("00001");
    expect(lines[2500]!.split(",")[2]).toBe("02500");
  }, 60_000);

  it("refuses bad requests with field errors", async () => {
    const o = await register(h);
    const bad = await call(h, "POST", "/clients/export", { token: o.token, body: { format: "pdf" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.format).toBeDefined();
    const both = await call(h, "POST", "/clients/export", { token: o.token, body: { format: "csv", ids: ["00000000-0000-4000-8000-000000000000"], filter: { gender: "male" } } });
    expect(both.body.error.fields.ids).toEqual(["Give either the clients or a filter"]);
    const badFilter = await call(h, "POST", "/clients/export", { token: o.token, body: { format: "csv", filter: { minVisits: 5, maxVisits: 2 } } });
    expect(badFilter.body.error.fields["filter.maxVisits"]).toBeDefined();
    const noSeg = await call(h, "POST", "/clients/export", { token: o.token, body: { format: "csv", segmentId: "00000000-0000-4000-8000-000000000000" } });
    expect(noSeg.status).toBe(404);
    expect(noSeg.body.error.fields.segmentId).toBeDefined();
    expect((await call(h, "GET", "/clients/exports", { token: o.token })).body.data).toEqual([]);
  });

  it("needs clients.export and clients.view; is audited; other salons get 404", async () => {
    const o = await register(h);
    await client(o.token, { firstName: "Asha" });
    expect((await call(h, "POST", "/clients/export", { body: { format: "csv" } })).status).toBe(401);
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "POST", "/clients/export", { token: desk.token, body: { format: "csv" } })).status).toBe(403);
    const staff = await joinAs(h, o.token, "staff");
    expect((await call(h, "POST", "/clients/export", { token: staff.token, body: { format: "csv" } })).status).toBe(403);
    const manager = await joinAs(h, o.token, "manager");
    const x = await exported(manager.token, { format: "csv" });
    expect(x.status).toBe(200);
    expect((await call(h, "GET", `/clients/exports/${x.id}`, { token: desk.token })).status).toBe(403);
    expect((await call(h, "GET", "/clients/exports", { token: o.token })).body.data.map((e: { id: string }) => e.id)).toEqual([x.id]);

    const audit = await h.owner.query(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND entity = 'export_job' ORDER BY created_at`, [o.body.tenant.id]);
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual(["client.export.start", "client.export", "client.export.download"]);

    const other = await register(h);
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/clients/exports/${x.id}` },
      { method: "GET", url: `/clients/exports/${x.id}/download` },
    ]);
    expect((await call(h, "GET", "/clients/exports/00000000-0000-4000-8000-000000000000/download", { token: o.token })).status).toBe(404);
  });
});
