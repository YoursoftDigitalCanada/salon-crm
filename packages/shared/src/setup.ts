import { z } from "zod";
import { brandColorSchema, onboardingBusinessSchema, onboardingHoursSchema, optionalText, priceSchema } from "./onboarding";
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
  /** Province (CA) or state (IN), as its 2-letter code: which sales taxes apply at this branch. */
  region: z
    .union([z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Pick a province or state"), z.literal("").transform(() => null)])
    .nullable()
    .optional(),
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
    /**
     * Reviews (PLAN.md §D, §11): the salon's Google review page, offered to happy clients (4–5 stars); whether to ask
     * clients for a review after a visit, and how many hours after it. Optional, so older forms keep working.
     */
    googleReviewUrl: z
      .union([
        z.string().trim().max(500, "At most 500 characters").url("Enter a web address").refine((v) => v.startsWith("https://"), "Must start with https://"),
        z.literal("").transform(() => null),
      ])
      .nullable()
      .optional(),
    reviewRequests: z.boolean().optional(),
    reviewRequestDelayH: z.number().int().min(0, "0 or more").max(168, "At most 168 hours (7 days)").optional(),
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

/** Percent → millionths, exactly ("9.975" → 99 750). */
const micros = (rate: string) => {
  const [w, f = ""] = rate.split(".");
  return Number(w) * 10_000 + Number(f.padEnd(4, "0"));
};
const ratesSum = (parts: { rate: string }[]) => {
  const m = parts.reduce((a, p) => a + micros(p.rate), 0);
  const frac = String(m % 10_000).padStart(4, "0").replace(/0+$/, "");
  return frac ? `${Math.floor(m / 10_000)}.${frac}` : String(Math.floor(m / 10_000));
};

/** One part of a tax rate, printed as its own receipt line: GST 5, QST 9.975, CGST 9. */
export const taxComponentSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{0,7}$/, "Letters and digits, up to 8"),
  name: name(30),
  rate: taxPercentSchema,
});
export type TaxComponentInput = z.infer<typeof taxComponentSchema>;

const taxFields = {
  name: name(60),
  rate: taxPercentSchema,
  /** 1–3 parts; their rates add up to the whole. Leave out for a single tax. */
  components: z.array(taxComponentSchema).max(3, "At most 3 parts"),
  isInclusive: z.boolean(),
  isDefault: z.boolean(),
  isProductDefault: z.boolean(),
};

/** With parts, `rate` is their sum (worked out when left out, checked when given); codes can't repeat. */
function checkParts(v: { rate?: string; components?: TaxComponentInput[] }, ctx: z.RefinementCtx) {
  if (!v.components?.length) return;
  const codes = v.components.map((c) => c.code);
  codes.forEach((c, i) => {
    if (codes.indexOf(c) !== i) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["components", i, "code"], message: "Each part needs its own code" });
  });
  const sum = ratesSum(v.components);
  if (micros(sum) > 1_000_000) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["components"], message: "The parts add up to more than 100 %" });
  if (v.rate !== undefined && micros(v.rate) !== micros(sum))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rate"], message: `The parts add up to ${sum} %` });
}
const withSum = <T extends { rate?: string; components?: TaxComponentInput[] }>(v: T) =>
  v.components?.length ? { ...v, rate: ratesSum(v.components) } : v;

export const taxRateCreateSchema = z
  .object({
    name: taxFields.name,
    rate: taxFields.rate.optional(),
    components: taxFields.components.default([]),
    isInclusive: taxFields.isInclusive.default(true),
    isDefault: taxFields.isDefault.default(false),
    isProductDefault: taxFields.isProductDefault.default(false),
  })
  .superRefine((v, ctx) => {
    if (v.rate === undefined && !v.components.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["rate"], message: "Required" });
    checkParts(v, ctx);
  })
  .transform((v) => withSum(v) as typeof v & { rate: string });
export const taxRateUpdateSchema = z
  .object(taxFields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change")
  .superRefine(checkParts)
  .transform(withSum);

/** POST /tax-rates/presets: fill in a Canadian salon's rates for a province (rates from @salon/domain PROVINCES). */
export const taxPresetSchema = z.object({
  province: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, "Pick a province or territory"),
  /** Also charge the provincial tax (PST / RST) on services; Quebec's QST is always on both. */
  provincialOnServices: z.boolean().default(false),
});
export type TaxPresetInput = z.infer<typeof taxPresetSchema>;

export type TaxRateCreate = z.infer<typeof taxRateCreateSchema>;
export type TaxRateUpdate = z.infer<typeof taxRateUpdateSchema>;

/* ---------------- services, categories, resources (PLAN.md §6 "Services") ---------------- */

const uuid = (what: string) => z.string().uuid(`Unknown ${what}`);

export const serviceCategoryCreateSchema = z.object({ name: name(80), sort: z.number().int().min(0).max(10_000).optional() });
export const serviceCategoryUpdateSchema = serviceCategoryCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ServiceCategoryCreate = z.infer<typeof serviceCategoryCreateSchema>;
export type ServiceCategoryUpdate = z.infer<typeof serviceCategoryUpdateSchema>;

export const PRICE_TYPES = ["fixed", "from", "free"] as const;
/** Per-service deposit, overriding the salon's booking policy (null: use the policy). */
export const depositOverrideSchema = z
  .object({ mode: z.enum(DEPOSIT_MODES), value: priceSchema })
  .superRefine((v, ctx) => {
    if (v.mode === "percent" && (Number(v.value) <= 0 || Number(v.value) > 100)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "Between 0 and 100 %" });
    if (v.mode === "fixed" && Number(v.value) <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "Set the deposit amount" });
  });

const serviceFields = {
  name: name(120),
  description: optionalText(2000),
  categoryId: uuid("category").nullable().optional(),
  durationMin: z.number().int("Whole minutes").min(5, "At least 5 minutes").max(720, "At most 12 hours"),
  bufferBeforeMin: z.number().int().min(0).max(240, "At most 240 minutes").optional(),
  bufferAfterMin: z.number().int().min(0).max(240, "At most 240 minutes").optional(),
  price: priceSchema,
  priceType: z.enum(PRICE_TYPES).optional(),
  taxRateId: uuid("tax rate").nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #7c5cff").nullable().optional(),
  /** More than 1: a group service (class) several clients book into at once. */
  capacity: z.number().int().min(1, "At least 1").max(100, "At most 100").optional(),
  onlineBookable: z.boolean().optional(),
  depositOverride: depositOverrideSchema.nullable().optional(),
  isActive: z.boolean().optional(),
  /** GST service accounting code (India), 6 digits, e.g. 999721. */
  sacCode: z
    .string()
    .trim()
    .regex(/^(\d{6})?$/, "6 digits")
    .transform((v) => v || null)
    .nullable()
    .optional(),
  /** Remind the client to rebook after this many days (colour touch-up at 42 …). */
  rebookIntervalDays: z.number().int().min(1).max(730).nullable().optional(),
  /** Pays the stylist this amount each time instead of their service percent; null: their percent. */
  commissionFixed: priceSchema.nullable().optional(),
  /** Rooms, chairs or machines the service needs. */
  resourceIds: z
    .array(uuid("resource"))
    .max(20, "At most 20")
    .refine((ids) => new Set(ids).size === ids.length, "Listed twice")
    .optional(),
};
const freeIsZero = <T extends { priceType?: string; price?: string }>(v: T, ctx: z.RefinementCtx) => {
  if (v.priceType === "free" && v.price !== undefined && Number(v.price) !== 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["price"], message: "A free service costs 0" });
};
export const serviceCreateSchema = z.object(serviceFields).superRefine(freeIsZero);
export const serviceUpdateSchema = z
  .object(serviceFields)
  .partial()
  .superRefine(freeIsZero)
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ServiceCreate = z.infer<typeof serviceCreateSchema>;
export type ServiceUpdate = z.infer<typeof serviceUpdateSchema>;

export const reorderSchema = z.object({
  ids: z
    .array(z.string().uuid())
    .min(1, "Nothing to order")
    .max(500)
    .refine((ids) => new Set(ids).size === ids.length, "Listed twice"),
});

export const resourceCreateSchema = z.object({ name: name(120), type: optionalText(60), branchId: uuid("branch").nullable().optional() });
export const resourceUpdateSchema = resourceCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ResourceCreate = z.infer<typeof resourceCreateSchema>;
export type ResourceUpdate = z.infer<typeof resourceUpdateSchema>;

/* ---------------- staff (PLAN.md §6 "Staff") ---------------- */

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

export const staffCreateSchema = z.object({
  name: name(100),
  title: optionalText(80),
  phone,
  email: z.union([z.string().trim().toLowerCase().email("Enter a valid email address").max(254), z.literal("").transform(() => null)]).nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #7c5cff").nullable().optional(),
  bio: optionalText(1000),
  branchId: uuid("branch").nullable().optional(),
  commissionServicePct: taxPercentSchema.optional(),
  commissionProductPct: taxPercentSchema.optional(),
  isBookable: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sort: z.number().int().min(0).max(10_000).optional(),
  /** The team member (login) this person is; null: no login (many salons have staff who never sign in). */
  memberId: uuid("team member").nullable().optional(),
});
export const staffUpdateSchema = staffCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type StaffCreate = z.infer<typeof staffCreateSchema>;
export type StaffUpdate = z.infer<typeof staffUpdateSchema>;

/** One working block on a weekday; several per day make a split shift. validFrom/validTo bound a seasonal rota. */
export const shiftSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    startTime: clock,
    endTime: clock,
    breakStart: clock.nullable().optional(),
    breakEnd: clock.nullable().optional(),
    validFrom: dateSchema.nullable().optional(),
    validTo: dateSchema.nullable().optional(),
  })
  .superRefine((s, ctx) => {
    if (toMin(s.endTime) <= toMin(s.startTime)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endTime"], message: "Ends before it starts" });
    if (!!s.breakStart !== !!s.breakEnd) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [s.breakStart ? "breakEnd" : "breakStart"], message: "Give both break times" });
    if (s.breakStart && s.breakEnd) {
      const [b0, b1] = [toMin(s.breakStart), toMin(s.breakEnd)];
      if (b1 <= b0 || b0 <= toMin(s.startTime) || b1 >= toMin(s.endTime)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["breakStart"], message: "The break must sit inside the shift" });
    }
    if (s.validFrom && s.validTo && s.validTo < s.validFrom) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["validTo"], message: "Ends before it starts" });
  });

/** Two shifts clash when they share a weekday, their times overlap and their date ranges overlap. */
const datesOverlap = (a: { validFrom?: string | null; validTo?: string | null }, b: typeof a) => (a.validFrom ?? "0000") <= (b.validTo ?? "9999") && (b.validFrom ?? "0000") <= (a.validTo ?? "9999");

export const staffShiftsSchema = z.object({
  shifts: z
    .array(shiftSchema)
    .max(70, "At most 70 shifts")
    .superRefine((list, ctx) => {
      list.forEach((a, i) => {
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j]!;
          if (a.weekday === b.weekday && toMin(a.startTime) < toMin(b.endTime) && toMin(b.startTime) < toMin(a.endTime) && datesOverlap(a, b))
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [j, "startTime"], message: "Overlaps another shift that day" });
        }
      });
    }),
});
export type StaffShiftsInput = z.infer<typeof staffShiftsSchema>;

/** Instants with an explicit offset ("2027-01-10T09:00:00+05:30" or "...Z"): never a bare local time. */
export const instantSchema = z.string().datetime({ offset: true, message: "Use an ISO time with a time zone" });
export const TIME_OFF_MAX_DAYS = 366;
const timeOffFields = { startsAt: instantSchema, endsAt: instantSchema, reason: optionalText(200) };
const timeOffOrder = <T extends { startsAt?: string; endsAt?: string }>(v: T, ctx: z.RefinementCtx) => {
  if (!v.startsAt || !v.endsAt) return;
  const ms = Date.parse(v.endsAt) - Date.parse(v.startsAt);
  if (ms <= 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endsAt"], message: "Ends before it starts" });
  else if (ms > TIME_OFF_MAX_DAYS * 86_400_000) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endsAt"], message: `At most ${TIME_OFF_MAX_DAYS} days` });
};
export const timeOffCreateSchema = z.object(timeOffFields).superRefine(timeOffOrder);
export const timeOffUpdateSchema = z
  .object(timeOffFields)
  .partial()
  .superRefine(timeOffOrder)
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type TimeOffCreate = z.infer<typeof timeOffCreateSchema>;
export type TimeOffUpdate = z.infer<typeof timeOffUpdateSchema>;

/** PUT /staff/:id/services: the full list of services this person does, with optional own price/duration. */
export const staffServicesSchema = z.object({
  services: z
    .array(
      z.object({
        serviceId: uuid("service"),
        priceOverride: priceSchema.nullable().optional(),
        durationOverride: z.number().int().min(5, "At least 5 minutes").max(720, "At most 12 hours").nullable().optional(),
      }),
    )
    .max(500)
    .refine((l) => new Set(l.map((s) => s.serviceId)).size === l.length, "Listed twice"),
});
export type StaffServicesInput = z.infer<typeof staffServicesSchema>;

/* ---------------- business details (Settings → Business, PLAN.md §2 "Business: details … currency/timezone") ---------------- */

/** Any subset of the wizard's business step, plus the brand colour (null: back to the theme's own accent). */
export const businessUpdateSchema = onboardingBusinessSchema
  .extend({ brandColor: brandColorSchema.nullable() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type BusinessUpdate = z.infer<typeof businessUpdateSchema>;
