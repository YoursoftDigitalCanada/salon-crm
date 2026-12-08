import { z } from "zod";
import { DEFAULT_TIME_ZONE } from "./market";

/** Request schemas shared by the API (validation) and the web app (forms). */

const trimmed = (max: number) => z.string().trim().min(1, "Required").max(max, `At most ${max} characters`);

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "At most 254 characters")
  .email("Enter a valid email address");

/** NIST-style: length over composition rules. Max bounds argon2 work per request. */
export const passwordSchema = z
  .string()
  .min(8, "At least 8 characters")
  .max(128, "At most 128 characters")
  .refine((p) => p.trim().length >= 8, "At least 8 characters, not counting spaces at the ends");

export const personNameSchema = trimmed(100);

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/, "3–48 characters: lowercase letters, digits and dashes, not at the ends");

export const e164Schema = z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +919876543210");

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
export const timeZoneSchema = z.string().trim().refine(isTimeZone, "Unknown time zone");
export const countrySchema = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Two-letter country code");
export const currencySchema = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Three-letter currency code");
/** UI languages (PLAN.md §0): English, French (Canadian, for Quebec), Hindi and the reference app's Spanish, Portuguese, Italian. */
export const LOCALES = ["en", "fr", "hi", "es", "pt", "it"] as const;
export const localeSchema = z.enum(LOCALES);

export const BUSINESS_TYPES = ["salon", "barbershop", "spa", "nail_studio", "beauty_clinic", "other"] as const;
export const businessTypeSchema = z.enum(BUSINESS_TYPES);

export const registerSchema = z.object({
  name: personNameSchema,
  email: emailSchema,
  password: passwordSchema,
  businessName: trimmed(120),
  businessType: businessTypeSchema.default("salon"),
  slug: slugSchema.optional(),
  /** Left out: read from the time zone (an Indian zone → IN, anything else → CA: Canada is the launch market, PLAN.md §0). */
  country: countrySchema.optional(),
  currency: currencySchema.optional(),
  timezone: timeZoneSchema.default(DEFAULT_TIME_ZONE),
  phone: e164Schema.optional(),
  locale: localeSchema.default("en"),
  /** The bot-check widget's token (GET /auth/captcha says which provider, if any; review log #80). */
  captchaToken: z.string().max(4096).optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Required").max(128),
  tenantId: z.string().uuid().optional(),
});

export const totpCodeSchema = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code");

export const mfaVerifySchema = z.object({ mfaToken: z.string().min(10).max(2000), code: totpCodeSchema });
export const tokenSchema = z.string().trim().min(20).max(200);
export const verifyEmailSchema = z.object({ token: tokenSchema });
export const forgotSchema = z.object({ email: emailSchema });
export const resetSchema = z.object({ token: tokenSchema, password: passwordSchema });
export const refreshSchema = z.object({ tenantId: z.string().uuid().optional() }).default({});
export const switchTenantSchema = z.object({ tenantId: z.string().uuid() });

export const updateMeSchema = z
  .object({
    name: personNameSchema.optional(),
    phone: e164Schema.nullable().optional(),
    locale: localeSchema.optional(),
    currentPassword: z.string().max(128).optional(),
    newPassword: passwordSchema.optional(),
  })
  .refine((v) => !v.newPassword || v.currentPassword !== undefined, { message: "Enter your current password", path: ["currentPassword"] });

export const roleSchema = z.enum(["owner", "manager", "receptionist", "staff"]);
export const inviteSchema = z.object({ email: emailSchema, role: roleSchema });
export const acceptInviteSchema = z
  .object({ name: personNameSchema.optional(), password: passwordSchema.optional() })
  .default({});
export const permissionOverridesSchema = z.object({
  grant: z.array(z.string().max(64)).max(64).default([]),
  revoke: z.array(z.string().max(64)).max(64).default([]),
});
export const updateMemberSchema = z
  .object({
    role: roleSchema.optional(),
    permissions: permissionOverridesSchema.optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");
