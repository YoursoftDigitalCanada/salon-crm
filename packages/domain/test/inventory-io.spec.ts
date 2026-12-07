// Inventory import (Pronto's column keywords and duplicate rules, see src/inventory-io.ts).
import { dedupeInventoryRows, detectInventoryColumns, INVENTORY_FIELDS, INVENTORY_HEADERS, type InventoryRow, mapInventoryRow, parseSheetNumber } from "../src/inventory-io";

const cols = (headers: string[]) => detectInventoryColumns(headers);

describe("detectInventoryColumns", () => {
  it("reads our own template and export back", () => {
    const headers = INVENTORY_FIELDS.map((f) => INVENTORY_HEADERS[f]);
    const c = cols(headers);
    for (const [i, f] of INVENTORY_FIELDS.entries()) expect(c[f]).toBe(i);
  });

  it("matches Pronto's words, exact first, then inside a header", () => {
    const c = cols(["Item", "EAN", "Group", "UOM", "Qty", "Cost", "Retail price", "Notes"]);
    expect(c).toMatchObject({ name: 0, barcode: 1, category: 2, unit: 3, quantity: 4, costPrice: 5, sellPrice: 6, sku: -1, brand: -1, lowStock: -1 });
  });

  it("uses a column once, and the specific field first", () => {
    const c = cols(["Product code", "Product name", "Barcode (EAN)", "Low stock level", "In stock", "Cost price", "Price"]);
    expect(c).toMatchObject({ name: 1, sku: 0, barcode: 2, lowStock: 3, quantity: 4, costPrice: 5, sellPrice: 6 });
  });

  it("no name column: -1", () => {
    expect(cols(["SKU", "Price"]).name).toBe(-1);
  });
});

describe("parseSheetNumber", () => {
  it.each([
    ["", null],
    ["12", 12],
    ["1,5", 1.5],
    ["1.234,50", 1234.5],
    ["1,234.50", 1234.5],
    ["1,234,567", 1234567],
    ["CA$ 12.00", 12],
    ["₹ 1 250", 1250],
    ["3 pcs", 3],
    ["-2", -2],
    ["abc", Number.NaN],
  ])("%s → %s", (v, n) => {
    expect(parseSheetNumber(v)).toEqual(n);
  });
});

describe("mapInventoryRow", () => {
  const c = cols(["Name", "SKU", "Barcode", "Category", "Brand", "Unit", "Stock", "Cost price", "Sell price", "Low stock alert"]);
  it("cleans a row; unit defaults to pcs", () => {
    expect(mapInventoryRow([" Argan oil ", "AO-1", "", "Hair care", "Moroccanoil", "", "3,5", "8", "20.5", "4"], 2, c)).toEqual({
      ok: true,
      value: { row: 2, name: "Argan oil", sku: "AO-1", barcode: null, category: "Hair care", brand: "Moroccanoil", unit: "pcs", quantity: "3.5", costPrice: "8", sellPrice: "20.5", lowStock: 4 },
    });
  });
  it("drops a row without a name", () => {
    expect(mapInventoryRow(["", "X"], 3, c)).toBeNull();
  });
  it.each([
    [["Oil", "A 1"], "SKU can't have spaces"],
    [["Oil", "", "", "", "", "", "lots"], "Stock isn't a number: lots"],
    [["Oil", "", "", "", "", "", "-1"], "Stock can't be below 0"],
    [["Oil", "", "", "", "", "", "", "", "free"], "Sell price isn't a number: free"],
    [["Oil", "", "", "", "", "", "", "-3"], "Cost price can't be below 0"],
    [["Oil", "", "", "", "", "", "", "", "", "2.5"], "Low stock alert must be a whole number from 0 to 100000: 2.5"],
  ])("reports %j", (cells, reason) => {
    expect(mapInventoryRow(cells, 7, c)).toEqual({ ok: false, row: 7, reason, name: "Oil" });
  });
});

describe("dedupeInventoryRows", () => {
  const row = (r: number, name: string, sku: string | null = null, barcode: string | null = null): InventoryRow => ({
    row: r, name, sku, barcode, category: null, brand: null, unit: "pcs", quantity: null, costPrice: null, sellPrice: null, lowStock: null,
  });
  it("skips what's there and what's twice in the file, by barcode, SKU or name", () => {
    const { fresh, skipped } = dedupeInventoryRows(
      [row(2, "Oil", null, "111"), row(3, "Gel", "G-1"), row(4, "Spray"), row(5, "Wax", "W-1", "999"), row(6, "Wax again", "W-1"), row(7, "  spray "), row(8, "Shampoo", "S-1", "222"), row(9, "Comb")],
      { barcodes: ["111"], skus: ["G-1", "S-1"], names: ["Comb"] },
    );
    expect(fresh.map((r) => r.row)).toEqual([4, 5]);
    expect(skipped).toEqual([
      { row: 2, name: "Oil", reason: "Barcode 111 is there already" },
      { row: 3, name: "Gel", reason: "SKU G-1 is there already" },
      { row: 6, name: "Wax again", reason: "SKU W-1 is there already" },
      { row: 7, name: "  spray ", reason: "  spray  is there already" },
      { row: 8, name: "Shampoo", reason: "SKU S-1 is there already" },
      { row: 9, name: "Comb", reason: "Comb is there already" },
    ]);
  });
});
