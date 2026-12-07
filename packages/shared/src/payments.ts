import { z } from "zod";

/**
 * Online payments on each salon's own account (PLAN.md §0 "Booking deposits"): Stripe first (Canada), Razorpay for
 * India. The salon pastes its keys in Settings → Payments; they are stored encrypted and never shown again.
 */
export const PAYMENT_PROVIDERS = ["stripe", "razorpay"] as const;
export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];

const key = (re: RegExp, hint: string) => z.string().trim().max(300).regex(re, hint);

export const paymentConnectionSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("stripe"),
    /** Secret or restricted key from the Stripe dashboard (Developers → API keys). */
    secretKey: key(
      /^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/,
      "Paste the secret key: it starts with sk_test_ or sk_live_",
    ),
    /** Signing secret of the webhook endpoint the salon adds in Stripe (Developers → Webhooks). */
    webhookSecret: key(
      /^whsec_[A-Za-z0-9+/=]{8,}$/,
      "Paste the signing secret: it starts with whsec_",
    ),
  }),
  z.object({
    provider: z.literal("razorpay"),
    keyId: key(
      /^rzp_(test|live)_[A-Za-z0-9]{8,}$/,
      "Paste the key id from Razorpay: it starts with rzp_",
    ),
    keySecret: z.string().trim().min(8, "Paste the key secret").max(300),
    webhookSecret: z.string().trim().min(8, "Use at least 8 characters").max(300),
  }),
]);
export type PaymentConnectionInput = z.infer<typeof paymentConnectionSchema>;

/** What a booking's deposit looks like to the client and to the salon. */
export const DEPOSIT_STATUSES = [
  "pending",
  "paid",
  "expired",
  "refunded",
  "refund_failed",
] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];
