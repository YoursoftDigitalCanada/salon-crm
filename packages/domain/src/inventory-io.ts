// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// Inventory import and export (PLAN.md §2H "import/export", source map: Pronto `components/inventory/import-inventory-modal.tsx`
// and `app/api/inventory/import|export` → here). From Pronto: the column keywords (exact header first, then a header
// containing the word), the template and export columns, numbers with a decimal comma, units defaulting to pcs, rows
// without a name dropped, and products already there (or twice in the file) skipped by barcode, SKU, or name when a row
// has neither. Ours: a column is used for one field only, and barcode, low stock and cost are looked for before SKU,
// stock and sell price so "Barcode (EAN)", "Low stock alert" and "Cost price" aren't read as those; a brand and a
// low-stock column; a product matching on either its barcode or its SKU is skipped (both are unique here, where Pronto
// looked at the SKU only when a row had no barcode); and a row with a bad number is reported, not imported as 0.

export const INVENTORY_FIELDS = [
  "name",
  "sku",
  "barcode",
  "category",
  "brand",
  "unit",
  "quantity",
  "lowStock",
  "costPrice",
  "sellPrice",
] as const;
export type InventoryField = (typeof INVENTORY_FIELDS)[number];

/** The words a header is matched on, in order (Pronto's, plus brand, low stock and a bare "price"). */
export const INVENTORY_KEYWORDS: Record<InventoryField, string[]> = {
  name: ["name", "product", "item"],
  sku: ["sku", "code"],
  barcode: ["barcode", "ean", "upc"],
  category: ["category", "group"],
  brand: ["brand"],
  unit: ["unit", "uom"],
  quantity: ["quantity", "qty", "stock"],
  costPrice: ["cost price", "cost_price", "cost"],
  sellPrice: ["sell price", "sell_price", "selling price", "retail price", "sale price", "price"],
  lowStock: ["low stock alert", "low stock", "reorder level", "reorder"],
};
/** The order headers are looked for by a word they contain: the more specific fields first. */
const CONTAINS_ORDER: InventoryField[] = [
  "name",
  "barcode",
  "sku",
  "category",
  "brand",
  "unit",
  "lowStock",
  "quantity",
  "costPrice",
  "sellPrice",
];

/** The template's and the export's columns (Pronto's, with brand and low stock alert as in its export). */
export const INVENTORY_HEADERS: Record<InventoryField, string> = {
  name: "Name",
  sku: "SKU",
  barcode: "Barcode",
  category: "Category",
  brand: "Brand",
  unit: "Unit",
  quantity: "Stock",
  costPrice: "Cost price",
  sellPrice: "Sell price",
  lowStock: "Low stock alert",
};

/** Which column (index) holds each field, or -1. Each column is used once: exact headers first, then a word inside one. */
export function detectInventoryColumns(headers: string[]): Record<InventoryField, number> {
  const norm = headers.map((h) => String(h).toLowerCase().replace(/\s+/g, " ").trim());
  const out = Object.fromEntries(INVENTORY_FIELDS.map((f) => [f, -1])) as Record<InventoryField, number>;
  const used = new Set<number>();
  const take = (f: InventoryField, test: (h: string, kw: string) => boolean) => {
    if (out[f] !== -1) return;
    for (const kw of INVENTORY_KEYWORDS[f]) {
      const i = norm.findIndex((h, j) => !used.has(j) && h !== "" && test(h, kw));
      if (i !== -1) {
        out[f] = i;
        used.add(i);
        return;
      }
    }
  };
  for (const f of CONTAINS_ORDER) take(f, (h, kw) => h === kw);
  for (const f of CONTAINS_ORDER) take(f, (h, kw) => h.includes(kw));
  return out;
}

/**
 * A number as people type it in a sheet: "1,5" (decimal comma, as Pronto reads it), "1.234,50", "1,234.50",
 * "CA$ 12.00". Null when empty; NaN when it isn't a number.
 */
export function parseSheetNumber(value: string | undefined): number | null {
  const raw = String(value ?? "").replace(/[\s\u00a0']/g, "");
  if (raw === "") return null;
  if (!/\d/.test(raw)) return Number.NaN;
  // A currency or unit around the number: "CA$12.00", "₹1250", "3pcs".
  let v = raw.replace(/^[^\d\-.,]+|[^\d.,]+$/g, "");
  const lastComma = v.lastIndexOf(",");
  const lastDot = v.lastIndexOf(".");
  if (lastComma !== -1 && lastDot !== -1) {
    // Both: the later one is the decimal mark, the other groups thousands.
    v = lastComma > lastDot ? v.replace(/\./g, "").replace(",", ".") : v.replace(/,/g, "");
  } else if (lastComma !== -1) {
    v = v.split(",").length > 2 ? v.replace(/,/g, "") : v.replace(",", ".");
  }
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : Number.NaN;
}

export interface InventoryRow {
  /** The row number in the file (the header is row 1). */
  row: number;
  name: string;
  sku: string | null;
  barcode: string | null;
  category: string | null;
  brand: string | null;
  unit: string;
  /** On the shelf now, as typed (a decimal string), or null. */
  quantity: string | null;
  costPrice: string | null;
  sellPrice: string | null;
  lowStock: number | null;
}
export type InventoryRowResult = { ok: true; value: InventoryRow } | { ok: false; row: number; reason: string; name?: string };

const cut = (s: string, max: number) => s.trim().slice(0, max);
const plain = (n: number, dp: number) => n.toFixed(dp).replace(/\.?0+$/, "") || "0";

/** One row of the file, cleaned. `null` for a row with no name (Pronto drops those without counting them as errors). */
export function mapInventoryRow(cells: string[], rowNo: number, cols: Record<InventoryField, number>): InventoryRowResult | null {
  const get = (f: InventoryField) => (cols[f] >= 0 ? String(cells[cols[f]] ?? "").trim() : "");
  const name = cut(get("name"), 120);
  if (!name) return null;
  const fail = (reason: string): InventoryRowResult => ({ ok: false, row: rowNo, reason, name });
  const code = (f: "sku" | "barcode", label: string): string | null | Error => {
    const v = get(f);
    if (!v) return null;
    if (/\s/.test(v)) return new Error(`${label} can't have spaces`);
    if (v.length > 64) return new Error(`${label} is longer than 64 characters`);
    return v;
  };
  const sku = code("sku", "SKU");
  if (sku instanceof Error) return fail(sku.message);
  const barcode = code("barcode", "Barcode");
  if (barcode instanceof Error) return fail(barcode.message);

  const money = (f: "costPrice" | "sellPrice", label: string): string | null | Error => {
    const n = parseSheetNumber(get(f));
    if (n === null) return null;
    if (Number.isNaN(n)) return new Error(`${label} isn't a number: ${get(f)}`);
    if (n < 0) return new Error(`${label} can't be below 0`);
    if (n > 10_000_000) return new Error(`${label} is too large`);
    return plain(Math.round(n * 100) / 100, 2);
  };
  const costPrice = money("costPrice", "Cost price");
  if (costPrice instanceof Error) return fail(costPrice.message);
  const sellPrice = money("sellPrice", "Sell price");
  if (sellPrice instanceof Error) return fail(sellPrice.message);

  const q = parseSheetNumber(get("quantity"));
  if (q !== null && Number.isNaN(q)) return fail(`Stock isn't a number: ${get("quantity")}`);
  if (q !== null && q < 0) return fail("Stock can't be below 0");
  if (q !== null && q > 1_000_000) return fail("Stock is too large");
  const low = parseSheetNumber(get("lowStock"));
  if (low !== null && (Number.isNaN(low) || !Number.isInteger(low) || low < 0 || low > 100_000))
    return fail(`Low stock alert must be a whole number from 0 to 100000: ${get("lowStock")}`);

  return {
    ok: true,
    value: {
      row: rowNo,
      name,
      sku,
      barcode,
      category: cut(get("category"), 60) || null,
      brand: cut(get("brand"), 80) || null,
      unit: cut(get("unit"), 20) || "pcs",
      quantity: q === null ? null : plain(Math.round(q * 10_000) / 10_000, 4),
      costPrice,
      sellPrice,
      lowStock: low,
    },
  };
}

/** What's there already, to skip products the salon has (Pronto's rule, see the header). */
export interface ExistingProducts {
  barcodes: Iterable<string>;
  skus: Iterable<string>;
  /** Names of products with neither a barcode nor a SKU. */
  names: Iterable<string>;
}

/**
 * Splits rows into new ones and ones skipped as duplicates: of a product already there or of a row earlier in the file.
 * A row with a barcode or SKU is matched on those; one with neither, on its name (case and spaces ignored).
 */
export function dedupeInventoryRows(rows: InventoryRow[], existing: ExistingProducts) {
  const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const barcodes = new Set(existing.barcodes);
  const skus = new Set(existing.skus);
  const names = new Set([...existing.names].map(key));
  const fresh: InventoryRow[] = [];
  const skipped: { row: number; name: string; reason: string }[] = [];
  for (const r of rows) {
    let reason: string | null = null;
    if (r.barcode && barcodes.has(r.barcode)) reason = `Barcode ${r.barcode} is there already`;
    else if (r.sku && skus.has(r.sku)) reason = `SKU ${r.sku} is there already`;
    else if (!r.barcode && !r.sku && names.has(key(r.name))) reason = `${r.name} is there already`;
    if (reason) {
      skipped.push({ row: r.row, name: r.name, reason });
      continue;
    }
    if (r.barcode) barcodes.add(r.barcode);
    if (r.sku) skus.add(r.sku);
    if (!r.barcode && !r.sku) names.add(key(r.name));
    fresh.push(r);
  }
  return { fresh, skipped };
}
