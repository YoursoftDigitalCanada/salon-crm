import { depositCents, fromCents, toCents } from "../src";

const none = { mode: "none" as const, value: 0 };

describe("booking deposits", () => {
  it("is nothing with no deposit policy and no service rules", () => {
    expect(depositCents([{ price: "45.00", override: null }], none)).toBe(0);
  });

  it("takes a percent of the services that follow the policy, rounded to the cent", () => {
    const lines = [
      { price: "45.00", override: null },
      { price: "19.99", override: null },
    ];
    expect(depositCents(lines, { mode: "percent", value: "20" })).toBe(1300); // 20 % of 64.99 = 12.998
    expect(depositCents(lines, { mode: "percent", value: "12.5" })).toBe(812);
  });

  it("charges a fixed policy amount once per booking, not once per service, and never more than the price", () => {
    const lines = [
      { price: "45.00", override: null },
      { price: "30.00", override: null },
    ];
    expect(depositCents(lines, { mode: "fixed", value: "10" })).toBe(1000);
    expect(depositCents([{ price: "8.00", override: null }], { mode: "fixed", value: "10" })).toBe(
      800,
    );
  });

  it("takes everything up front with the full-price policy", () => {
    expect(depositCents([{ price: "45.50", override: null }], { mode: "full", value: 0 })).toBe(
      4550,
    );
  });

  it("lets a service's own rule win over the policy, each on its own price", () => {
    const lines = [
      { price: "200.00", override: { mode: "fixed" as const, value: "50" } }, // colour: 50 up front
      { price: "45.00", override: { mode: "none" as const, value: 0 } }, // a cut: nothing, whatever the policy
      { price: "30.00", override: null }, // follows the 50 % policy
    ];
    expect(depositCents(lines, { mode: "percent", value: "50" })).toBe(5000 + 0 + 1500);
    expect(depositCents(lines, none)).toBe(5000);
  });

  it("is nothing for free services and never negative", () => {
    expect(depositCents([{ price: "0", override: null }], { mode: "fixed", value: "10" })).toBe(0);
    expect(depositCents([{ price: "-5", override: null }], { mode: "full", value: 0 })).toBe(0);
    expect(depositCents([], { mode: "full", value: 0 })).toBe(0);
  });

  it("converts between amounts and cents without float drift", () => {
    expect(toCents("19.99")).toBe(1999);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(fromCents(1300)).toBe("13.00");
  });
});
