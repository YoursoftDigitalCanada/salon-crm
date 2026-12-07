import { z } from "zod";
import { businessTypeSchema, countrySchema, currencySchema, e164Schema, localeSchema, timeZoneSchema } from "./validation";

/** The setup wizard after sign-up (PLAN.md §2A): business details, hours, services, team, branding. */
export const ONBOARDING_STEPS = ["business", "hours", "services", "team", "branding"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
/** tenants.onboarding_step counts finished steps; this value means the wizard is done. */
export const ONBOARDING_DONE = ONBOARDING_STEPS.length;

export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `At most ${max} characters`)
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();

export const onboardingBusinessSchema = z.object({
  name: z.string().trim().min(1, "Required").max(120, "At most 120 characters"),
  businessType: businessTypeSchema,
  phone: z.union([e164Schema, z.literal("").transform(() => null)]).nullable().optional(),
  address: optionalText(300),
  city: optionalText(100),
  country: countrySchema,
  currency: currencySchema,
  timezone: timeZoneSchema,
  locale: localeSchema,
});

/** "HH:MM", 00:00–23:59. */
export const clockSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

export const dayHoursSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    isClosed: z.boolean(),
    openTime: clockSchema.nullable().optional(),
    closeTime: clockSchema.nullable().optional(),
    breakStart: clockSchema.nullable().optional(),
    breakEnd: clockSchema.nullable().optional(),
  })
  .superRefine((d, ctx) => {
    if (d.isClosed) return;
    if (!d.openTime) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["openTime"], message: "Required" });
    if (!d.closeTime) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["closeTime"], message: "Required" });
    if (!d.openTime || !d.closeTime) return;
    if (minutes(d.closeTime) <= minutes(d.openTime)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["closeTime"], message: "Must be after opening" });
    if (!!d.breakStart !== !!d.breakEnd) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [d.breakStart ? "breakEnd" : "breakStart"], message: "Give both break times or neither" });
      return;
    }
    if (d.breakStart && d.breakEnd) {
      const [bs, be, o, c] = [minutes(d.breakStart), minutes(d.breakEnd), minutes(d.openTime), minutes(d.closeTime)];
      if (be <= bs) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["breakEnd"], message: "Must be after the break starts" });
      else if (bs <= o || be >= c) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["breakStart"], message: "The break must be inside opening hours" });
    }
  });

export const onboardingHoursSchema = z.object({
  days: z
    .array(dayHoursSchema)
    .length(7, "Give all 7 days")
    .refine((days) => new Set(days.map((d) => d.weekday)).size === 7, "Each weekday once"),
});

/** Money as entered: up to 2 decimals, 0 – 10,000,000. Kept as a string so it never passes through a float. */
export const priceSchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,8}(?:\.\d{1,2})?$/.test(v), "Up to 2 decimals")
  .refine((v) => Number(v) <= 10_000_000, "Too large");

export const onboardingServiceSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1, "Required").max(120, "At most 120 characters"),
  category: z.string().trim().max(80).optional(),
  durationMin: z.number().int().min(5, "At least 5 minutes").max(720, "At most 12 hours"),
  price: priceSchema,
});

export const onboardingServicesSchema = z.object({
  services: z
    .array(onboardingServiceSchema)
    .max(200, "At most 200 services here; add more later in Settings")
    .refine((list) => new Set(list.map((s) => s.name.toLowerCase())).size === list.length, "Two services have the same name"),
});

export const brandColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #7c5cff");
export const onboardingBrandingSchema = z.object({ brandColor: brandColorSchema.nullable() });

export const onboardingPatchSchema = z.discriminatedUnion("step", [
  z.object({ step: z.literal("business"), data: onboardingBusinessSchema }),
  z.object({ step: z.literal("hours"), data: onboardingHoursSchema }),
  z.object({ step: z.literal("services"), data: onboardingServicesSchema }),
  z.object({ step: z.literal("team"), data: z.object({}).strict().default({}) }),
  z.object({ step: z.literal("branding"), data: onboardingBrandingSchema }),
]);
export type OnboardingPatch = z.infer<typeof onboardingPatchSchema>;
