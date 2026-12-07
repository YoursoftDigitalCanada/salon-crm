import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, ORIGIN, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-client-import-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

type Part = { field: string; data: Buffer | string; filename?: string };
async function multipart(token: string | undefined, url: string, parts: Part[]) {
  const boundary = "----salontest" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const head = p.filename !== undefined || Buffer.isBuffer(p.data)
      ? `Content-Disposition: form-data; name="${p.field}"; filename="${p.filename ?? "clients.csv"}"\r\nContent-Type: application/octet-stream`
      : `Content-Disposition: form-data; name="${p.field}"`;
    chunks.push(Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`), Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data), Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const r = await h.app.inject({
    method: "POST",
    url: `/api/v1${url}`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: Buffer.concat(chunks),
  });
  return { status: r.statusCode, body: r.json() };
}
const preview = (token: string | undefined, file: Buffer) => multipart(token, "/clients/import/preview", [{ field: "file", data: file }]);
const start = (token: string | undefined, file: Buffer, options: unknown, filename = "clients.csv") =>
  multipart(token, "/clients/import", [{ field: "file", data: file, filename }, { field: "options", data: JSON.stringify(options) }]);

async function finished(token: string, id: string) {
  for (let i = 0; i < 600; i++) {
    const r = await call(h, "GET", `/clients/imports/${id}`, { token });
    if (r.body.status === "completed" || r.body.status === "failed") return r.body;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("import did not finish in 60s");
}
const csv = (rows: (string | number)[][]) => Buffer.from(rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",")).join("\n") + "\n");
const report = async (token: string, id: string) => {
  const r = await h.app.inject({ method: "GET", url: `/api/v1/clients/imports/${id}/report`, headers: { authorization: `Bearer ${token}`, origin: ORIGIN } });
  return { status: r.statusCode, type: r.headers["content-type"], text: r.body.replace(/^\uFEFF/, "") };
};

/** Seeded so a failure is reproducible: names that don't look alike, so the only duplicates are the ones planted. */
function nameMaker(seed: number) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const letters = "bcdfghjklmnpqrstvwxz";
  const vowels = "aeiou";
  return (len: number) => {
    let w = "";
    for (let i = 0; i < len; i++) w += i % 2 ? vowels[Math.floor(rnd() * 5)] : letters[Math.floor(rnd() * 20)];
    return w[0]!.toUpperCase() + w.slice(1);
  };
}
const HEADERS = ["First Name", "Last Name", "Mobile Number", "Email", "Gender", "Date of Birth", "Notes", "Tags"];
const OPTIONS = { source: "fresha", columns: ["firstName", "lastName", "phone", "email", "gender", "birthday", "notes", "tags"], dateOrder: "dmy" };

describe("client import", () => {
  it("previews a file: headers, row count, a sample and the suggested columns, saving nothing", async () => {
    const o = await register(h);
    const file = csv([HEADERS, ["Asha", "Rao", "98765 43210", "asha@x.test", "F", "25/12/1990", "", "VIP"], ["Riya", "", "", "", "", "", "", ""]]);
    const r = await preview(o.token, file);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ format: "csv", rows: 2, headers: HEADERS, columns: OPTIONS.columns, dateOrder: "dmy", country: "IN" });
    expect(r.body.sample[0]).toEqual(["Asha", "Rao", "98765 43210", "asha@x.test", "F", "25/12/1990", "", "VIP"]);
    expect((await call(h, "GET", "/clients", { token: o.token })).body.total).toBe(0);
    expect((await call(h, "GET", "/clients/imports", { token: o.token })).body.data).toEqual([]);
  });

  it("imports 5,000 clients from a Fresha-style CSV: bad rows and known phones reported, look-alikes flagged, merge works", async () => {
    const o = await register(h);
    const existing = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Kavya", lastName: "Menon", phone: "+919876500007" } });
    const word = nameMaker(42);
    const rows: (string | number)[][] = [HEADERS];
    for (let i = 0; i < 5000; i++) {
      const phone = `98765${String(i).padStart(5, "0")}`;
      rows.push([word(6), word(8), i % 2 ? phone : `+91 ${phone.slice(0, 5)} ${phone.slice(5)}`, `c${i}@mail.test`, i % 3 ? "Female" : "Male", `${(i % 28) + 1}/${(i % 12) + 1}/19${70 + (i % 30)}`, "", i % 10 === 0 ? "Fresha VIP" : ""]);
    }
    rows[11] = ["", "", "9123456789", "nameless@mail.test", "", "", "", ""]; // row 12: no name at all → failed
    rows[21] = ["Bad", "Phone", "12345", "", "", "", "", ""]; // row 21: invalid phone → failed
    rows[31] = ["Bad", "Email", "9811111111", "nope", "", "", "", ""]; // row 31: invalid email → failed
    rows[42] = [word(6), word(8), "98765 00040", "", "", "", "", ""]; // row 43: same phone as row 42 → duplicate within the file
    rows[4001] = ["Nisha", "Kapoor", "", "c3000@mail.test", "", "", "", ""]; // same email as row 3002, no phone → look-alike pair
    rows[4002] = ["Nisha", "Kapoor", "", "", "", "", "", ""]; // same name as the row above, no phone or email → another pair
    const file = csv(rows);
    expect(file.length).toBeGreaterThan(300_000);

    const started = await start(o.token, file, OPTIONS, "fresha-clients.csv");
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ source: "fresha", status: "queued", fileName: "fresha-clients.csv", totals: { rows: 5000, processed: 0 } });

    const done = await finished(o.token, started.body.id);
    expect(done.status).toBe("completed");
    // Spreadsheet rows (header = row 1): 12, 22 and 32 fail; 43 repeats row 42's phone; 9 has the phone of a client added by hand.
    expect(done.totals).toMatchObject({ rows: 5000, processed: 5000, failed: 3, duplicates: 2, updated: 0 });
    expect(done.totals.created).toBe(5000 - 3 - 2);
    expect(done.totals.possibleDuplicates).toBeGreaterThanOrEqual(2);
    expect(done.hasReport).toBe(true);

    const list = await call(h, "GET", "/clients?limit=1", { token: o.token });
    expect(list.body.total).toBe(5000 - 3 - 2 + 1);

    // A normalised client, with its tag (one tag shared by every tenth client) and the Fresha source.
    const one = (await call(h, "GET", `/clients?q=${encodeURIComponent("+91 98765 00050")}`, { token: o.token })).body.data[0];
    expect(one).toMatchObject({ phone: "+919876500050", email: "c50@mail.test", gender: "female", birthday: "1990-03-23", source: "Fresha import" });
    expect(one.tags.map((t: { name: string }) => t.name)).toEqual(["Fresha VIP"]);
    const tags = (await call(h, "GET", "/tags", { token: o.token })).body.data;
    expect(tags).toHaveLength(1);
    expect(tags[0]).toMatchObject({ name: "Fresha VIP", clients: 496 }); // every tenth row, less the three failed ones and row 4002

    // The report: one line per problem, in file order, with the original row so it can be fixed and imported again.
    const rep = await report(o.token, started.body.id);
    expect(rep.status).toBe(200);
    expect(rep.type).toBe("text/csv; charset=utf-8");
    const lines = rep.text.trim().split("\r\n");
    expect(lines[0]).toBe(["Row", "Result", "Reason", "Existing client id", ...HEADERS].join(","));
    expect(lines.slice(1).map((l) => l.split(",").slice(0, 2).join(","))).toEqual(["9,Already a client", "12,Not imported", "22,Not imported", "32,Not imported", "43,Already a client"]);
    expect(lines[1]).toContain("Already a client: Kavya Menon");
    expect(lines[3]).toContain('"Phone ""12345"" isn\'t a valid number"');
    expect(lines[4]).toContain('"Email ""nope"" isn\'t valid"');
    expect(lines[5]).toContain("Same phone as row 42");
    expect(lines[1]).toContain(existing.body.id);

    // The planted look-alikes are flagged and can be merged.
    const dups = (await call(h, "GET", "/clients/duplicates", { token: o.token })).body.data as { reasons: string[]; clients: { id: string; name: string; email: string | null }[] }[];
    const byEmail = dups.find((d) => d.reasons.includes("same_email") && d.clients.some((c) => c.email === "c3000@mail.test"));
    expect(byEmail).toBeDefined();
    const nisha = dups.find((d) => d.clients.every((c) => c.name.startsWith("Nisha")));
    expect(nisha?.reasons).toContain("similar_name");
    const [keep, drop] = byEmail!.clients;
    const merged = await call(h, "POST", "/clients/merge", { token: o.token, body: { keepId: keep!.id, mergeIds: [drop!.id] } });
    expect(merged.status).toBe(200);
    expect((await call(h, "GET", "/clients?limit=1", { token: o.token })).body.total).toBe(5000 - 3 - 2 + 1 - 1);

    // Audit: the start and the finish, with the totals.
    const audit = await h.owner.query(`SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND entity = 'import_job' ORDER BY created_at`, [o.body.tenant.id]);
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual(["client.import.start", "client.import"]);
    expect(audit.rows[1].diff).toMatchObject({ created: 4995, failed: 3 });
  }, 120_000);

  it("imports an xlsx, and with onExisting=fill only fills in what known clients are missing", async () => {
    const o = await register(h);
    await call(h, "POST", "/tags", { token: o.token, body: { name: "VIP" } });
    const known = await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Meera", lastName: "Shah", phone: "+919876511111", notes: "Keep me" } });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Export");
    ws.addRow(["Client", "Phone", "E-mail", "Birthday", "Notes", "Labels"]);
    ws.addRow(["Meera Shah", 919876511111, "meera@x.test", new Date(Date.UTC(1992, 5, 1)), "Overwrite me?", "vip"]);
    ws.addRow(["Tara Singh", "+91 98765 22222", "", "", "", "vip, Bridal"]);
    const file = Buffer.from(await wb.xlsx.writeBuffer());

    const p = await preview(o.token, file);
    expect(p.body).toMatchObject({ format: "xlsx", rows: 2, columns: ["fullName", "phone", "email", "birthday", "notes", "tags"], dateOrder: "ymd" });
    const s = await start(o.token, file, { source: "generic", columns: p.body.columns, dateOrder: p.body.dateOrder, onExisting: "fill" }, "export.xlsx");
    expect(s.status).toBe(202);
    const done = await finished(o.token, s.body.id);
    expect(done.totals).toMatchObject({ created: 1, updated: 1, duplicates: 0, failed: 0 });
    expect(done.hasReport).toBe(false);

    const meera = (await call(h, "GET", `/clients/${known.body.id}`, { token: o.token })).body;
    expect(meera).toMatchObject({ email: "meera@x.test", birthday: "1992-06-01", notes: "Keep me" });
    expect(meera.tags.map((t: { name: string }) => t.name)).toEqual(["VIP"]);
    const tags = (await call(h, "GET", "/tags", { token: o.token })).body.data.map((t: { name: string; clients: number }) => [t.name, t.clients]);
    expect(tags.sort()).toEqual([["Bridal", 1], ["VIP", 2]]);
    const tara = (await call(h, "GET", "/clients?q=Tara", { token: o.token })).body.data[0];
    expect(tara).toMatchObject({ name: "Tara Singh", phone: "+919876522222", source: "Import" });
  });

  it("re-importing the same file creates nothing new: every phone is already a client", async () => {
    const o = await register(h);
    const file = csv([["Name", "Phone"], ["Asha Rao", "9876533333"], ["Riya Das", "9876544444"]]);
    const first = await finished(o.token, (await start(o.token, file, { columns: ["fullName", "phone"] })).body.id);
    expect(first.totals.created).toBe(2);
    const again = await finished(o.token, (await start(o.token, file, { columns: ["fullName", "phone"] })).body.id);
    expect(again.totals).toMatchObject({ created: 0, duplicates: 2 });
    expect((await call(h, "GET", "/clients", { token: o.token })).body.total).toBe(2);
    const imports = (await call(h, "GET", "/clients/imports", { token: o.token })).body.data;
    expect(imports.map((i: { id: string }) => i.id)).toHaveLength(2);
  });

  it("refuses bad files and options with field errors, saving nothing", async () => {
    const o = await register(h);
    const file = csv([["Name", "Phone"], ["Asha", "9876555555"]]);
    const noFile = await multipart(o.token, "/clients/import", [{ field: "options", data: "{}" }]);
    expect(noFile.status).toBe(400);
    expect(noFile.body.error.fields.file).toBeDefined();
    const noOptions = await multipart(o.token, "/clients/import", [{ field: "file", data: file }]);
    expect(noOptions.body.error.fields.options).toEqual(["Send the import options"]);
    const noName = await start(o.token, file, { columns: [null, "phone"] });
    expect(noName.status).toBe(400);
    expect(noName.body.error.fields.columns).toEqual(["Pick the column with the client's name"]);
    const twice = await start(o.token, file, { columns: ["fullName", "fullName"] });
    expect(twice.body.error.fields["columns.1"]).toEqual(["Another column already holds this"]);
    const mismatch = await start(o.token, file, { columns: ["fullName", "phone", null] });
    expect(mismatch.body.error.fields.columns).toEqual(["The column choices don't match the file"]);
    const badSource = await start(o.token, file, { source: "salesforce", columns: ["fullName", "phone"] });
    expect(badSource.body.error.fields.source).toBeDefined();
    const xls = await preview(o.token, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    expect(xls.status).toBe(400);
    expect(xls.body.error.fields.file[0]).toContain(".xls");
    const headersOnly = await preview(o.token, Buffer.from("Name,Phone\n"));
    expect(headersOnly.body.error.fields.file).toEqual(["The file has headers but no clients"]);
    const big = await preview(o.token, Buffer.alloc(10 * 1024 * 1024 + 1, 97));
    expect(big.status).toBe(400);
    expect(big.body.error.fields.file).toEqual(["A file can be at most 10 MB"]);
    expect((await call(h, "GET", "/clients/imports", { token: o.token })).body.data).toEqual([]);
  });

  it("needs a session and clients.edit; staff and outsiders can't see or start imports", async () => {
    const o = await register(h);
    const file = csv([["Name"], ["Asha"]]);
    expect((await preview(undefined, file)).status).toBe(401);
    expect((await start(undefined, file, { columns: ["fullName"] })).status).toBe(401);
    const staff = await joinAs(h, o.token, "staff");
    expect((await preview(staff.token, file)).status).toBe(403);
    expect((await start(staff.token, file, { columns: ["fullName"] })).status).toBe(403);
    expect((await call(h, "GET", "/clients/imports", { token: staff.token })).status).toBe(403);
    const desk = await joinAs(h, o.token, "receptionist");
    const s = await start(desk.token, csv([["Name", "Notes"], ["Asha", "=HYPERLINK(\"x\")"], ["", "orphan"]]), { columns: ["fullName", "notes"] });
    expect(s.status).toBe(202);
    await finished(o.token, s.body.id);
    expect((await call(h, "GET", `/clients/imports/${s.body.id}`, { token: staff.token })).status).toBe(403);

    // The report never lets a spreadsheet run what was in the file.
    const rep = await report(o.token, s.body.id);
    expect(rep.text.trim().split("\r\n")[1]).toBe("3,Not imported,No name,,,orphan");

    const other = await register(h);
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/clients/imports/${s.body.id}` },
      { method: "GET", url: `/clients/imports/${s.body.id}/report` },
    ]);
    expect((await call(h, "GET", "/clients/imports", { token: other.token })).body.data).toEqual([]);
    expect((await call(h, "GET", `/clients/imports/00000000-0000-4000-8000-000000000000`, { token: o.token })).status).toBe(404);
  });
});
