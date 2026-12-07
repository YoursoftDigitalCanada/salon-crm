/**
 * A POS sale's money (PLAN.md §2G "Discounts … tax … tips", Phase 8): line prices × quantity, a discount per line,
 * a discount on the whole cart shared over the lines, then sales tax (tax.ts) on what is left, then the tip (never
 * taxed). Pure and in whole cents: the POS screen, the offline POS and the server work out the same receipt.
 */
import { computeTaxes, type TaxComponent, type TaxTotal } from "./tax";

export type Discount = { type: "percent"; value: string | number } | { type: "fixed"; cents: number };

export interface SaleLineInput {
  key: string;
  unitPriceCents: number;
  qty: number;
  discount?: Discount | null;
  components: TaxComponent[];
  inclusive: boolean;
}

export interface SaleLineResult {
  key: string;
  /** Price × quantity, before any discount. */
  grossCents: number;
  lineDiscountCents: number;
  /** This line's share of the cart discount. */
  cartDiscountCents: number;
  /** What tax is worked out on: gross less both discounts. */
  amountCents: number;
  netCents: number;
  taxCents: number;
  /** What the client pays for the line (tax included). */
  totalCents: number;
  byComponent: Record<string, number>;
}

export interface SaleTotals {
  lines: SaleLineResult[];
  taxes: TaxTotal[];
  /** Sum of price × quantity. */
  subtotalCents: number;
  discountCents: number;
  netCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
}

/** Percent of an amount, rounded half away from zero (a percent has up to 2 decimals: 12.5 %). */
function percentOf(cents: number, pct: string | number): number {
  const p = Math.round(Number(pct) * 100); // hundredths of a percent
  if (!Number.isFinite(p) || p < 0 || p > 10_000) throw new RangeError(`Not a discount percent: ${String(pct)}`);
  const exact = (cents * p) / 10_000;
  return Math.sign(exact) * Math.round(Math.abs(exact));
}

/** Share `total` cents over `weights` in proportion, largest remainder first, so the pieces add up exactly. */
export function shareCents(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0 || total === 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, rem: e - Math.floor(e) })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]! += 1;
    left -= 1;
  }
  return out;
}

const whole = (n: number, what: string) => {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${what} must be a whole number: ${n}`);
  return n;
};

/**
 * The money of a sale. Discounts never take a line below zero; a cart discount is shared over the lines by what is
 * left on them after their own discounts (only over `cartDiscountKeys`, when given). The tip is added after tax.
 */
export function saleTotals(
  lines: SaleLineInput[],
  opts: {
    cartDiscount?: Discount | null;
    /** The lines the cart discount is on (a coupon for services only); all of them when left out. */
    cartDiscountKeys?: readonly string[] | null;
    tipCents?: number;
  } = {},
): SaleTotals {
  const gross = lines.map((l) => {
    whole(l.unitPriceCents, "A price in cents");
    if (l.unitPriceCents < 0) throw new RangeError("A price can't be negative");
    if (!Number.isInteger(l.qty) || l.qty < 1) throw new RangeError(`A quantity must be a whole number from 1: ${l.qty}`);
    return l.unitPriceCents * l.qty;
  });
  const lineDisc = lines.map((l, i) => {
    const d = l.discount;
    if (!d) return 0;
    const v = d.type === "percent" ? percentOf(gross[i]!, d.value) : whole(d.cents, "A discount in cents");
    if (v < 0) throw new RangeError("A discount can't be negative");
    return Math.min(v, gross[i]!);
  });
  const afterLine = gross.map((g, i) => g - lineDisc[i]!);
  const keys = opts.cartDiscountKeys ? new Set(opts.cartDiscountKeys) : null;
  const eligible = afterLine.map((a, i) => (keys && !keys.has(lines[i]!.key) ? 0 : a));
  const remaining = eligible.reduce((a, b) => a + b, 0);
  let cartTotal = 0;
  const cd = opts.cartDiscount;
  if (cd) {
    cartTotal = cd.type === "percent" ? percentOf(remaining, cd.value) : whole(cd.cents, "A discount in cents");
    if (cartTotal < 0) throw new RangeError("A discount can't be negative");
    cartTotal = Math.min(cartTotal, remaining);
  }
  const cartDisc = shareCents(cartTotal, eligible);
  const amounts = afterLine.map((a, i) => a - cartDisc[i]!);

  const tax = computeTaxes(lines.map((l, i) => ({ key: l.key, amountCents: amounts[i]!, components: l.components, inclusive: l.inclusive })));
  const tipCents = whole(opts.tipCents ?? 0, "A tip in cents");
  if (tipCents < 0) throw new RangeError("A tip can't be negative");

  const out: SaleLineResult[] = lines.map((l, i) => {
    const t = tax.lines[i]!;
    return {
      key: l.key,
      grossCents: gross[i]!,
      lineDiscountCents: lineDisc[i]!,
      cartDiscountCents: cartDisc[i]!,
      amountCents: amounts[i]!,
      netCents: t.netCents,
      taxCents: t.taxCents,
      totalCents: t.grossCents,
      byComponent: t.byComponent,
    };
  });
  const sum = (f: (l: SaleLineResult) => number) => out.reduce((a, l) => a + f(l), 0);
  return {
    lines: out,
    taxes: tax.totals,
    subtotalCents: sum((l) => l.grossCents),
    discountCents: sum((l) => l.lineDiscountCents + l.cartDiscountCents),
    netCents: tax.netCents,
    taxCents: tax.taxCents,
    tipCents,
    totalCents: sum((l) => l.totalCents) + tipCents,
  };
}
