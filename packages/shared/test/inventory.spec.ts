import { categorySchema, productCreateSchema, productUpdateSchema, qtySchema, stockMovementSchema } from "../src/inventory";

const U = "4b9e0c47-5a8e-4f2a-9c1e-2d6f3b7a8c10";
const V = "7d2a1f60-3c4b-4e5d-8f9a-0b1c2d3e4f50";
const first = (r: { success: boolean; error?: { issues: { path: (string | number)[]; message: string }[] } }) =>
  r.success ? null : [r.error!.issues[0]!.path.join("."), r.error!.issues[0]!.message];

describe("products", () => {
  it("a name and a sell price; codes without spaces, blank as none; HSN 4, 6 or 8 digits", () => {
    const p = productCreateSchema.parse({ name: " Argan oil ", sellPrice: "35", sku: "", barcode: "0123456789012", hsnCode: "33059011", brand: " " });
    expect(p).toMatchObject({ name: "Argan oil", sellPrice: "35", sku: null, barcode: "0123456789012", hsnCode: "33059011", brand: null });
    expect(first(productCreateSchema.safeParse({ name: "", sellPrice: "1" }))).toEqual(["name", "Required"]);
    expect(first(productCreateSchema.safeParse({ name: "X" }))).toEqual(["sellPrice", "Invalid input"]);
    expect(first(productCreateSchema.safeParse({ name: "X", sellPrice: "1", sku: "AB 1" }))).toEqual(["sku", "No spaces"]);
    expect(first(productCreateSchema.safeParse({ name: "X", sellPrice: "1", hsnCode: "33051" }))).toEqual(["hsnCode", "4, 6 or 8 digits"]);
    expect(first(productCreateSchema.safeParse({ name: "X", sellPrice: "1.999" }))).toEqual(["sellPrice", "Up to 2 decimals"]);
    expect(first(productCreateSchema.safeParse({ name: "X", sellPrice: "1", lowStockThreshold: -1 }))).toEqual(["lowStockThreshold", "0 or more"]);
    expect(first(productCreateSchema.safeParse({ name: "X", sellPrice: "1", isRetail: false, isProfessional: false }))).toEqual(["isRetail", "Sold to clients, used in the salon, or both"]);
    expect(productCreateSchema.parse({ name: "शैम्पू", sellPrice: 0, openingStock: "12.5" }).openingStock).toBe("12.5");
  });

  it("a change changes something; quantities have up to 4 decimals", () => {
    expect(first(productUpdateSchema.safeParse({}))).toEqual(["", "Nothing to change"]);
    expect(productUpdateSchema.parse({ isActive: false })).toEqual({ isActive: false });
    expect(qtySchema.parse(" 250.0001 ")).toBe("250.0001");
    expect(qtySchema.safeParse("1.00001").success).toBe(false);
    expect(qtySchema.safeParse("-1").success).toBe(false);
    expect(first(categorySchema.safeParse({ name: " " }))).toEqual(["name", "Required"]);
  });
});

describe("stock movements by hand", () => {
  it("more than 0 (an adjustment may be 0); a transfer goes to another branch; a cost only when receiving", () => {
    expect(stockMovementSchema.parse({ productId: U, kind: "receive", qty: "6", unitCost: "12.40" })).toMatchObject({ qty: "6", unitCost: "12.40" });
    expect(stockMovementSchema.parse({ productId: U, kind: "adjust", qty: "0" }).qty).toBe("0");
    expect(first(stockMovementSchema.safeParse({ productId: U, kind: "use", qty: "0" }))).toEqual(["qty", "More than 0"]);
    expect(first(stockMovementSchema.safeParse({ productId: U, kind: "transfer", qty: "1" }))).toEqual(["toBranchId", "Pick the branch it goes to"]);
    expect(first(stockMovementSchema.safeParse({ productId: U, kind: "transfer", qty: "1", branchId: V, toBranchId: V }))).toEqual(["toBranchId", "Another branch than the one it's in"]);
    expect(first(stockMovementSchema.safeParse({ productId: U, kind: "use", qty: "1", toBranchId: V }))).toEqual(["toBranchId", "Only for a transfer"]);
    expect(first(stockMovementSchema.safeParse({ productId: U, kind: "adjust", qty: "1", unitCost: "2" }))).toEqual(["unitCost", "Only when receiving stock"]);
    expect(first(stockMovementSchema.safeParse({ productId: "x", kind: "use", qty: "1" }))).toEqual(["productId", "Pick a product"]);
  });
});
