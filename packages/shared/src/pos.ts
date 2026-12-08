import { z } from "zod";
import { optionalText, priceSchema } from "./onboarding";
import { e164Schema, emailSchema } from "./validation";

/** POS sales (PLAN.md §2G "POS & checkout", §5.7). Money is sent as text with up to 2 decimals ("49.99"). */

const uuid = (what: string) => z.string().uuid(`Not a valid ${what}`);
/** A required amount of money: "Required" when it's missing, not the union's "Invalid input". */
const amount = z.custom<string | number>((v) => v !== undefined && v !== null && v !== "", "Required").pipe(priceSchema);

/** 12.5 → 12.5 % off; a fixed discount is an amount of money. */
export const discountSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("percent"),
    value: z
      .union([z.string(), z.number()])
      .transform((v) => String(v).trim())
      .refine((v) => /^\d{1,3}(?:\.\d{1,2})?$/.test(v) && Number(v) <= 100, "Between 0 and 100 %, up to 2 decimals"),
  }),
  z.object({ type: z.literal("fixed"), amount }),
]);
export type DiscountInput = z.infer<typeof discountSchema>;

export const SALE_ITEM_TYPES = ["service", "product"] as const;

const catalogItemSchema = z.object({
  type: z.enum(SALE_ITEM_TYPES),
  /** The service or product sold. */
  refId: uuid("item"),
  qty: z.number().int("A whole number").min(1, "At least 1").max(999, "At most 999").default(1),
  /** A price other than the menu's (a "from" price, a stylist's own price agreed with the client). */
  unitPrice: priceSchema.optional(),
  /** Who did the service or sold the product (commissions). */
  staffId: uuid("staff member").nullable().optional(),
  discount: discountSchema.nullable().optional(),
  /** A service paid for by one of the client's packages: this session comes off it and the line costs nothing. */
  clientPackageId: uuid("package").nullable().optional(),
});

/** A package of sessions sold to the client (each one bought becomes theirs once the sale is paid). */
const packageItemSchema = z.object({
  type: z.literal("package"),
  refId: uuid("package"),
  qty: z.number().int("A whole number").min(1, "At least 1").max(20, "At most 20").default(1),
});

/** A membership plan sold to the client: they're a member for one period once the sale is paid. */
const membershipItemSchema = z.object({
  type: z.literal("membership"),
  refId: uuid("membership plan"),
});

/** The most one gift card can be sold for. */
export const GIFT_CARD_MAX = 2_000;
/** A gift card sold for its face value (a code to spend later; no tax now, no discount). */
const giftCardItemSchema = z.object({
  type: z.literal("gift_card"),
  amount: amount.refine((v) => Number(v) > 0, "More than 0").refine((v) => Number(v) <= GIFT_CARD_MAX, `At most ${GIFT_CARD_MAX}`),
});

/** The most credit one top-up can add to a client's wallet. */
export const WALLET_TOP_UP_MAX = 10_000;
/** Credit put on the client's wallet, paid for now and spent later (no tax, no discount). */
const walletItemSchema = z.object({
  type: z.literal("wallet"),
  amount: amount.refine((v) => Number(v) > 0, "More than 0").refine((v) => Number(v) <= WALLET_TOP_UP_MAX, `At most ${WALLET_TOP_UP_MAX}`),
});

export const saleItemSchema = z.discriminatedUnion("type", [catalogItemSchema, packageItemSchema, membershipItemSchema, walletItemSchema, giftCardItemSchema]);
export type SaleItemInput = z.infer<typeof saleItemSchema>;
export type CatalogItemInput = z.infer<typeof catalogItemSchema>;

/**
 * Ways to pay at the till. `loyalty`: the client's points, by their worth; `wallet`: credit the client holds at the
 * salon; `gift_card`: a gift card, its code in `reference`.
 */
export const TILL_METHODS = ["cash", "card", "upi", "bank", "online", "loyalty", "wallet", "gift_card"] as const;

export const salePaymentSchema = z.object({
  method: z.enum(TILL_METHODS),
  /** For cash, what the client handed over: more than due gives change. */
  amount: amount.refine((v) => Number(v) > 0, "More than 0"),
  reference: optionalText(100),
});
export type SalePaymentInput = z.infer<typeof salePaymentSchema>;

/**
 * POST /sales: ring up a sale. With payments that cover the total it is paid and gets its invoice number at once;
 * otherwise it stays open (or part paid) for more payments.
 */
export const saleCreateSchema = z.object({
  branchId: uuid("branch").optional(),
  clientId: uuid("client").nullable().optional(),
  /** Checking out a booking: its client, and its paid deposit counts as paid. */
  appointmentId: uuid("appointment").nullable().optional(),
  items: z.array(saleItemSchema).min(1, "Add something to sell").max(100, "At most 100 lines"),
  cartDiscount: discountSchema.nullable().optional(),
  /** A coupon the client brings (not together with a cart discount typed at the till). */
  couponCode: z
    .string()
    .transform((v) => v.replace(/\s+/g, "").toUpperCase())
    .pipe(z.string().max(30, "At most 30 characters"))
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional(),
  tip: priceSchema.optional(),
  payments: z.array(salePaymentSchema).max(6, "At most 6 payments").default([]),
  /** India: the client's state (2-letter code) when it differs from the branch's: IGST instead of CGST + SGST. */
  placeOfSupply: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "A 2-letter state code")
    .nullable()
    .optional(),
  /** India B2B: the client's GSTIN, printed on the invoice. */
  clientGstin: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "Not a valid GSTIN")
    .nullable()
    .optional(),
  note: optionalText(500),
});
export type SaleCreate = z.infer<typeof saleCreateSchema>;

/** POST /sales/quote: what a cart comes to (the POS screen shows it as the cart changes); nothing is saved. */
export const saleQuoteSchema = saleCreateSchema.omit({ payments: true });
export type SaleQuoteInput = z.infer<typeof saleQuoteSchema>;

/** POST /sales/:id/payments */
export const salePaymentsSchema = z.object({ payments: z.array(salePaymentSchema).min(1, "Add a payment").max(6, "At most 6 payments") });
export type SalePaymentsInput = z.infer<typeof salePaymentsSchema>;

/** GET /sales */
export const saleListSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD").optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD").optional(),
  clientId: uuid("client").optional(),
  status: z.enum(["open", "paid", "partially_paid", "refunded", "void"]).optional(),
  q: z.string().trim().max(60).optional(),
  before: uuid("sale").optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SaleListQuery = z.infer<typeof saleListSchema>;

/**
 * POST /sales/:id/refund. Without `items`, everything not yet given back (the tip too). With `items`, those lines
 * (how many of each); `tip` also gives the tip back. The money goes back on the sale's own payments, newest first.
 */
export const saleRefundSchema = z
  .object({
    items: z
      .array(z.object({ itemId: uuid("sale line"), qty: z.number().int("A whole number").min(1, "At least 1").max(999, "At most 999") }))
      .min(1, "Pick what to refund")
      .max(100, "At most 100 lines")
      .optional(),
    tip: z.boolean().default(false),
    /** Put products back on the shelf (counted when inventory is on). */
    restock: z.boolean().default(false),
    reason: z.string().trim().min(1, "Required").max(200, "At most 200 characters"),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.items?.forEach((it, i) => {
      if (seen.has(it.itemId)) ctx.addIssue({ code: "custom", path: ["items", i, "itemId"], message: "This line is already in the refund" });
      seen.add(it.itemId);
    });
  });
export type SaleRefundInput = z.infer<typeof saleRefundSchema>;

/** POST /sales/:id/void: cancel a sale rung up by mistake. */
export const saleVoidSchema = z.object({ reason: z.string().trim().min(1, "Required").max(200, "At most 200 characters") });
export type SaleVoidInput = z.infer<typeof saleVoidSchema>;

/** POST /register-sessions: open the cash drawer of a branch (the main one unless given) with the float counted in it. */
export const registerOpenSchema = z.object({
  branchId: uuid("branch").optional(),
  openingCash: amount,
});
export type RegisterOpenInput = z.infer<typeof registerOpenSchema>;

/** POST /register-sessions/:id/cash: cash put in (change from the bank) or taken out (to the bank, petty cash). */
export const cashMovementSchema = z.object({
  type: z.enum(["cash_in", "cash_out"]),
  amount: amount.refine((v) => Number(v) > 0, "More than 0"),
  reason: z.string().trim().min(1, "Required").max(200, "At most 200 characters"),
});
export type CashMovementInput = z.infer<typeof cashMovementSchema>;

/** POST /register-sessions/:id/close: the cash counted in the drawer at the end of the day. */
export const registerCloseSchema = z.object({
  closingCash: amount,
  note: optionalText(500),
});
export type RegisterCloseInput = z.infer<typeof registerCloseSchema>;

/** GET /register-sessions */
export const registerListSchema = z.object({
  branchId: uuid("branch").optional(),
  status: z.enum(["open", "closed"]).optional(),
  before: uuid("register session").optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type RegisterListQuery = z.infer<typeof registerListSchema>;

/** GET /products (the till's lookup until inventory, Phase 9, adds managing them): by words or an exact barcode. */
export const productLookupSchema = z.object({
  q: z.string().trim().max(60).optional(),
  barcode: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(40),
});
export type ProductLookupQuery = z.infer<typeof productLookupSchema>;

/* ---------------- receipts (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp") ---------------- */

/** An optional code: spaces dropped and upper-cased, "" means none. */
const code = (re: RegExp, message: string) =>
  z
    .string()
    .transform((v) => v.replace(/\s+/g, "").toUpperCase())
    .refine((v) => v === "" || re.test(v), message)
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();

/**
 * Settings → Receipts: what the salon prints on every receipt. Canada: the GST/HST number (the business number with
 * its RT account, "123456789 RT0001") and, in Quebec, the QST number ("1234567890 TQ0001"). India: the GSTIN.
 * Invoice prefix: India allows at most 16 characters in an invoice number (letters, digits, "-" and "/"), and ours
 * add 6 digits, so at most 10.
 */
export const receiptSettingsSchema = z.object({
  legalName: optionalText(200),
  gstin: code(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, "Not a valid GSTIN"),
  gstHstNumber: code(/^\d{9}RT\d{4}$/, "Like 123456789 RT0001").transform((v) => (v ? `${v.slice(0, 9)} ${v.slice(9)}` : v)),
  qstNumber: code(/^\d{10}TQ\d{4}$/, "Like 1234567890 TQ0001").transform((v) => (v ? `${v.slice(0, 10)} ${v.slice(10)}` : v)),
  invoicePrefix: z
    .string()
    .trim()
    .max(10, "At most 10 characters")
    .regex(/^[A-Za-z0-9/-]*$/, "Letters, digits, - and / only")
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional(),
  receiptHeader: optionalText(300),
  receiptFooter: optionalText(300),
});
export type ReceiptSettingsInput = z.infer<typeof receiptSettingsSchema>;

export const RECEIPT_CHANNELS = ["email", "sms", "whatsapp"] as const;
export type ReceiptChannel = (typeof RECEIPT_CHANNELS)[number];

/**
 * POST /sales/:id/send: the receipt to the client by email (the PDF attached), text message or WhatsApp (a link to
 * the PDF). Without `to` it goes to the sale's client.
 */
export const saleSendSchema = z
  .object({
    channel: z.enum(RECEIPT_CHANNELS),
    to: z
      .string()
      .trim()
      .max(254, "At most 254 characters")
      .transform((v) => (v === "" ? undefined : v))
      .optional(),
  })
  .superRefine((d, ctx) => {
    if (d.to === undefined) return;
    const r = d.channel === "email" ? emailSchema.safeParse(d.to) : e164Schema.safeParse(d.to);
    if (!r.success) ctx.addIssue({ code: "custom", path: ["to"], message: r.error.issues[0]!.message });
  })
  .transform((d) => (d.to !== undefined && d.channel === "email" ? { ...d, to: d.to.toLowerCase() } : d));
export type SaleSendInput = z.infer<typeof saleSendSchema>;

/* ---------------- coupons (PLAN.md §2G "Discounts (line/cart, % or fixed, coupon codes)") ---------------- */

export const COUPON_TYPES = ["percent", "fixed"] as const;
/** What a coupon takes money off: the whole cart, or only its services or only its products. */
export const COUPON_SCOPES = ["all", "services", "products"] as const;
export type CouponScope = (typeof COUPON_SCOPES)[number];

const dateOnly = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), "Not a date")
  .or(z.literal("").transform(() => null))
  .nullable()
  .optional();

const maxUses = z.number().int("A whole number").min(1, "At least 1").max(1_000_000, "Too large").nullable();

const couponFields = {
  /** What the client says or types: letters, digits, - and _ (spaces dropped, upper-cased). */
  code: z
    .string()
    .transform((v) => v.replace(/\s+/g, "").toUpperCase())
    .refine((v) => v.length > 0, "Required")
    .refine((v) => /^[A-Z0-9_-]{3,30}$/.test(v), "3 to 30 letters, digits, - or _"),
  type: z.enum(COUPON_TYPES),
  /** Percent off (10 = 10 %) or an amount of money off. */
  value: amount,
  /** The least the cart must come to (before tax) for the coupon to work. */
  minSpend: priceSchema.default("0"),
  /** How many times it can be used in all; null: no limit. */
  maxUses: maxUses.default(null),
  /** First and last day it works (the salon's dates); null: no limit. */
  validFrom: dateOnly,
  validTo: dateOnly,
  appliesTo: z.enum(COUPON_SCOPES).default("all"),
  description: optionalText(200),
  isActive: z.boolean().default(true),
};

type CouponShape = { type?: unknown; value?: unknown; validFrom?: unknown; validTo?: unknown };
const couponRules = (d: CouponShape, ctx: z.RefinementCtx) => {
  if (d.value !== undefined) {
    if (Number(d.value) <= 0) ctx.addIssue({ code: "custom", path: ["value"], message: "More than 0" });
    else if (d.type === "percent" && Number(d.value) > 100) ctx.addIssue({ code: "custom", path: ["value"], message: "At most 100 %" });
  }
  if (typeof d.validFrom === "string" && typeof d.validTo === "string" && d.validTo < d.validFrom) ctx.addIssue({ code: "custom", path: ["validTo"], message: "On or after the first day" });
};

/** POST /coupons */
export const couponCreateSchema = z.object(couponFields).superRefine(couponRules);
export type CouponCreate = z.infer<typeof couponCreateSchema>;

/** PATCH /coupons/:id: only what changes (the API checks the result as a whole). */
export const couponUpdateSchema = z
  .object({
    code: couponFields.code,
    type: couponFields.type,
    value: amount,
    minSpend: priceSchema,
    maxUses,
    validFrom: dateOnly,
    validTo: dateOnly,
    appliesTo: z.enum(COUPON_SCOPES),
    description: optionalText(200),
    isActive: z.boolean(),
  })
  .partial()
  .superRefine(couponRules);
export type CouponUpdate = z.infer<typeof couponUpdateSchema>;

/** GET /coupons */
export const couponListSchema = z.object({
  q: z.string().trim().max(30).optional(),
  status: z.enum(["active", "paused", "expired", "scheduled", "used_up"]).optional(),
});
export type CouponListQuery = z.infer<typeof couponListSchema>;

/* ---------------- staff commissions (PLAN.md §2G "Staff commissions (per service/product %, or fixed) + commission report") ---------------- */

/** A month of the salon, "2026-12". */
export const periodSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "A month like 2026-12");

/** GET /commissions/report: each stylist's sales and commission for a month. */
export const commissionReportSchema = z.object({ period: periodSchema });
export type CommissionReportQuery = z.infer<typeof commissionReportSchema>;

/** GET /commissions: the lines behind one stylist's commission for a month. */
export const commissionListSchema = z.object({ period: periodSchema, staffId: uuid("staff member") });
export type CommissionListQuery = z.infer<typeof commissionListSchema>;

/** POST /commissions/payout: a stylist's commission for a month is paid out (what isn't marked paid yet). */
export const commissionPayoutSchema = z.object({ period: periodSchema, staffId: uuid("staff member") });
export type CommissionPayoutInput = z.infer<typeof commissionPayoutSchema>;

/* ---------------- loyalty points (PLAN.md §2G "Loyalty points") ---------------- */

/**
 * Settings → Loyalty: clients earn `earnPerUnit` points for each 1.00 they spend (before tax, after discounts; not on
 * what they pay with points); a point is worth `pointValue` at the till, from `minRedeem` points at a time, for at most
 * `maxRedeemPct` % of a sale.
 */
export const loyaltySettingsSchema = z.object({
  enabled: z.boolean(),
  earnPerUnit: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d{1,4}(?:\.\d{1,2})?$/.test(v) && Number(v) <= 1000, "0 to 1000, up to 2 decimals"),
  pointValue: priceSchema.refine((v) => Number(v) > 0, "More than 0").refine((v) => Number(v) <= 1000, "At most 1000"),
  minRedeem: z.number({ invalid_type_error: "A whole number", required_error: "Required" }).int("A whole number").min(0, "0 or more").max(1_000_000, "Too large"),
  maxRedeemPct: z.number({ invalid_type_error: "A whole number", required_error: "Required" }).int("A whole number").min(1, "At least 1 %").max(100, "At most 100 %"),
});
export type LoyaltySettings = z.infer<typeof loyaltySettingsSchema>;
export const LOYALTY_DEFAULTS: LoyaltySettings = { enabled: false, earnPerUnit: "1", pointValue: "0.05", minRedeem: 100, maxRedeemPct: 100 };

/** POST /clients/:id/loyalty: points given (goodwill, a birthday) or taken off by hand, with why. */
export const loyaltyAdjustSchema = z.object({
  points: z
    .number()
    .int("A whole number")
    .min(-1_000_000, "Too large")
    .max(1_000_000, "Too large")
    .refine((v) => v !== 0, "Not 0"),
  note: z.string().trim().min(1, "Required").max(200, "At most 200 characters"),
});
export type LoyaltyAdjustInput = z.infer<typeof loyaltyAdjustSchema>;

/* ---------------- client wallet (PLAN.md §2G "client wallet/credit") ---------------- */

/** POST /clients/:id/wallet: credit given (goodwill, money paid outside the till) or taken off by hand, with why. */
export const walletAdjustSchema = z.object({
  amount: z
    .custom<string | number>((v) => v !== undefined && v !== null && v !== "", "Required")
    .transform((v) => String(v).trim())
    .refine((v) => /^-?\d{1,8}(?:\.\d{1,2})?$/.test(v), "An amount, up to 2 decimals (- to take off)")
    .refine((v) => Number(v) !== 0, "Not 0")
    .refine((v) => Math.abs(Number(v)) <= WALLET_TOP_UP_MAX, `At most ${WALLET_TOP_UP_MAX}`),
  note: z.string().trim().min(1, "Required").max(200, "At most 200 characters"),
});
export type WalletAdjustInput = z.infer<typeof walletAdjustSchema>;

/* ---------------- packages (PLAN.md §2G "memberships/packages (prepaid N sessions)") ---------------- */

/** A package's sessions: which service, how many times. */
export const packageServiceSchema = z.object({
  serviceId: uuid("service"),
  qty: z.number({ invalid_type_error: "A whole number", required_error: "Required" }).int("A whole number").min(1, "At least 1").max(100, "At most 100"),
});

const packageItems = z
  .array(packageServiceSchema)
  .min(1, "Add at least one service")
  .max(20, "At most 20 services")
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((it, i) => {
      if (seen.has(it.serviceId)) ctx.addIssue({ code: "custom", path: [i, "serviceId"], message: "Already in this package" });
      seen.add(it.serviceId);
    });
  });

const packageFields = {
  name: z.string().trim().min(1, "Required").max(80, "At most 80 characters"),
  description: optionalText(300),
  /** What the client pays for the whole package. */
  price: amount.refine((v) => Number(v) > 0, "More than 0"),
  /** Days it can be used from the day it's paid; null: no end. */
  validityDays: z.number({ invalid_type_error: "A whole number of days" }).int("A whole number of days").min(1, "At least 1 day").max(3650, "At most 3650 days").nullable(),
  items: packageItems,
  isActive: z.boolean(),
};

/** POST /packages */
export const packageCreateSchema = z.object({ ...packageFields, validityDays: packageFields.validityDays.default(null), isActive: packageFields.isActive.default(true) });
export type PackageCreate = z.infer<typeof packageCreateSchema>;

/** PATCH /packages/:id: only what changes. Packages already sold keep what they were sold with. */
export const packageUpdateSchema = z.object(packageFields).partial();
export type PackageUpdate = z.infer<typeof packageUpdateSchema>;

/** GET /packages */
export const packageListSchema = z.object({
  q: z.string().trim().max(80).optional(),
  status: z.enum(["active", "inactive"]).optional(),
});
export type PackageListQuery = z.infer<typeof packageListSchema>;

/* ---------------- memberships (PLAN.md §2G "memberships") ---------------- */

export const MEMBERSHIP_INTERVALS = ["month", "year"] as const;
export type MembershipInterval = (typeof MEMBERSHIP_INTERVALS)[number];

const pct = z
  .union([z.string(), z.number()], { invalid_type_error: "A percent from 0 to 100" })
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,3}(?:\.\d{1,2})?$/.test(v) && Number(v) <= 100, "A percent from 0 to 100")
  .transform((v) => Number(v));

/** What members get while their membership runs: a percent off services and off products at the till. */
export const membershipBenefitsSchema = z
  .object({ servicesPct: pct.default(0), productsPct: pct.default(0) })
  .refine((b) => b.servicesPct > 0 || b.productsPct > 0, { message: "Give members something off", path: ["servicesPct"] });

const planFields = {
  name: z.string().trim().min(1, "Required").max(80, "At most 80 characters"),
  description: optionalText(300),
  /** What the client pays for one period. */
  price: amount.refine((v) => Number(v) > 0, "More than 0"),
  interval: z.enum(MEMBERSHIP_INTERVALS, { errorMap: () => ({ message: "Monthly or yearly" }) }),
  benefits: membershipBenefitsSchema,
  isActive: z.boolean(),
};

/** POST /membership-plans */
export const membershipPlanCreateSchema = z.object({ ...planFields, isActive: planFields.isActive.default(true) });
export type MembershipPlanCreate = z.infer<typeof membershipPlanCreateSchema>;

/** PATCH /membership-plans/:id: only what changes. Periods already sold keep their dates. */
export const membershipPlanUpdateSchema = z.object(planFields).partial();
export type MembershipPlanUpdate = z.infer<typeof membershipPlanUpdateSchema>;

/** GET /membership-plans */
export const membershipPlanListSchema = z.object({
  q: z.string().trim().max(80).optional(),
  status: z.enum(["active", "inactive"]).optional(),
});
export type MembershipPlanListQuery = z.infer<typeof membershipPlanListSchema>;

/* ---------------- gift cards (PLAN.md §2G "gift cards") ---------------- */

/** Letters and digits a gift card code is made of: no 0/O, 1/I, to read out over the phone. */
export const GIFT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A code as typed ("abcd efgh-jkmn") as kept ("ABCD-EFGH-JKMN"); null when it can't be one. */
export function normalizeGiftCode(v: string | null | undefined): string | null {
  const raw = (v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (raw.length !== 12 || [...raw].some((c) => !GIFT_CODE_ALPHABET.includes(c))) return null;
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

export const GIFT_CARD_STATUSES = ["active", "used_up", "refunded"] as const;

/** GET /gift-cards */
export const giftCardListSchema = z.object({
  q: z.string().trim().max(40).optional(),
  status: z.enum(GIFT_CARD_STATUSES).optional(),
});
export type GiftCardListQuery = z.infer<typeof giftCardListSchema>;

/* ---------------- offline till (PLAN.md §2G "Offline POS", §9 "POST /sales/sync") ---------------- */

/** The most offline sales one sync sends. */
export const SYNC_BATCH_MAX = 50;

/**
 * POST /sales/sync: sales rung up while the till had no internet. Each keeps the id the till gave it (a second sync of
 * the same sale gives back the first, never a second sale) and when it happened.
 */
export const saleSyncSchema = z.object({
  sales: z
    .array(
      z.object({
        offlineId: uuid("offline sale"),
        at: z.string().datetime({ offset: true, message: "A date and time" }),
        sale: saleCreateSchema,
      }),
    )
    .min(1, "Nothing to sync")
    .max(SYNC_BATCH_MAX, `At most ${SYNC_BATCH_MAX} sales at a time`),
});
export type SaleSyncInput = z.infer<typeof saleSyncSchema>;

/**
 * POST /sales/:id/pay-link ("Pay balance", review log #61): a link to the salon's own Stripe or Razorpay checkout for
 * what the sale still owes, sent to the client now when `send` is given (WhatsApp only inside Meta's 24 hours).
 */
export const PAY_LINK_CHANNELS = ["whatsapp", "sms", "email"] as const;
export const payLinkCreateSchema = z.object({ send: z.enum(PAY_LINK_CHANNELS).nullable().optional() }).default({});
export type PayLinkCreate = z.infer<typeof payLinkCreateSchema>;
export interface PayLinkView {
  id: string;
  url: string;
  amount: string;
  currency: string;
  status: "open" | "paid" | "expired" | "cancelled" | "refunded" | "refund_failed";
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
  /** Where it was sent, when it was. */
  sentTo?: { channel: (typeof PAY_LINK_CHANNELS)[number]; to: string };
}

