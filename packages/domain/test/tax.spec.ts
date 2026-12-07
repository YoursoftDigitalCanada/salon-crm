import { computeTaxes, formatRate, indiaGst, PROVINCES, provinceOf, rateMicros, type TaxComponent, type TaxLineInput } from "../src";

const on = provinceOf("ON")!;
const qc = provinceOf("QC")!;
const bc = provinceOf("BC")!;
const both = (p: typeof qc): TaxComponent[] => [p.federal, ...(p.provincial ? [p.provincial] : [])];
const line = (key: string, amountCents: number, components: TaxComponent[], inclusive = false): TaxLineInput => ({ key, amountCents, components, inclusive });

describe("sales tax: Canada (tax added on top)", () => {
  it("Ontario: HST 13% on a $50 cut", () => {
    const r = computeTaxes([line("cut", 5000, [on.federal])]);
    expect(r).toMatchObject({ netCents: 5000, taxCents: 650, grossCents: 5650 });
    expect(r.totals).toEqual([{ code: "HST", name: "HST", rate: "13", baseCents: 5000, taxCents: 650 }]);
  });

  it("Quebec: GST 5% and QST 9.975% as two lines; $100 → $5.00 + $9.98 = $114.98", () => {
    const r = computeTaxes([line("colour", 10_000, both(qc))]);
    expect(r.totals.map((t) => [t.code, t.rate, t.taxCents])).toEqual([
      ["GST", "5", 500],
      ["QST", "9.975", 998],
    ]);
    expect(r.grossCents).toBe(11_498);
    expect(r.lines[0]!.byComponent).toEqual({ GST: 500, QST: 998 });
  });

  it("British Columbia: PST only where the line carries it (a service with GST alone, a product with GST + PST)", () => {
    const r = computeTaxes([line("cut", 4000, [bc.federal]), line("shampoo", 2500, both(bc))]);
    expect(r.totals).toEqual([
      { code: "GST", name: "GST", rate: "5", baseCents: 6500, taxCents: 325 },
      { code: "PST", name: "PST", rate: "7", baseCents: 2500, taxCents: 175 },
    ]);
    expect(r.grossCents).toBe(7000);
  });

  it("each tax is rounded once over the sale, and the lines still add up to it", () => {
    // Three 10¢ items at 13%: 1.3¢ each, 3.9¢ in all → 4¢, not 3 × 1¢.
    const r = computeTaxes(["a", "b", "c"].map((k) => line(k, 10, [on.federal])));
    expect(r.taxCents).toBe(4);
    expect(r.lines.map((l) => l.taxCents)).toEqual([2, 1, 1]);
    expect(r.lines.reduce((a, l) => a + l.grossCents, 0)).toBe(r.grossCents);
  });

  it("half a cent rounds up ($0.10 at 5% = 0.5¢ → 1¢)", () => {
    expect(computeTaxes([line("x", 10, [{ code: "GST", name: "GST", rate: "5" }])]).taxCents).toBe(1);
  });

  it("a refund line mirrors the sale; a return and a purchase together net out", () => {
    const sale = computeTaxes([line("x", 10_000, both(qc))]);
    const refund = computeTaxes([line("x", -10_000, both(qc))]);
    expect(refund.totals.map((t) => t.taxCents)).toEqual(sale.totals.map((t) => -t.taxCents));
    expect(refund.grossCents).toBe(-sale.grossCents);
    const exchange = computeTaxes([line("in", 1000, [on.federal]), line("out", -1000, [on.federal])]);
    expect(exchange.lines.map((l) => l.taxCents)).toEqual([130, -130]);
    expect(exchange.grossCents).toBe(0);
  });

  it("a tax-free line (a gift card) passes through; an empty sale is all zeros", () => {
    const r = computeTaxes([line("card", 5000, []), line("cut", 5000, [on.federal])]);
    expect(r.lines[0]).toEqual({ key: "card", netCents: 5000, taxCents: 0, grossCents: 5000, byComponent: {} });
    expect(r.totals[0]!.baseCents).toBe(5000);
    expect(computeTaxes([])).toEqual({ lines: [], totals: [], netCents: 0, taxCents: 0, grossCents: 0 });
  });

  it("every province and territory has its rates (from 1 April 2025)", () => {
    const rates = Object.fromEntries(PROVINCES.map((p) => [p.code, both(p).map((c) => `${c.code} ${c.rate}`).join(" + ")]));
    expect(rates).toEqual({
      AB: "GST 5", BC: "GST 5 + PST 7", MB: "GST 5 + RST 7", NB: "HST 15", NL: "HST 15", NS: "HST 14", NT: "GST 5",
      NU: "GST 5", ON: "HST 13", PE: "HST 15", QC: "GST 5 + QST 9.975", SK: "GST 5 + PST 6", YT: "GST 5",
    });
    expect(provinceOf("on")).toBe(on);
    expect(provinceOf("XX")).toBeNull();
  });
});

describe("sales tax: India (GST included in the price)", () => {
  it("₹1,180 with 18% GST in the salon's state: ₹1,000 + CGST ₹90 + SGST ₹90", () => {
    const r = computeTaxes([line("facial", 118_000, indiaGst(18, false), true)]);
    expect(r).toMatchObject({ netCents: 100_000, taxCents: 18_000, grossCents: 118_000 });
    expect(r.totals.map((t) => [t.code, t.rate, t.taxCents])).toEqual([
      ["CGST", "9", 9000],
      ["SGST", "9", 9000],
    ]);
  });

  it("a client from another state pays IGST instead", () => {
    const r = computeTaxes([line("facial", 118_000, indiaGst("18", true), true)]);
    expect(r.totals).toEqual([{ code: "IGST", name: "IGST", rate: "18", baseCents: 100_000, taxCents: 18_000 }]);
  });

  it("the price stays what the client sees; each tax is rounded on its own", () => {
    // ₹100 at 18%: 7.627… each → ₹7.63 + ₹7.63, so the taxable value is ₹84.74 and the total is still ₹100.
    const r = computeTaxes([line("x", 10_000, indiaGst(18, false), true)]);
    expect(r.lines[0]).toEqual({ key: "x", netCents: 8474, taxCents: 1526, grossCents: 10_000, byComponent: { CGST: 763, SGST: 763 } });
  });

  it("the GST slabs split evenly; 0% is no tax at all", () => {
    expect(indiaGst(5, false).map((c) => c.rate)).toEqual(["2.5", "2.5"]);
    expect(indiaGst(28, false).map((c) => c.rate)).toEqual(["14", "14"]);
    expect(indiaGst(0, false)).toEqual([]);
  });
});

describe("tax rates", () => {
  it("are read exactly from text, up to 4 decimals and 100%", () => {
    expect(rateMicros("9.975")).toBe(99_750);
    expect(rateMicros(13)).toBe(130_000);
    expect(rateMicros("100")).toBe(1_000_000);
    for (const bad of ["abc", "-5", "101", "9.99999", "", "1e2"]) expect(() => rateMicros(bad)).toThrow(RangeError);
    expect(formatRate("9.9750")).toBe("9.975");
    expect(formatRate("5.0")).toBe("5");
  });

  it("fractions of a cent are refused", () => {
    expect(() => computeTaxes([line("x", 10.5, [on.federal])])).toThrow(RangeError);
  });

  it("whatever the lines, the line taxes add up to the totals and gross = net + tax", () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648), seed % n);
    const sets = [both(qc), [on.federal], both(bc), indiaGst(18, false), indiaGst(12, true), []];
    for (let run = 0; run < 300; run++) {
      const inclusive = rnd(2) === 0;
      const lines = Array.from({ length: 1 + rnd(8) }, (_, i) => line(String(i), (rnd(5) === 0 ? -1 : 1) * rnd(100_000), sets[rnd(sets.length)]!, inclusive));
      const r = computeTaxes(lines);
      for (const t of r.totals) expect(r.lines.reduce((a, l) => a + (l.byComponent[t.code] ?? 0), 0)).toBe(t.taxCents);
      for (const l of r.lines) expect(l.grossCents).toBe(l.netCents + l.taxCents);
      if (inclusive) r.lines.forEach((l, i) => expect(l.grossCents).toBe(lines[i]!.amountCents));
      else r.lines.forEach((l, i) => expect(l.netCents).toBe(lines[i]!.amountCents));
      expect(r.taxCents).toBe(r.totals.reduce((a, t) => a + t.taxCents, 0));
    }
  });
});
