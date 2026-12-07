import { cashMovementSchema, normalizeGiftCode, couponCreateSchema, couponUpdateSchema, LOYALTY_DEFAULTS, loyaltyAdjustSchema, loyaltySettingsSchema, membershipPlanCreateSchema, membershipPlanUpdateSchema, packageCreateSchema, packageUpdateSchema, walletAdjustSchema, receiptSettingsSchema, registerCloseSchema, registerOpenSchema, saleCreateSchema, saleRefundSchema, saleSendSchema, saleVoidSchema } from "../src";

const errs = (r: { success: boolean; error?: { issues: { path: (string | number)[]; message: string }[] } }) =>
  Object.fromEntries((r.error?.issues ?? []).map((i) => [i.path.join("."), i.message]));
const ITEM = { type: "service", refId: "8a0c6f1e-3c1b-4a8e-9a55-1b2c3d4e5f60" };

describe("sales", () => {
  it("money is text or a number with up to 2 decimals; a missing amount says Required", () => {
    const ok = saleCreateSchema.parse({ items: [ITEM], payments: [{ method: "cash", amount: 12.5 }], cartDiscount: { type: "fixed", amount: "3" } });
    expect(ok.payments[0]!.amount).toBe("12.5");
    expect(ok.items[0]).toMatchObject({ type: "service", qty: 1 });
    expect(errs(saleCreateSchema.safeParse({ items: [ITEM], payments: [{ method: "cash" }] }))).toEqual({ "payments.0.amount": "Required" });
    expect(errs(saleCreateSchema.safeParse({ items: [ITEM], payments: [{ method: "cash", amount: "0" }] }))).toEqual({ "payments.0.amount": "More than 0" });
    expect(errs(saleCreateSchema.safeParse({ items: [ITEM], cartDiscount: { type: "fixed" } }))).toEqual({ "cartDiscount.amount": "Required" });
    expect(errs(saleCreateSchema.safeParse({ items: [ITEM], cartDiscount: { type: "percent", value: "100.01" } }))).toEqual({ "cartDiscount.value": "Between 0 and 100 %, up to 2 decimals" });
    expect(saleCreateSchema.parse({ items: [ITEM], clientGstin: " 29abcde1234f1z5 ", placeOfSupply: "ka" })).toMatchObject({ clientGstin: "29ABCDE1234F1Z5", placeOfSupply: "KA" });
  });

  it("refunds name each line once and need a reason; void needs a reason", () => {
    expect(saleRefundSchema.parse({ reason: " Unhappy " })).toEqual({ reason: "Unhappy", tip: false, restock: false });
    const id = ITEM.refId;
    expect(errs(saleRefundSchema.safeParse({ reason: "x", items: [{ itemId: id, qty: 1 }, { itemId: id, qty: 2 }] }))).toEqual({ "items.1.itemId": "This line is already in the refund" });
    expect(errs(saleRefundSchema.safeParse({ reason: "x", items: [{ itemId: id, qty: 1.5 }] }))).toEqual({ "items.0.qty": "A whole number" });
    expect(errs(saleVoidSchema.safeParse({ reason: "" }))).toEqual({ reason: "Required" });
  });
});

describe("cash register", () => {
  it("float, movements and the counted drawer", () => {
    expect(registerOpenSchema.parse({ openingCash: 0 })).toEqual({ openingCash: "0" });
    expect(errs(registerOpenSchema.safeParse({}))).toEqual({ openingCash: "Required" });
    expect(errs(registerOpenSchema.safeParse({ openingCash: "" }))).toEqual({ openingCash: "Required" });
    expect(errs(registerOpenSchema.safeParse({ openingCash: "100000000" }))).toEqual({ openingCash: "Too large" });
    expect(errs(cashMovementSchema.safeParse({ type: "cash_out", amount: "0.00", reason: "x" }))).toEqual({ amount: "More than 0" });
    expect(cashMovementSchema.parse({ type: "cash_in", amount: "0.01", reason: " Bank " })).toEqual({ type: "cash_in", amount: "0.01", reason: "Bank" });
    expect(registerCloseSchema.parse({ closingCash: "675.5", note: "" })).toMatchObject({ closingCash: "675.5" });
  });
});

describe("receipts", () => {
  it("tax numbers are tidied (spaces, case); empty means none; left out means unchanged", () => {
    expect(receiptSettingsSchema.parse({ gstHstNumber: " 123456789rt0001 ", qstNumber: "1234567890 tq 0001", gstin: "27abcde1234f1z5", invoicePrefix: "", receiptFooter: "  " })).toEqual({
      gstHstNumber: "123456789 RT0001",
      qstNumber: "1234567890 TQ0001",
      gstin: "27ABCDE1234F1Z5",
      invoicePrefix: null,
      receiptFooter: null,
    });
    expect(receiptSettingsSchema.parse({ gstHstNumber: "", legalName: "Glow Inc." })).toEqual({ gstHstNumber: null, legalName: "Glow Inc." });
    expect(receiptSettingsSchema.parse({})).toEqual({});
    expect(errs(receiptSettingsSchema.safeParse({ gstHstNumber: "123456789 RC0001", invoicePrefix: "A B" }))).toEqual({
      gstHstNumber: "Like 123456789 RT0001",
      invoicePrefix: "Letters, digits, - and / only",
    });
    // India: 10 + 6 digits = the 16 characters an invoice number may have.
    expect(receiptSettingsSchema.parse({ invoicePrefix: "GS/2026-27" }).invoicePrefix).toBe("GS/2026-27");
  });

  it("sending: the address must suit the channel; none means the client's own", () => {
    expect(saleSendSchema.parse({ channel: "email", to: " Mira@Example.COM " })).toEqual({ channel: "email", to: "mira@example.com" });
    expect(saleSendSchema.parse({ channel: "sms", to: "" })).toEqual({ channel: "sms" });
    expect(saleSendSchema.parse({ channel: "whatsapp", to: "+919812300001" })).toEqual({ channel: "whatsapp", to: "+919812300001" });
    expect(errs(saleSendSchema.safeParse({ channel: "sms", to: "mira@example.com" }))).toEqual({ to: "Use international format, e.g. +919876543210" });
    expect(errs(saleSendSchema.safeParse({ channel: "email", to: "+919812300001" }))).toEqual({ to: "Enter a valid email address" });
    expect(saleSendSchema.safeParse({ channel: "post" }).success).toBe(false);
  });
});

describe("coupons", () => {
  it("a code is tidied (spaces out, upper case); percent is 0–100, money above 0; the last day is not before the first", () => {
    const c = couponCreateSchema.parse({ code: " summer 10 ", type: "percent", value: "10" });
    expect(c).toMatchObject({ code: "SUMMER10", value: "10", minSpend: "0", maxUses: null, appliesTo: "all", isActive: true });
    expect(errs(couponCreateSchema.safeParse({ code: "ab", type: "percent", value: "10" }))).toEqual({ code: "3 to 30 letters, digits, - or _" });
    expect(errs(couponCreateSchema.safeParse({ code: "TEN%", type: "percent", value: "10" }))).toEqual({ code: "3 to 30 letters, digits, - or _" });
    expect(errs(couponCreateSchema.safeParse({ code: "BIG", type: "percent", value: "101" }))).toEqual({ value: "At most 100 %" });
    expect(errs(couponCreateSchema.safeParse({ code: "BIG", type: "fixed", value: "0" }))).toEqual({ value: "More than 0" });
    expect(couponCreateSchema.safeParse({ code: "BIG", type: "fixed", value: "150" }).success).toBe(true);
    expect(errs(couponCreateSchema.safeParse({ code: "MAY", type: "fixed", value: "5", validFrom: "2027-05-31", validTo: "2027-05-01" }))).toEqual({ validTo: "On or after the first day" });
    expect(errs(couponCreateSchema.safeParse({ code: "MAY", type: "fixed", value: "5", validFrom: "2027-02-30" }))).toEqual({ validFrom: "Not a date" });
    expect(errs(couponCreateSchema.safeParse({ code: "MAY", type: "fixed", value: "5", maxUses: 0 }))).toEqual({ maxUses: "At least 1" });
    expect(couponUpdateSchema.parse({ validTo: "", maxUses: null })).toEqual({ validTo: null, maxUses: null });
  });

  it("the till sends a coupon code tidied; empty means none", () => {
    expect(saleCreateSchema.parse({ items: [ITEM], couponCode: " summer10 " }).couponCode).toBe("SUMMER10");
    expect(saleCreateSchema.parse({ items: [ITEM], couponCode: "" }).couponCode).toBeNull();
  });
});

describe("loyalty", () => {
  it("settings: points per 1.00 up to 2 decimals, a point worth more than 0, whole-number limits; the defaults pass", () => {
    expect(loyaltySettingsSchema.parse(LOYALTY_DEFAULTS)).toEqual(LOYALTY_DEFAULTS);
    expect(loyaltySettingsSchema.parse({ ...LOYALTY_DEFAULTS, earnPerUnit: 2.5, pointValue: 0.1 })).toMatchObject({ earnPerUnit: "2.5", pointValue: "0.1" });
    expect(errs(loyaltySettingsSchema.safeParse({ ...LOYALTY_DEFAULTS, earnPerUnit: "1.234" }))).toEqual({ earnPerUnit: "0 to 1000, up to 2 decimals" });
    expect(errs(loyaltySettingsSchema.safeParse({ ...LOYALTY_DEFAULTS, earnPerUnit: "1001" }))).toEqual({ earnPerUnit: "0 to 1000, up to 2 decimals" });
    expect(errs(loyaltySettingsSchema.safeParse({ ...LOYALTY_DEFAULTS, pointValue: "0" }))).toEqual({ pointValue: "More than 0" });
    expect(errs(loyaltySettingsSchema.safeParse({ ...LOYALTY_DEFAULTS, minRedeem: 1.5, maxRedeemPct: 101 }))).toEqual({ minRedeem: "A whole number", maxRedeemPct: "At most 100 %" });
    expect(errs(loyaltySettingsSchema.safeParse({ ...LOYALTY_DEFAULTS, minRedeem: Number.NaN }))).toEqual({ minRedeem: "A whole number" });
  });

  it("an adjustment is a whole number, not 0, with a note", () => {
    expect(loyaltyAdjustSchema.parse({ points: -20, note: " Typo " })).toEqual({ points: -20, note: "Typo" });
    expect(errs(loyaltyAdjustSchema.safeParse({ points: 0, note: "x" }))).toEqual({ points: "Not 0" });
    expect(errs(loyaltyAdjustSchema.safeParse({ points: 1.5, note: "" }))).toEqual({ points: "A whole number", note: "Required" });
  });

  it("points are a way to pay at the till", () => {
    expect(saleCreateSchema.parse({ items: [ITEM], payments: [{ method: "loyalty", amount: "5" }] }).payments[0]!.method).toBe("loyalty");
  });
});

describe("wallet", () => {
  it("a top-up line is an amount above 0, up to 10000; it takes no stylist, discount or quantity", () => {
    expect(saleCreateSchema.parse({ items: [{ type: "wallet", amount: 50 }] }).items[0]).toEqual({ type: "wallet", amount: "50" });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "wallet" }] }))).toEqual({ "items.0.amount": "Required" });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "wallet", amount: "0" }] }))).toEqual({ "items.0.amount": "More than 0" });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "wallet", amount: "10000.01" }] }))).toEqual({ "items.0.amount": "At most 10000" });
    expect(saleCreateSchema.parse({ items: [{ type: "wallet", amount: "5", staffId: "x", qty: 3 }] }).items[0]).toEqual({ type: "wallet", amount: "5" });
    expect(saleCreateSchema.parse({ items: [ITEM], payments: [{ method: "wallet", amount: "5" }] }).payments[0]!.method).toBe("wallet");
  });

  it("an adjustment is a signed amount with up to 2 decimals, not 0, with a note", () => {
    expect(walletAdjustSchema.parse({ amount: -12.5, note: " Typo " })).toEqual({ amount: "-12.5", note: "Typo" });
    expect(errs(walletAdjustSchema.safeParse({ amount: "1.234", note: "x" }))).toEqual({ amount: "An amount, up to 2 decimals (- to take off)" });
    expect(errs(walletAdjustSchema.safeParse({ amount: "-0", note: "" }))).toEqual({ amount: "Not 0", note: "Required" });
    expect(errs(walletAdjustSchema.safeParse({ note: "x" }))).toEqual({ amount: "Required" });
  });
});

describe("packages", () => {
  const SVC = "8a0c6f1e-3c1b-4a8e-9a55-1b2c3d4e5f61";
  it("a package: a name, a price above 0, 1 to 20 different services with how many, an optional end in days", () => {
    expect(packageCreateSchema.parse({ name: " 5 cuts ", price: 225, items: [{ serviceId: SVC, qty: 5 }] })).toEqual({ name: "5 cuts", price: "225", validityDays: null, items: [{ serviceId: SVC, qty: 5 }], isActive: true });
    expect(errs(packageCreateSchema.safeParse({ name: "", price: "0", items: [] }))).toEqual({ name: "Required", price: "More than 0", items: "Add at least one service" });
    expect(errs(packageCreateSchema.safeParse({ name: "x", price: "1", items: [{ serviceId: SVC, qty: 0 }, { serviceId: SVC.replace("61", "62"), qty: 101 }] }))).toEqual({ "items.0.qty": "At least 1", "items.1.qty": "At most 100" });
    expect(errs(packageCreateSchema.safeParse({ name: "x", price: "1", items: [{ serviceId: SVC, qty: 1 }, { serviceId: SVC, qty: 2 }] }))).toEqual({ "items.1.serviceId": "Already in this package" });
    expect(errs(packageCreateSchema.safeParse({ name: "x", price: "1", validityDays: 3651, items: [{ serviceId: SVC, qty: 1 }] }))).toEqual({ validityDays: "At most 3650 days" });
    expect(packageUpdateSchema.parse({ validityDays: null })).toEqual({ validityDays: null });
  });

  it("the till sells a package (1 to 20 at a time) and a service can use one of the client's", () => {
    expect(saleCreateSchema.parse({ items: [{ type: "package", refId: SVC }] }).items[0]).toEqual({ type: "package", refId: SVC, qty: 1 });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "package", refId: SVC, qty: 21 }] }))).toEqual({ "items.0.qty": "At most 20" });
    expect(saleCreateSchema.parse({ items: [{ ...ITEM, clientPackageId: SVC }] }).items[0]).toMatchObject({ clientPackageId: SVC });
    expect(errs(saleCreateSchema.safeParse({ items: [{ ...ITEM, clientPackageId: "x" }] }))).toEqual({ "items.0.clientPackageId": "Not a valid package" });
  });
});

describe("memberships", () => {
  const PLAN = "8a0c6f1e-3c1b-4a8e-9a55-1b2c3d4e5f63";
  it("a plan: a name, a price above 0 a month or a year, and a percent off services and/or products", () => {
    expect(membershipPlanCreateSchema.parse({ name: " Gold ", price: 49, interval: "month", benefits: { servicesPct: "10", productsPct: 5.5 } })).toEqual({
      name: "Gold",
      price: "49",
      interval: "month",
      benefits: { servicesPct: 10, productsPct: 5.5 },
      isActive: true,
    });
    expect(membershipPlanCreateSchema.parse({ name: "x", price: "1", interval: "year", benefits: { productsPct: 5 } }).benefits).toEqual({ servicesPct: 0, productsPct: 5 });
    expect(errs(membershipPlanCreateSchema.safeParse({ name: "", price: "0", interval: "week", benefits: {} }))).toEqual({
      name: "Required",
      price: "More than 0",
      interval: "Monthly or yearly",
      "benefits.servicesPct": "Give members something off",
    });
    expect(errs(membershipPlanCreateSchema.safeParse({ name: "x", price: "1", interval: "month", benefits: { servicesPct: "101", productsPct: "1.234" } }))).toEqual({
      "benefits.servicesPct": "A percent from 0 to 100",
      "benefits.productsPct": "A percent from 0 to 100",
    });
    expect(membershipPlanUpdateSchema.parse({ isActive: false })).toEqual({ isActive: false });
  });

  it("the till sells one period of a plan", () => {
    expect(saleCreateSchema.parse({ items: [{ type: "membership", refId: PLAN }] }).items[0]).toEqual({ type: "membership", refId: PLAN });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "membership", refId: "x" }] }))).toEqual({ "items.0.refId": "Not a valid membership plan" });
  });
});

describe("gift cards", () => {
  it("the till sells a gift card for up to 2000 and takes one as a way to pay", () => {
    expect(saleCreateSchema.parse({ items: [{ type: "gift_card", amount: 50 }] }).items[0]).toEqual({ type: "gift_card", amount: "50" });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "gift_card", amount: "2000.01" }] }))).toEqual({ "items.0.amount": "At most 2000" });
    expect(errs(saleCreateSchema.safeParse({ items: [{ type: "gift_card", amount: "0" }] }))).toEqual({ "items.0.amount": "More than 0" });
    expect(saleCreateSchema.parse({ items: [ITEM], payments: [{ method: "gift_card", amount: "10", reference: "ABCD-EFGH-JKMN" }] }).payments[0]).toMatchObject({ method: "gift_card" });
  });

  it("a code is 12 letters and digits as typed, kept in groups of 4; look-alike characters never make one", () => {
    expect(normalizeGiftCode("abcd efgh-jkmn")).toBe("ABCD-EFGH-JKMN");
    expect(normalizeGiftCode(" 2345-6789-ABCD ")).toBe("2345-6789-ABCD");
    expect(normalizeGiftCode("ABCD-EFGH-JKM")).toBeNull();
    expect(normalizeGiftCode("ABCD-EFGH-JKM0")).toBeNull();
    expect(normalizeGiftCode("ABCD-EFGH-JKMI")).toBeNull();
    expect(normalizeGiftCode(null)).toBeNull();
  });
});
