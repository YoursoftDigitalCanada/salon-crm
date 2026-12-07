import { cashMovementSchema, registerCloseSchema, registerOpenSchema, saleCreateSchema, saleRefundSchema, saleVoidSchema } from "../src";

const errs = (r: { success: boolean; error?: { issues: { path: (string | number)[]; message: string }[] } }) =>
  Object.fromEntries((r.error?.issues ?? []).map((i) => [i.path.join("."), i.message]));
const ITEM = { type: "service", refId: "8a0c6f1e-3c1b-4a8e-9a55-1b2c3d4e5f60" };

describe("sales", () => {
  it("money is text or a number with up to 2 decimals; a missing amount says Required", () => {
    const ok = saleCreateSchema.parse({ items: [ITEM], payments: [{ method: "cash", amount: 12.5 }], cartDiscount: { type: "fixed", amount: "3" } });
    expect(ok.payments[0]!.amount).toBe("12.5");
    expect(ok.items[0]!.qty).toBe(1);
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
