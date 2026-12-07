import { indiaGst, provinceOf, saleTotals, shareCents, type SaleLineInput, type TaxComponent } from "../src";

const HST: TaxComponent[] = [provinceOf("ON")!.federal];
const QC: TaxComponent[] = [provinceOf("QC")!.federal, provinceOf("QC")!.provincial!];
const line = (key: string, unitPriceCents: number, over: Partial<SaleLineInput> = {}): SaleLineInput => ({ key, unitPriceCents, qty: 1, components: HST, inclusive: false, ...over });

describe("sale totals", () => {
  it("a cut and two bottles of shampoo in Ontario, with a $5 tip (not taxed)", () => {
    const r = saleTotals([line("cut", 5000), line("shampoo", 2400, { qty: 2 })], { tipCents: 500 });
    expect(r).toMatchObject({ subtotalCents: 9800, discountCents: 0, netCents: 9800, taxCents: 1274, tipCents: 500, totalCents: 11_574 });
    expect(r.lines.map((l) => [l.key, l.grossCents, l.taxCents, l.totalCents])).toEqual([
      ["cut", 5000, 650, 5650],
      ["shampoo", 4800, 624, 5424],
    ]);
  });

  it("a line discount (percent or fixed) comes off before tax; never below zero", () => {
    const r = saleTotals([line("a", 10_000, { discount: { type: "percent", value: 10 } }), line("b", 1000, { discount: { type: "fixed", cents: 5000 } })]);
    expect(r.lines.map((l) => [l.lineDiscountCents, l.amountCents, l.taxCents])).toEqual([
      [1000, 9000, 1170],
      [1000, 0, 0],
    ]);
    expect(r.discountCents).toBe(2000);
    expect(r.totalCents).toBe(10_170);
  });

  it("a cart discount is shared over the lines by what's left on them, and adds up exactly", () => {
    const r = saleTotals([line("a", 1000), line("b", 1000), line("c", 1000)], { cartDiscount: { type: "fixed", cents: 100 } });
    expect(r.lines.map((l) => l.cartDiscountCents)).toEqual([34, 33, 33]);
    expect(r.discountCents).toBe(100);
    const pct = saleTotals([line("a", 3333), line("b", 6667)], { cartDiscount: { type: "percent", value: "12.5" } });
    expect(pct.discountCents).toBe(1250);
    expect(pct.lines.map((l) => l.cartDiscountCents)).toEqual([417, 833]);
    // More than the cart is worth: the cart is free, never negative.
    const all = saleTotals([line("a", 1000)], { cartDiscount: { type: "fixed", cents: 99_999 } });
    expect(all).toMatchObject({ discountCents: 1000, taxCents: 0, totalCents: 0 });
  });

  it("a cart discount on some lines only (a coupon for services): the others keep their price", () => {
    const lines = [line("cut", 5000), line("shampoo", 2400, { qty: 2 }), line("colour", 8000, { discount: { type: "fixed", cents: 1000 } })];
    const pct = saleTotals(lines, { cartDiscount: { type: "percent", value: 10 }, cartDiscountKeys: ["cut", "colour"] });
    // 10 % of what is left on the cut and the colour (50 + 70), shared between them; the shampoo is untouched.
    expect(pct.lines.map((l) => l.cartDiscountCents)).toEqual([500, 0, 700]);
    expect(pct.discountCents).toBe(2200);
    const fixed = saleTotals(lines, { cartDiscount: { type: "fixed", cents: 99_999 }, cartDiscountKeys: ["cut"] });
    expect(fixed.lines.map((l) => l.cartDiscountCents)).toEqual([5000, 0, 0]);
    // None of the lines it is for: nothing off.
    expect(saleTotals(lines, { cartDiscount: { type: "fixed", cents: 500 }, cartDiscountKeys: [] }).discountCents).toBe(1000);
  });

  it("Quebec: two tax lines on the receipt after discounts", () => {
    const r = saleTotals([line("colour", 12_000, { components: QC, discount: { type: "percent", value: 25 } })]);
    expect(r.taxes.map((t) => [t.code, t.baseCents, t.taxCents])).toEqual([
      ["GST", 9000, 450],
      ["QST", 9000, 898],
    ]);
    expect(r.totalCents).toBe(10_348);
  });

  it("India: prices include GST, so a discount lowers the price paid and the tax inside it", () => {
    const r = saleTotals([line("facial", 118_000, { components: indiaGst(18, false), inclusive: true, discount: { type: "fixed", cents: 11_800 } })]);
    expect(r).toMatchObject({ subtotalCents: 118_000, discountCents: 11_800, netCents: 90_000, taxCents: 16_200, totalCents: 106_200 });
    expect(r.lines[0]!.byComponent).toEqual({ CGST: 8100, SGST: 8100 });
  });

  it("an empty cart is all zeros; bad input is refused", () => {
    expect(saleTotals([])).toMatchObject({ subtotalCents: 0, totalCents: 0, taxes: [] });
    expect(saleTotals([], { tipCents: 300 }).totalCents).toBe(300);
    expect(() => saleTotals([line("a", 10.5)])).toThrow(RangeError);
    expect(() => saleTotals([line("a", -100)])).toThrow(RangeError);
    expect(() => saleTotals([line("a", 100, { qty: 0 })])).toThrow(RangeError);
    expect(() => saleTotals([line("a", 100, { qty: 1.5 })])).toThrow(RangeError);
    expect(() => saleTotals([line("a", 100, { discount: { type: "percent", value: 101 } })])).toThrow(RangeError);
    expect(() => saleTotals([line("a", 100)], { tipCents: -1 })).toThrow(RangeError);
  });

  it("whatever the cart: total = lines + tip, discounts add up, nothing goes negative", () => {
    let seed = 11;
    const rnd = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648), seed % n);
    for (let run = 0; run < 300; run++) {
      const inclusive = rnd(2) === 0;
      const lines = Array.from({ length: 1 + rnd(6) }, (_, i) =>
        line(String(i), rnd(50_000), {
          qty: 1 + rnd(3),
          inclusive,
          components: [HST, QC, indiaGst(18, rnd(2) === 0), []][rnd(4)]!,
          discount: rnd(3) === 0 ? { type: "percent", value: rnd(101) } : rnd(3) === 0 ? { type: "fixed", cents: rnd(20_000) } : null,
        }),
      );
      const cartDiscount = rnd(2) ? { type: "fixed" as const, cents: rnd(30_000) } : { type: "percent" as const, value: rnd(50) };
      const r = saleTotals(lines, { cartDiscount, tipCents: rnd(2000) });
      expect(r.totalCents).toBe(r.lines.reduce((a, l) => a + l.totalCents, 0) + r.tipCents);
      expect(r.subtotalCents - r.discountCents).toBe(r.lines.reduce((a, l) => a + l.amountCents, 0));
      for (const l of r.lines) {
        expect(l.amountCents).toBeGreaterThanOrEqual(0);
        expect(l.taxCents).toBeGreaterThanOrEqual(0);
        expect(l.totalCents).toBe(l.netCents + l.taxCents);
      }
    }
  });
});

describe("shareCents", () => {
  it("shares in proportion and always adds up", () => {
    expect(shareCents(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(shareCents(100, [0, 50, 50])).toEqual([0, 50, 50]);
    expect(shareCents(7, [0, 0])).toEqual([0, 0]);
    expect(shareCents(0, [5, 5])).toEqual([0, 0]);
  });
});
