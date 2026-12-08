// SaaS billing, the salon side (Phase 16, Dev A; PLAN.md §0 "SaaS billing" / "Plan prices", §2A, §6 "Billing" row,
// §9 billing.dunning, acceptance #12 and #23). The platform bills each salon on the platform's own Stripe account
// (Razorpay for India salons), apart from the salon's own payments (Settings → Payments, payments.ts).
import { z } from "zod";

/** What a plan limits. aiMinutes, sms and whatsapp are per calendar month (UTC); the rest is what the salon has now. */
export const BILLING_METRICS = ["staff", "branches", "aiMinutes", "sms", "whatsapp", "phoneNumbers"] as const;
export type BillingMetric = (typeof BILLING_METRICS)[number];
/** Monthly allowances sold in packs on top of the plan (billing_addons). */
export const PACK_METRICS = ["aiMinutes", "sms", "whatsapp"] as const;
export type PackMetric = (typeof PACK_METRICS)[number];
/** Billed per unit over the allowance instead of refused, when the plan prices them (features.extra). */
export const EXTRA_METRICS = ["staff", "phoneNumbers"] as const;
export type ExtraMetric = (typeof EXTRA_METRICS)[number];

export const BILLING_INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];
export const BILLING_PROVIDERS = ["stripe", "razorpay"] as const;
export type BillingProviderName = (typeof BILLING_PROVIDERS)[number];

/** The plan a new salon's 14-day trial runs on (the SQL app_trial_plan_code() says the same). */
export const TRIAL_PLAN_CODE = "pro_ai";

/**
 * Dunning (PLAN.md §2A, §9 billing.dunning), in days. Decided in Phase 16 (review log): trial reminders 3 days and
 * 1 day before the end; at the end, read-only. A failed renewal: past due with full access for a 7-day grace period
 * (a reminder 2 days before it ends), then read-only; read-only for 14 days (a warning 3 days before), then suspended.
 */
export const DUNNING = {
  trialNoticeDays: [3, 1] as readonly number[],
  graceDays: 7,
  readOnlySoonDays: 2,
  suspendAfterDays: 14,
  suspendSoonDays: 3,
} as const;

/** Yearly billing = 2 months free (PLAN.md §0): ten times the monthly price. */
export function yearlyPrice(monthly: number): number {
  return Math.round(monthly * 10 * 100) / 100;
}

const allowance = z.number().int().min(0).max(10_000_000).nullable();
/** plans.limits: a number is the allowance, null (or left out) is unlimited. */
export const planLimitsSchema = z
  .object({ staff: allowance, branches: allowance, aiMinutes: allowance, sms: allowance, whatsapp: allowance, phoneNumbers: allowance })
  .partial()
  .strict();
export type PlanLimits = z.infer<typeof planLimitsSchema>;

const price = z.number().min(0).max(100_000).multipleOf(0.01);
/** plans.features: AI receptionist on, priced per location, extras billed per unit, packs of allowance for sale. */
export const planFeaturesSchema = z
  .object({
    ai: z.boolean().default(false),
    perLocation: z.boolean().default(false),
    extra: z.object({ staff: z.object({ price }), phoneNumbers: z.object({ price }) }).partial().strict().default({}),
    packs: z
      .object({
        aiMinutes: z.object({ size: z.number().int().min(1).max(1_000_000), price: price.nullable() }),
        sms: z.object({ size: z.number().int().min(1).max(1_000_000), price: price.nullable() }),
        whatsapp: z.object({ size: z.number().int().min(1).max(1_000_000), price: price.nullable() }),
      })
      .partial()
      .strict()
      .default({}),
  })
  .strict();
export type PlanFeatures = z.infer<typeof planFeaturesSchema>;

const providerId = z.string().trim().min(3).max(200).regex(/^[A-Za-z0-9_]+$/, "Letters, digits and _ only");
const perInterval = z.object({ month: providerId, year: providerId }).partial().strict();
/**
 * plans.provider_plan_ids: the provider's ids for this plan, per interval (Stripe price ids price_…, Razorpay plan
 * ids plan_…), and for each extra and pack. Made in the provider's dashboard by the platform owner and pasted in the
 * super-admin panel. With BILLING_MODE=fake none are needed (stand-in ids are used).
 */
export const planProviderIdsSchema = z
  .object({
    stripe: perInterval.extend({ addons: z.record(z.enum([...EXTRA_METRICS, ...PACK_METRICS]), perInterval).optional() }).strict(),
    razorpay: perInterval.strict(),
  })
  .partial()
  .strict();
export type PlanProviderIds = z.infer<typeof planProviderIdsSchema>;

const planCode = z.string().trim().regex(/^[a-z0-9_]{2,40}$/, "Not a plan");

/** POST /billing/checkout: start paying for a plan (the provider's checkout page). */
export const billingCheckoutSchema = z.object({ planCode, interval: z.enum(BILLING_INTERVALS).default("month") });
export type BillingCheckoutInput = z.infer<typeof billingCheckoutSchema>;

/** POST /billing/change-plan: upgrade now (prorated) or downgrade at the end of the period. */
export const billingChangePlanSchema = z.object({ planCode, interval: z.enum(BILLING_INTERVALS).optional() });
export type BillingChangePlanInput = z.infer<typeof billingChangePlanSchema>;

/** PUT /billing/addons: how many packs of a monthly allowance to buy each period (0 stops buying). */
export const billingAddonsSchema = z.object({ metric: z.enum(PACK_METRICS), packs: z.number().int().min(0).max(1000) });
export type BillingAddonsInput = z.infer<typeof billingAddonsSchema>;

/** Super-admin → BillingService.extendTrial: days added to the trial (from now if it already ended). */
export const extendTrialSchema = z.object({ days: z.number().int().min(1, "At least 1 day").max(365, "At most 365 days") });
export type ExtendTrialInput = z.infer<typeof extendTrialSchema>;

/** Super-admin → BillingService.setStatus. */
export const adminBillingStatusSchema = z.object({
  status: z.enum(["active", "suspended"]),
  reason: z.string().trim().min(3, "Say why (at least 3 characters)").max(500).optional(),
});
export type AdminBillingStatusInput = z.infer<typeof adminBillingStatusSchema>;

/** Super-admin → BillingService.changePlanAsAdmin. */
export const adminChangePlanSchema = z.object({ planCode, interval: z.enum(BILLING_INTERVALS).optional() });
export type AdminChangePlanInput = z.infer<typeof adminChangePlanSchema>;

// Phase 16 review (item D): a price of 0 is refused (no free plan: a checkout always takes a payment; the trial is the
// free period). The smallest price is 0.01.
const planPrice = z.number().min(0.01, "At least 0.01 (free plans aren't supported)").max(100_000).multipleOf(0.01, "At most 2 decimals");
/** The currencies a plan can be priced in (Phase 16 review item 18): two-decimal currencies the providers bill in. */
export const PLAN_CURRENCIES = ["CAD", "USD", "INR"] as const;
const planName = z.string().trim().min(2, "At least 2 characters").max(60);
/**
 * Super-admin → BillingService.updatePlan: name, prices, limits, on sale or not. A new price makes new provider prices
 * (for new checkouts); salons already paying keep their price until they change plan. yearlyPrice: a number sets it by
 * hand; null goes back to 10 × monthly; left out keeps how it is set now. Limits apply to every salon at once.
 */
export const adminPlanUpdateSchema = z
  .object({
    name: planName,
    monthlyPrice: planPrice,
    yearlyPrice: planPrice.nullable(),
    limits: planLimitsSchema,
    active: z.boolean(),
    sort: z.number().int().min(0).max(1000),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type AdminPlanUpdateInput = z.infer<typeof adminPlanUpdateSchema>;

/** Super-admin → BillingService.createPlan: a new plan (its code never changes; salons and price ids refer to it). */
export const adminPlanCreateSchema = z
  .object({
    code: planCode,
    name: planName,
    currency: z.enum(PLAN_CURRENCIES, { message: "CAD, USD or INR" }),
    monthlyPrice: planPrice,
    yearlyPrice: planPrice.nullable().default(null),
    limits: planLimitsSchema,
    features: planFeaturesSchema.default({ ai: false, perLocation: false, extra: {}, packs: {} }),
    active: z.boolean().default(true),
    sort: z.number().int().min(0).max(1000).default(0),
  })
  .strict();
export type AdminPlanCreateInput = z.input<typeof adminPlanCreateSchema>;

/** The worker's billing queue (PLAN.md §9 billing.dunning): hourly, every salon (trial end, dunning, usage counters). */
export const BILLING_QUEUE = "billing";
export type BillingJob = { kind: "dunning"; at?: string };

/**
 * The API's queue for re-pushing a salon's subscription quantities to the provider (Phase 16 review item 17): the
 * worker's hourly run adds a job when what the salon should pay for differs from what was last pushed.
 */
export const BILLING_SYNC_QUEUE = "billing-sync";
export type BillingSyncJob = { tenantId: string };

/**
 * What a subscription should carry, by metric (Phase 16 review items 6, 17): the plan's quantity (locations on a
 * per-location plan), extra staff and phone numbers over the plan (when the plan bills extras), and packs bought. Shared
 * by the API (pushed to the provider) and the worker (compared with what was last pushed). Razorpay carries no add-ons.
 */
export function expectedQuantities(
  plan: { limits: unknown; features: unknown },
  used: (metric: string) => number,
  packs: { metric: string; packs: number }[],
  provider: BillingProviderName,
): { quantity: number; extras: Partial<Record<"staff" | "phoneNumbers", number>>; packs: Partial<Record<PackMetric, number>> } {
  const limits = planLimitsSchema.catch({}).parse(plan.limits ?? {});
  const f = planFeaturesSchema.catch({ ai: false, perLocation: false, extra: {}, packs: {} }).parse(plan.features ?? {});
  const branches = Math.max(1, used("branches"));
  const out = { quantity: f.perLocation ? branches : 1, extras: {} as Partial<Record<"staff" | "phoneNumbers", number>>, packs: {} as Partial<Record<PackMetric, number>> };
  if (provider === "razorpay") return out;
  if (f.extra.staff && limits.staff != null) out.extras.staff = Math.max(0, used("staff") - limits.staff);
  if (f.extra.phoneNumbers && limits.phoneNumbers != null) out.extras.phoneNumbers = Math.max(0, used("phoneNumbers") - limits.phoneNumbers * (f.perLocation ? branches : 1));
  for (const a of packs) if (f.packs[a.metric as PackMetric]?.price != null) out.packs[a.metric as PackMetric] = a.packs;
  return out;
}
