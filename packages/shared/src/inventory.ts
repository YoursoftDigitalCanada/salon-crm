import { z } from "zod";
import { optionalText, priceSchema } from "./onboarding";
import { e164Schema } from "./validation";

/**
 * Inventory (PLAN.md §2H, §5.8, Phase 9): products with SKU, barcode, category, brand, unit, cost and sell price, tax,
 * retail or professional use; stock per branch kept by a ledger of movements.
 */

const uuid = (what: string) => z.string().uuid(`Pick a ${what}`);

/** The units a product is counted in (Pronto's list); anything else can be typed. */
export const PRODUCT_UNITS = ["pcs", "g", "kg", "ml", "l", "bottle", "box", "pack"] as const;

/** A quantity of stock: up to 4 decimals (ml, g), never more than a million. */
export const qtySchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,7}(?:\.\d{1,4})?$/.test(v), "A number, up to 4 decimals")
  .refine((v) => Number(v) <= 1_000_000, "Too large");

const code = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `At most ${max} characters`)
    .refine((v) => !/\s/.test(v), "No spaces")
    .transform((v) => v || null)
    .nullable()
    .optional();

const productFields = {
  name: z.string().trim().min(1, "Required").max(120, "At most 120 characters"),
  brand: optionalText(80),
  sku: code(64),
  barcode: code(64),
  unit: z.string().trim().min(1, "Required").max(20, "At most 20 characters").optional(),
  costPrice: priceSchema.optional(),
  sellPrice: priceSchema,
  taxRateId: uuid("tax rate").nullable().optional(),
  /** GST goods code (India): 4, 6 or 8 digits. */
  hsnCode: z
    .string()
    .trim()
    .regex(/^(\d{4}|\d{6}|\d{8})?$/, "4, 6 or 8 digits")
    .transform((v) => v || null)
    .nullable()
    .optional(),
  /** Low stock at or below this many (0: never). */
  lowStockThreshold: z.number().int("A whole number").min(0, "0 or more").max(100_000, "At most 100000").optional(),
  /** Sold to clients at the till. */
  isRetail: z.boolean().optional(),
  /** Used in the salon (colour, developer…). */
  isProfessional: z.boolean().optional(),
  categoryId: uuid("category").nullable().optional(),
  isActive: z.boolean().optional(),
};
const someUse = <T extends { isRetail?: boolean; isProfessional?: boolean }>(v: T, ctx: z.RefinementCtx) => {
  if (v.isRetail === false && v.isProfessional === false)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["isRetail"], message: "Sold to clients, used in the salon, or both" });
};

export const productCreateSchema = z
  .object({
    ...productFields,
    /** Stock on the shelf now, at the branch (the default branch when left out). */
    openingStock: qtySchema.optional(),
    branchId: uuid("branch").optional(),
  })
  .superRefine(someUse);
export const productUpdateSchema = z
  .object(productFields)
  .partial()
  .superRefine(someUse)
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ProductCreate = z.infer<typeof productCreateSchema>;
export type ProductUpdate = z.infer<typeof productUpdateSchema>;

export const STOCK_FILTERS = ["low", "out"] as const;
/** GET /inventory/products. */
export const productListSchema = z.object({
  q: z.string().trim().max(60).optional(),
  categoryId: uuid("category").optional(),
  status: z.enum(["active", "inactive"]).optional(),
  /** low: at or below its threshold (and above 0); out: none left. */
  stock: z.enum(STOCK_FILTERS).optional(),
  /** Stock at this branch (the default branch when left out). */
  branchId: uuid("branch").optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type ProductListQuery = z.infer<typeof productListSchema>;

export const categorySchema = z.object({ name: z.string().trim().min(1, "Required").max(60, "At most 60 characters") });
export type CategoryInput = z.infer<typeof categorySchema>;

/**
 * POST /inventory/movements: stock in or out by hand. `receive`: stock delivered (with what it cost); `use`: taken
 * for the salon's own use; `adjust`: the count is now `qty`; `transfer`: moved to another branch. Sales, refunds,
 * purchase orders and stocktakes move stock by themselves.
 */
export const MOVEMENT_KINDS = ["receive", "use", "adjust", "transfer"] as const;
export const stockMovementSchema = z
  .object({
    productId: uuid("product"),
    kind: z.enum(MOVEMENT_KINDS),
    /** From this branch (the default branch when left out). */
    branchId: uuid("branch").optional(),
    toBranchId: uuid("branch").optional(),
    qty: qtySchema,
    unitCost: priceSchema.optional(),
    note: optionalText(300),
  })
  .superRefine((v, ctx) => {
    if (v.kind !== "adjust" && Number(v.qty) <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["qty"], message: "More than 0" });
    if (v.kind === "transfer" && !v.toBranchId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["toBranchId"], message: "Pick the branch it goes to" });
    if (v.kind !== "transfer" && v.toBranchId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["toBranchId"], message: "Only for a transfer" });
    if (v.kind === "transfer" && v.toBranchId && v.toBranchId === v.branchId)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["toBranchId"], message: "Another branch than the one it's in" });
    if (v.kind !== "receive" && v.unitCost !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unitCost"], message: "Only when receiving stock" });
  });
export type StockMovementInput = z.infer<typeof stockMovementSchema>;

/** GET /inventory/products/:id/movements: newest first, a page at a time. */
export const movementListSchema = z.object({
  branchId: uuid("branch").optional(),
  before: uuid("movement").optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type MovementListQuery = z.infer<typeof movementListSchema>;

/* ---------------- suppliers and purchase orders (PLAN.md §2H "Suppliers + purchase orders → receive stock") ---------------- */

const supplierPhone = z.union([e164Schema, z.literal("").transform(() => null)]).nullable().optional();
const supplierEmail = z.union([z.string().trim().toLowerCase().email("Enter a valid email address").max(254), z.literal("").transform(() => null)]).nullable().optional();

/** A supplier the salon buys from: who to call, and its tax number (GST/HST number in Canada, GSTIN in India). */
export const supplierSchema = z.object({
  name: z.string().trim().min(1, "Required").max(120, "At most 120 characters"),
  phone: supplierPhone,
  email: supplierEmail,
  /** Kept in `suppliers.gstin`; any country's tax number, as printed on the supplier's invoices. */
  taxNumber: optionalText(30),
  address: optionalText(300),
});
export const supplierUpdateSchema = supplierSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type SupplierInput = z.infer<typeof supplierSchema>;
export type SupplierUpdate = z.infer<typeof supplierUpdateSchema>;

export const PO_STATUSES = ["draft", "ordered", "partial", "received", "cancelled"] as const;

const poLine = z.object({
  productId: uuid("product"),
  qty: qtySchema.refine((v) => Number(v) > 0, "More than 0"),
  unitCost: priceSchema,
});
const poLines = z
  .array(poLine)
  .min(1, "Add at least one product")
  .max(100, "At most 100 products")
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((it, i) => {
      if (seen.has(it.productId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "productId"], message: "Already on the order" });
      seen.add(it.productId);
    });
  });
const expectedAt = z
  .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date"), z.literal("").transform(() => null)])
  .nullable()
  .optional();

/**
 * POST /inventory/purchase-orders: a draft order to a supplier for a branch (the default branch when left out). PATCH
 * changes a draft only; once ordered it is received (in parts) or cancelled.
 */
export const purchaseOrderSchema = z.object({
  supplierId: uuid("supplier"),
  branchId: uuid("branch").optional(),
  expectedAt,
  note: optionalText(500),
  items: poLines,
});
export const purchaseOrderUpdateSchema = purchaseOrderSchema
  .omit({ branchId: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type PurchaseOrderInput = z.infer<typeof purchaseOrderSchema>;
export type PurchaseOrderUpdate = z.infer<typeof purchaseOrderUpdateSchema>;

/** POST /inventory/purchase-orders/:id/receive: what came in of each line (some lines can be left for later). */
export const poReceiveSchema = z.object({
  items: z
    .array(z.object({ itemId: uuid("line"), qty: qtySchema.refine((v) => Number(v) > 0, "More than 0") }))
    .min(1, "Enter what came in")
    .max(100),
  note: optionalText(300),
});
export type PoReceiveInput = z.infer<typeof poReceiveSchema>;

export const poListSchema = z.object({
  status: z.enum(PO_STATUSES).optional(),
  supplierId: uuid("supplier").optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type PoListQuery = z.infer<typeof poListSchema>;

/* ---------------- stocktake (PLAN.md §2H "stock-take", review log #36) ---------------- */

export const STOCKTAKE_STATUSES = ["open", "completed", "cancelled"] as const;

/** POST /inventory/stocktakes: count a branch (the default one when none is named). */
export const stocktakeStartSchema = z.object({
  branchId: uuid("branch").optional(),
  /** Only these products' categories (all of them when left out). */
  categoryId: uuid("category").optional(),
});
export type StocktakeStart = z.infer<typeof stocktakeStartSchema>;

/** PATCH /inventory/stocktakes/:id: what was counted on the shelf; null takes a count back. */
export const stocktakeCountSchema = z.object({
  items: z
    .array(z.object({ itemId: uuid("line"), counted: qtySchema.nullable() }))
    .min(1, "Nothing counted")
    .max(1000),
});
export type StocktakeCount = z.infer<typeof stocktakeCountSchema>;

export const stocktakeListSchema = z.object({
  status: z.enum(STOCKTAKE_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type StocktakeListQuery = z.infer<typeof stocktakeListSchema>;

/* ---------------- the bell (in-app notifications; low stock is the first kind, Phase 9) ---------------- */

/** POST /notifications/read: these (or, with none named, all of mine in this salon) are read. */
export const notificationsReadSchema = z.object({ ids: z.array(uuid("notification")).max(200).optional() });
export type NotificationsRead = z.infer<typeof notificationsReadSchema>;

/** GET /inventory/export: every product with its stock at the branch (the default branch when left out). */
export const inventoryExportSchema = z.object({
  format: z.enum(["xlsx", "csv"]).default("xlsx"),
  branchId: uuid("branch").optional(),
});
export type InventoryExportQuery = z.infer<typeof inventoryExportSchema>;
/** POST /inventory/import: the multipart "branchId" field, where what's on the shelf goes (the default branch when left out). */
export const inventoryImportSchema = z.object({ branchId: uuid("branch").optional() });
