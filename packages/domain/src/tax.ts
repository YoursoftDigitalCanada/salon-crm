/**
 * Sales tax (PLAN.md §0 "Sales tax", Phase 8): Canada's GST/HST and the provincial taxes (PST, RST, QST) by province,
 * and India's GST (CGST + SGST inside the salon's state, IGST across states). Pure and in whole cents, so the POS
 * screen, the offline POS and the server work out the same receipt.
 *
 * Rounding: each tax is worked out exactly over the whole sale and rounded once (half away from zero), then its cents
 * are shared back over the lines by largest remainder. So the tax lines on a receipt always add up, and a sale of many
 * small items doesn't gain or lose a cent per line.
 */

/** One tax on a line: GST 5, PST 7, QST 9.975, HST 13, CGST 9… `rate` is a percent with up to 4 decimals. */
export interface TaxComponent {
  code: string;
  name: string;
  rate: string | number;
}

export interface TaxLineInput {
  /** The caller's id for the line (sale item id, cart row). */
  key: string;
  /** What the line comes to after its discounts, in cents. Negative for a refund line. */
  amountCents: number;
  components: TaxComponent[];
  /** The amount already includes the tax (India's usual MRP pricing); otherwise tax is added on top (Canada). */
  inclusive: boolean;
}

export interface TaxLineResult {
  key: string;
  /** Before tax. */
  netCents: number;
  taxCents: number;
  /** What the client pays for the line. */
  grossCents: number;
  /** Tax per component code. */
  byComponent: Record<string, number>;
}

export interface TaxTotal {
  code: string;
  name: string;
  rate: string;
  /** The amount this tax was charged on. */
  baseCents: number;
  taxCents: number;
}

export interface TaxResult {
  lines: TaxLineResult[];
  /** One row per tax for the receipt, in the order they first appear. */
  totals: TaxTotal[];
  netCents: number;
  taxCents: number;
  grossCents: number;
}

/** Percent → millionths (9.975 % → 99 750), exactly: rates are typed as text so "9.975" never becomes 9.97499…. */
export function rateMicros(rate: string | number): number {
  const s = typeof rate === "number" ? rate.toString() : rate.trim();
  const m = /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(s);
  if (!m) throw new RangeError(`Not a tax rate: ${String(rate)}`);
  const micros = Number(m[1]) * 10_000 + Number((m[2] ?? "").padEnd(4, "0"));
  if (micros > 1_000_000) throw new RangeError(`A tax rate can't be over 100%: ${String(rate)}`);
  return micros;
}

/** Shown rate, without trailing zeros: 9.9750 → "9.975", 5.0 → "5". */
export const formatRate = (rate: string | number) => {
  const micros = rateMicros(rate);
  const whole = Math.floor(micros / 10_000);
  const frac = String(micros % 10_000).padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
};

const SCALE = 1_000_000n; // tax is first worked out in millionths of a cent
const MILLION = 1_000_000n;

/** a / b rounded half away from zero (b > 0). */
function divRound(a: bigint, b: bigint): bigint {
  const neg = a < 0n;
  const abs = neg ? -a : a;
  const q = (abs * 2n + b) / (2n * b);
  return neg ? -q : q;
}

/** Share `total` over `parts` (exact shares, same sign) so the rounded pieces add up to it: largest remainder first. */
function share(total: bigint, parts: bigint[], unit: bigint): bigint[] {
  const floors = parts.map((p) => (p >= 0n ? p / unit : -((-p + unit - 1n) / unit)));
  let left = total - floors.reduce((a, b) => a + b, 0n);
  const order = parts
    .map((p, i) => ({ i, rem: p - floors[i]! * unit }))
    .sort((a, b) => (left >= 0n ? Number(b.rem - a.rem) : Number(a.rem - b.rem)) || a.i - b.i);
  const out = [...floors];
  for (const { i } of order) {
    if (left === 0n) break;
    const step = left > 0n ? 1n : -1n;
    out[i]! += step;
    left -= step;
  }
  return out;
}

/** The taxes on a sale. Lines with no components are tax-free and pass through unchanged. */
export function computeTaxes(lines: TaxLineInput[]): TaxResult {
  // Exact tax of each component on each line, in millionths of a cent.
  const exact = lines.map((l) => {
    if (!Number.isSafeInteger(l.amountCents)) throw new RangeError(`Not a whole number of cents: ${l.amountCents}`);
    const rates = l.components.map((c) => BigInt(rateMicros(c.rate)));
    const sum = rates.reduce((a, b) => a + b, 0n);
    const amount = BigInt(l.amountCents);
    const denom = l.inclusive ? MILLION + sum : MILLION;
    return rates.map((r) => divRound(amount * r * SCALE, denom));
  });

  // Each component over the whole sale, rounded once, shared back to the lines.
  const totals: TaxTotal[] = [];
  const perLine: Record<string, number>[] = lines.map(() => ({}));
  const codes: string[] = [];
  for (const l of lines) for (const c of l.components) if (!codes.includes(c.code)) codes.push(c.code);
  for (const code of codes) {
    const at: { line: number; part: bigint }[] = [];
    lines.forEach((l, i) => {
      const j = l.components.findIndex((c) => c.code === code);
      if (j >= 0) at.push({ line: i, part: exact[i]![j]! });
    });
    const sum = at.reduce((a, b) => a + b.part, 0n);
    const total = divRound(sum, SCALE);
    // Lines of opposite signs (a refund in an exchange): share within each sign so no line gets the wrong sign.
    const pos = at.filter((x) => x.part >= 0n);
    const neg = at.filter((x) => x.part < 0n);
    const posTotal = divRound(pos.reduce((a, b) => a + b.part, 0n), SCALE);
    const negTotal = total - posTotal;
    share(posTotal, pos.map((x) => x.part), SCALE).forEach((v, k) => (perLine[pos[k]!.line]![code] = Number(v)));
    share(negTotal, neg.map((x) => x.part), SCALE).forEach((v, k) => (perLine[neg[k]!.line]![code] = Number(v)));
    const first = lines.flatMap((l) => l.components).find((c) => c.code === code)!;
    const rates = new Set(lines.flatMap((l) => l.components.filter((c) => c.code === code).map((c) => formatRate(c.rate))));
    totals.push({ code, name: first.name, rate: rates.size === 1 ? [...rates][0]! : "", baseCents: 0, taxCents: Number(total) });
  }

  const out: TaxLineResult[] = lines.map((l, i) => {
    const byComponent = perLine[i]!;
    const tax = Object.values(byComponent).reduce((a, b) => a + b, 0);
    const net = l.inclusive ? l.amountCents - tax : l.amountCents;
    return { key: l.key, netCents: net, taxCents: tax, grossCents: net + tax, byComponent };
  });
  for (const t of totals)
    t.baseCents = out.reduce((a, l, i) => a + (lines[i]!.components.some((c) => c.code === t.code) ? l.netCents : 0), 0);

  return {
    lines: out,
    totals,
    netCents: out.reduce((a, l) => a + l.netCents, 0),
    taxCents: out.reduce((a, l) => a + l.taxCents, 0),
    grossCents: out.reduce((a, l) => a + l.grossCents, 0),
  };
}

/**
 * India's GST at `rate` percent: CGST + SGST (half each) when the client is in the salon's state, IGST when the place
 * of supply is another state (PLAN.md §0, CGST/SGST/IGST).
 */
export function indiaGst(rate: string | number, interState: boolean): TaxComponent[] {
  const micros = rateMicros(rate);
  if (micros === 0) return [];
  if (interState) return [{ code: "IGST", name: "IGST", rate: formatRate(rate) }];
  const half = micros / 2; // GST slabs are even in hundredths: 5, 12, 18, 28 → 2.5, 6, 9, 14
  const asRate = `${Math.floor(half / 10_000)}.${String(Math.round(half % 10_000)).padStart(4, "0")}`;
  return [
    { code: "CGST", name: "CGST", rate: formatRate(asRate) },
    { code: "SGST", name: "SGST", rate: formatRate(asRate) },
  ];
}

/** Canada's provinces and territories, with the sales taxes a business there charges. */
export interface Province {
  code: string;
  name: string;
  /** GST alone, or HST (federal + provincial in one). */
  federal: TaxComponent;
  /** PST / RST / QST, charged as a separate line; none in HST provinces and Alberta / the territories. */
  provincial: TaxComponent | null;
}

const GST: TaxComponent = { code: "GST", name: "GST", rate: "5" };
const hst = (rate: string): TaxComponent => ({ code: "HST", name: "HST", rate });

/**
 * Rates in force from 1 April 2025 (CRA's GST/HST rate table; Nova Scotia's HST went from 15 % to 14 % that day).
 * A salon can still edit its rates in Settings → Taxes; these only fill them in.
 */
export const PROVINCES: readonly Province[] = [
  { code: "AB", name: "Alberta", federal: GST, provincial: null },
  { code: "BC", name: "British Columbia", federal: GST, provincial: { code: "PST", name: "PST", rate: "7" } },
  { code: "MB", name: "Manitoba", federal: GST, provincial: { code: "RST", name: "RST", rate: "7" } },
  { code: "NB", name: "New Brunswick", federal: hst("15"), provincial: null },
  { code: "NL", name: "Newfoundland and Labrador", federal: hst("15"), provincial: null },
  { code: "NS", name: "Nova Scotia", federal: hst("14"), provincial: null },
  { code: "NT", name: "Northwest Territories", federal: GST, provincial: null },
  { code: "NU", name: "Nunavut", federal: GST, provincial: null },
  { code: "ON", name: "Ontario", federal: hst("13"), provincial: null },
  { code: "PE", name: "Prince Edward Island", federal: hst("15"), provincial: null },
  { code: "QC", name: "Quebec", federal: GST, provincial: { code: "QST", name: "QST", rate: "9.975" } },
  { code: "SK", name: "Saskatchewan", federal: GST, provincial: { code: "PST", name: "PST", rate: "6" } },
  { code: "YT", name: "Yukon", federal: GST, provincial: null },
];
export const provinceOf = (code: string) => PROVINCES.find((p) => p.code === code.toUpperCase()) ?? null;
