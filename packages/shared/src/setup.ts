import { z } from "zod";
import { onboardingHoursSchema, optionalText, priceSchema } from "./onboarding";
import { e164Schema, timeZoneSchema } from "./validation";

/** Setup modules (PLAN.md §6 "Branches & hours"): branches, opening hours, closures, booking policy, tax rates. */

const name = (max: number) => z.string().trim().min(1, "Required").max(max, `At most ${max} characters`);
const phone = z.union([e164Schema, z.literal("").transform(() => null)]).nullable().optional();

export const branchCreateSchema = z.object({
  name: name(120),
  address: optionalText(300),
  city: optionalText(100),
  phone,
  timezone: timeZoneSchema,
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});
export const branchUpdateSchema = branchCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type BranchCreate = z.infer<typeof branchCreateSchema>;
export type BranchUpdate = z.infer<typeof branchUpdateSchema>;

/** PUT /branches/:id/hours takes the same 7-day shape as the setup wizard. */
export const branchHoursSchema = onboardingHoursSchema;

/** A calendar date "YYYY-MM-DD" that really exists (no 2026-02-30). */
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "Not a real date");

export const CLOSURE_MAX_DAYS = 366;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

const closureFields = {
  /** null: every branch of the salon. */
  branchId: z.string().uuid("Unknown branch").nullable().optional(),
  startsOn: dateSchema,
  endsOn: dateSchema,
  reason: optionalText(200),
};
const closureOrder = <T extends { startsOn?: string; endsOn?: string }>(v: T, ctx: z.RefinementCtx) => {
  if (!v.startsOn || !v.endsOn) return;
  const days = daysBetween(v.startsOn, v.endsOn);
  if (days < 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endsOn"], message: "Ends before it starts" });
  else if (days >= CLOSURE_MAX_DAYS) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endsOn"], message: `At most ${CLOSURE_MAX_DAYS} days` });
};
export const closureCreateSchema = z.object(closureFields).superRefine(closureOrder);
export const closureUpdateSchema = z
  .object(closureFields)
  .partial()
  .superRefine(closureOrder)
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ClosureCreate = z.infer<typeof closureCreateSchema>;
export type ClosureUpdate = z.infer<typeof closureUpdateSchema>;

export const SLOT_INTERVALS = [5, 10, 15, 20, 30, 45, 60] as const;
export const DEPOSIT_MODES = ["none", "percent", "fixed", "full"] as const;

const minutes = (max: number) => z.number().int("Whole minutes").min(0, "Can't be negative").max(max, `At most ${max}`);
export const bookingSettingsSchema = z
  .object({
    slotIntervalMin: z
      .number()
      .int()
      .refine((v) => (SLOT_INTERVALS as readonly number[]).includes(v), `One of ${SLOT_INTERVALS.join(", ")}`),
    /** How long before a slot online booking closes (up to 7 days). */
    minNoticeMin: minutes(7 * 24 * 60),
    /** How far ahead clients can book (1 day to 2 years). */
    maxAdvanceDays: z.number().int().min(1, "At least 1 day").max(730, "At most 730 days"),
    allowAnyStaff: z.boolean(),
    autoConfirm: z.boolean(),
    /** Hours before the start that clients can still cancel / reschedule online (up to 30 days). */
    cancelWindowH: z.number().int().min(0).max(720, "At most 720 hours"),
    rescheduleWindowH: z.number().int().min(0).max(720, "At most 720 hours"),
    depositMode: z.enum(DEPOSIT_MODES),
    depositValue: priceSchema,
    requireOtp: z.boolean(),
    waitlistEnabled: z.boolean(),
    termsText: optionalText(5000),
  })
  .superRefine((v, ctx) => {
    if (v.depositMode === "percent" && (Number(v.depositValue) <= 0 || Number(v.depositValue) > 100))
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["depositValue"], message: "Between 0 and 100 %" });
    if (v.depositMode === "fixed" && Number(v.depositValue) <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["depositValue"], message: "Set the deposit amount" });
  });
export type BookingSettingsInput = z.infer<typeof bookingSettingsSchema>;

/** Percent with up to 4 decimals, 0–100 (GST 18, VAT 20, 8.875 …). */
export const taxPercentSchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,3}(?:\.\d{1,4})?$/.test(v), "Up to 4 decimals")
  .refine((v) => Number(v) <= 100, "At most 100 %");

export const taxRateCreateSchema = z.object({
  name: name(60),
  rate: taxPercentSchema,
  isInclusive: z.boolean().default(true),
  isDefault: z.boolean().default(false),
});
export const taxRateUpdateSchema = z
  .object({ name: name(60), rate: taxPercentSchema, isInclusive: z.boolean(), isDefault: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type TaxRateCreate = z.infer<typeof taxRateCreateSchema>;
export type TaxRateUpdate = z.infer<typeof taxRateUpdateSchema>;
