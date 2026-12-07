/**
 * Booking deposits (PLAN.md §5.2 booking_settings.deposit_mode/value, services.deposit_override): how much a client pays
 * online to hold a booking. Worked in cents so rounding is the same on the booking page and the server.
 */
export type DepositMode = "none" | "percent" | "fixed" | "full";
export interface DepositRule {
  mode: DepositMode;
  /** Percent for "percent", an amount for "fixed"; ignored otherwise. */
  value: string | number;
}
export interface DepositLine {
  price: string | number;
  /** The service's own rule; null follows the salon's policy. */
  override: DepositRule | null;
}

export const toCents = (amount: string | number): number => Math.round(Number(amount) * 100);
export const fromCents = (cents: number): string => (cents / 100).toFixed(2);

function ruleCents(rule: DepositRule, priceCents: number): number {
  switch (rule.mode) {
    case "full":
      return priceCents;
    case "percent":
      return Math.round((priceCents * Number(rule.value)) / 100);
    case "fixed":
      return Math.min(toCents(rule.value), priceCents);
    default:
      return 0;
  }
}

/**
 * The deposit for a booking, in cents. A service with its own rule pays that rule on its own price; the services that
 * follow the salon's policy pay it together: a percent or the full price of their total, or the fixed amount once per
 * booking (not once per service). Never more than the booking costs, never negative.
 */
export function depositCents(lines: DepositLine[], policy: DepositRule): number {
  let total = 0;
  let own = 0;
  let pooled = 0;
  for (const l of lines) {
    const price = Math.max(0, toCents(l.price));
    total += price;
    if (l.override) own += ruleCents(l.override, price);
    else pooled += price;
  }
  const policyPart = pooled > 0 ? ruleCents(policy, pooled) : 0;
  return Math.max(0, Math.min(total, own + policyPart));
}
