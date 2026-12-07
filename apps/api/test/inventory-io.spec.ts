// Phase 9 inventory import and export (PLAN.md §2H "import/export", review log #38): a sheet from another system is read
// by its headers (Pronto's keywords), previewed without saving, then imported in one go: categories made by name,
// what's on the shelf as opening stock at the branch, products already there or twice in the file skipped, rows with
// a bad value reported by row number. The export reads back in. Owners and managers only, in their own salon.
import ExcelJS from "exceljs";
import { salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness, ORIGIN, register, uniqueEmail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

type Part = { field: string; data: Buffer | string; filename?: string };
async function multipart(token: string | undefined, url: string, parts: Part[]) {
  const boundary = "----salontest" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const head = Buffer.isBuffer(p.data)
      ? `Content-Disposition: form-data; name="${p.field}"; filename="${p.filename ?? "products.csv"}"\r\nContent-Type: application/octet-stream`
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
const preview = (token: string | undefined, file: Buffer) => multipart(token, "/inventory/import/preview", [{ field: "file", data: file }]);
const importFile = (token: string | undefined, file: Buffer, branchId?: string) =>
  multipart(token, "/inventory/import", [{ field: "file", data: file }, ...(branchId !== undefined ? [{ field: "branchId", data: branchId }] : [])]);
const download = async (token: string, url: string) => {
  const r = await h.app.inject({ method: "GET", url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}`, origin: ORIGIN } });
  return { status: r.statusCode, type: r.headers["content-type"], disposition: String(r.headers["content-disposition"] ?? ""), raw: r.rawPayload, text: r.body };
};
const csv = (rows: (string | number)[][]) =>
  Buffer.from(rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",")).join("\n") + "\n");

type Product = { id: string; name: string; sku: string | null; barcode: string | null; brand: string | null; unit: string; costPrice: string; sellPrice: string; lowStockThreshold: number; isRetail: boolean; isProfessional: boolean; category: { name: string } | null; stockAllBranches: string };
async function products(token: string) {
  const list = (await call(h, "GET", "/inventory/products?includeInactive=true", { token })).body as { data: { id: string; name: string }[] };
  const out: Record<string, Product> = {};
  for (const p of list.data) out[p.name] = (await call(h, "GET", `/inventory/products/${p.id}`, { token })).body as Product;
  return out;
}

const SHEET = [
  ["Product name", "Product code", "EAN", "Group", "Brand", "UOM", "Qty", "Cost", "Retail price", "Reorder level"],
  ["Argan oil", "AO-1", "4006381333931", "Hair care", "Moroccanoil", "", "12", "8,50", "24", "3"],
  ["Shampoo", "SH-1", "", "hair care", "", "bottle", "6", "4", "12", ""],
  ["Developer 6%", "", "", "Colour", "", "ml", "1000", "0.02", "", ""],
  ["", "X-1", "", "", "", "", "", "", "", ""],
  ["Gel", "GE 1", "", "", "", "", "", "", "9", ""],
  ["Spray", "SP-1", "", "", "", "", "lots", "", "9", ""],
  ["Argan oil again", "AO-1", "", "", "", "", "", "", "20", ""],
  ["Comb", "", "", "Tools", "", "", "0", "", "3", ""],
];

describe("inventory import and export", () => {
  it("previews without saving, then imports: categories, opening stock, skips and problems by row", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto", email: uniqueEmail("owner") });
    await call(h, "POST", "/inventory/categories", { token: s.token, body: { name: "Hair Care" } });
    await call(h, "POST", "/inventory/products", { token: s.token, body: { name: "Comb", sellPrice: "3" } });

    const p = await preview(s.token, csv(SHEET));
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({
      format: "csv",
      rows: 8,
      columns: { name: "Product name", sku: "Product code", barcode: "EAN", category: "Group", brand: "Brand", unit: "UOM", quantity: "Qty", costPrice: "Cost", sellPrice: "Retail price", lowStock: "Reorder level" },
      toImport: 3,
      skipped: 3,
      failed: 2,
    });
    expect(p.body.sample[0]).toMatchObject({ row: 2, name: "Argan oil", sku: "AO-1", barcode: "4006381333931", category: "Hair care", unit: "pcs", quantity: "12", costPrice: "8.5", sellPrice: "24", lowStock: 3 });
    expect(p.body.problems).toEqual([
      { row: 6, name: "Gel", reason: "SKU can't have spaces" },
      { row: 7, name: "Spray", reason: "Stock isn't a number: lots" },
      { row: 8, name: "Argan oil again", reason: "SKU AO-1 is there already" },
      { row: 9, name: "Comb", reason: "Comb is there already" },
    ]);
    expect(Object.keys(await products(s.token))).toEqual(["Comb"]);

    const r = await importFile(s.token, csv(SHEET));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ imported: 3, skipped: 3, failed: 2, withStock: 3, newCategories: 1 });
    expect(r.body.problems).toHaveLength(4);
    const all = await products(s.token);
    expect(Object.keys(all).sort()).toEqual(["Argan oil", "Comb", "Developer 6%", "Shampoo"]);
    expect(all["Argan oil"]).toMatchObject({ sku: "AO-1", barcode: "4006381333931", brand: "Moroccanoil", unit: "pcs", costPrice: "8.50", sellPrice: "24.00", lowStockThreshold: 3, isRetail: true, category: { name: "Hair Care" }, stockAllBranches: "12" });
    expect(all["Shampoo"]).toMatchObject({ unit: "bottle", lowStockThreshold: 5, category: { name: "Hair Care" }, stockAllBranches: "6" });
    // No sell price: used in the salon, not sold.
    expect(all["Developer 6%"]).toMatchObject({ unit: "ml", sellPrice: "0.00", costPrice: "0.02", isRetail: false, isProfessional: true, category: { name: "Colour" }, stockAllBranches: "1000" });
    const moves = (await call(h, "GET", `/inventory/products/${all["Argan oil"]!.id}/movements`, { token: s.token })).body as { data: { note: string | null; qty: string }[] };
    expect(moves.data).toEqual([expect.objectContaining({ note: "Opening stock", qty: "12" })]);

    // The same file again: everything is there already.
    const again = await importFile(s.token, csv(SHEET));
    expect(again.body).toMatchObject({ imported: 0, skipped: 6, failed: 2, newCategories: 0 });
  });

  it("reads an .xlsx; the export (xlsx and CSV) reads back in; stock at the branch picked", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto", email: uniqueEmail("owner") });
    const second = (await call(h, "POST", "/branches", { token: s.token, body: { name: "Uptown", timezone: "America/Toronto" } })).body as { id: string };
    expect(second.id).toBeTruthy();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Stock");
    ws.addRow(["Name", "SKU", "Barcode", "Category", "Brand", "Unit", "Stock", "Low stock alert", "Cost price", "Sell price"]);
    ws.addRow(["Argan oil", "AO-1", 4006381333931, "Hair care", "Moroccanoil", "pcs", 4, 2, 8.5, 24]);
    ws.addRow(["=cmd", "", "", "", "", "", 1, "", "", 5]);
    const r = await importFile(s.token, Buffer.from(await wb.xlsx.writeBuffer()), second.id);
    expect(r.body).toMatchObject({ imported: 2, failed: 0, branch: "Uptown" });

    const x = await download(s.token, `/inventory/export?branchId=${second.id}`);
    expect(x.status).toBe(200);
    expect(x.type).toContain("spreadsheetml");
    expect(x.disposition).toMatch(/^attachment; filename="products-uptown-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    const back = new ExcelJS.Workbook();
    await back.xlsx.load(x.raw as unknown as ArrayBuffer);
    const rows = back.worksheets[0]!.getSheetValues().slice(1).map((v) => (v as unknown[]).slice(1));
    expect(rows).toEqual([
      ["Name", "SKU", "Barcode", "Category", "Brand", "Unit", "Stock", "Low stock alert", "Cost price", "Sell price"],
      ["=cmd", "", "", "", "", "pcs", 1, 5, 0, 5],
      ["Argan oil", "AO-1", "4006381333931", "Hair care", "Moroccanoil", "pcs", 4, 2, 8.5, 24],
    ]);

    // At the default branch nothing is on the shelf; CSV, with a formula-looking name made safe.
    const c = await download(s.token, "/inventory/export?format=csv");
    expect(c.type).toBe("text/csv; charset=utf-8");
    expect(c.text.replace(/^\uFEFF/, "").split("\r\n")).toEqual([
      "Name,SKU,Barcode,Category,Brand,Unit,Stock,Low stock alert,Cost price,Sell price",
      "'=cmd,,,,,pcs,0,5,0,5",
      "Argan oil,AO-1,4006381333931,Hair care,Moroccanoil,pcs,0,2,8.5,24",
      "",
    ]);

    // Another salon imports this export: same products, nothing skipped.
    const other = await salonIn(h, { timezone: "America/Toronto", email: uniqueEmail("owner") });
    const back2 = await importFile(other.token, x.raw);
    expect(back2.body).toMatchObject({ imported: 2, skipped: 0, failed: 0, withStock: 2 });

    const t = await download(s.token, "/inventory/import/template");
    expect(t.disposition).toBe('attachment; filename="products-template.xlsx"');
  });

  it("explains a file it can't use", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto", email: uniqueEmail("owner") });
    const msg = async (file: Buffer) => (await preview(s.token, file)).body.error.message;
    expect(await msg(Buffer.alloc(0))).toBe("Choose a file to import");
    expect(await msg(csv([["SKU", "Price"], ["A", "1"]]))).toBe('No column for the product name: name one "Name" and try again');
    expect(await msg(csv([["Name"]]))).toBe("The file has headers but no products");
    expect(await msg(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]))).toMatch(/old Excel file/);
    const many = csv([["Name"], ...Array.from({ length: 5001 }, (_, i) => [`P${i}`])]);
    expect(await msg(many)).toBe("A file can have at most 5,000 products; split it and import each part");
    const b = await importFile(s.token, csv([["Name"], ["Oil"]]), "nope");
    expect(b.status).toBe(400);
    expect(b.body.error.fields).toEqual({ branchId: ["Pick a branch"] });
  });

  it("owners and managers only; the front desk and other salons can't", async () => {
    const s = await salonIn(h, { timezone: "America/Toronto", email: uniqueEmail("owner") });
    const manager = await joinAs(h, s.token, "manager");
    const desk = await joinAs(h, s.token, "receptionist");
    const file = csv([["Name", "Sell price"], ["Oil", "5"]]);
    expect((await importFile(manager.token, file)).body).toMatchObject({ imported: 1 });
    expect((await importFile(desk.token, file)).status).toBe(403);
    expect((await download(desk.token, "/inventory/export")).status).toBe(403);
    expect((await importFile(undefined, file)).status).toBe(401);
    const outsider = await register(h);
    const x = await download(outsider.token, "/inventory/export?format=csv");
    if (x.status === 200) expect(x.text).not.toContain("Oil");
    else expect(x.status).toBe(403);
  });
});
