// Super-admin panel (Phase 16, Dev B; PLAN.md §2A "Super-admin", §6 "Admin" row, acceptance #13 and #23).
// The API routes are under /api/v1/admin (platform admins only: users.is_platform_admin); the dashboard's pages
// under /admin.
import { z } from "zod";

const uuid = (what: string) => z.string().uuid(`Not a valid ${what}`);
/** The first year a month may be asked for (QA, Phase 16: "0050-01" was read as 1950). Before the platform existed. */
export const ADMIN_MIN_YEAR = 2000;
const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "A month like 2026-12")
  .refine((m) => Number(m.slice(0, 4)) >= ADMIN_MIN_YEAR, `A month from ${ADMIN_MIN_YEAR} on`);
const trimmed = (max: number) => z.string().trim().max(max);

/**
 * How a write made while a platform admin acted as a member is named wherever a salon's history is shown (the salon's
 * Activity feed, the audit views): support did it, as that member.
 */
export const supportLabel = (memberName: string) => `Platform support (as ${memberName || "a member"})`;

export const TENANT_STATUSES = ["trial", "active", "past_due", "read_only", "suspended", "cancelled"] as const;
export type TenantStatusValue = (typeof TENANT_STATUSES)[number];

/**
 * Per-salon feature flags (tenants.feature_flags, a JSON object of key → true). Only keys listed here can be set; a
 * key not set is off. Add a flag here, then check it on the server with featureOn() (apps/api admin/flags.ts).
 */
export const FEATURE_FLAGS = [
  {
    key: "early_access",
    label: "Early access",
    description: "Features still being tried out with a few salons before everyone gets them.",
  },
] as const;
export type FeatureFlagKey = (typeof FEATURE_FLAGS)[number]["key"];
export const FEATURE_FLAG_KEYS = FEATURE_FLAGS.map((f) => f.key) as [FeatureFlagKey, ...FeatureFlagKey[]];

/** Is a flag on in a salon's feature_flags (anything but `true` is off: a missing key, false, a string…). */
export function featureOn(flags: unknown, key: FeatureFlagKey): boolean {
  return typeof flags === "object" && flags !== null && !Array.isArray(flags) && (flags as Record<string, unknown>)[key] === true;
}

/** GET /admin/tenants: search by salon name, slug, owner email or owner phone; filter by status; 50 a page. */
export const adminTenantsQuerySchema = z.object({
  q: trimmed(100).optional(),
  status: z.enum(TENANT_STATUSES).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AdminTenantsQuery = z.infer<typeof adminTenantsQuerySchema>;

/** PATCH /admin/tenants/:id/flags: the flags to change (others stay as they are). */
export const adminFlagsSchema = z.object({
  flags: z
    .record(z.enum(FEATURE_FLAG_KEYS), z.boolean())
    .refine((f) => Object.keys(f).length > 0, "Change at least one flag"),
});
export type AdminFlagsInput = z.infer<typeof adminFlagsSchema>;

/** POST /admin/tenants/:id/impersonate: act as the owner (default) or one member, for a stated reason. */
export const IMPERSONATION_MINUTES = 15;
export const adminImpersonateSchema = z.object({
  userId: uuid("member").optional(),
  reason: z.string().trim().min(3, "Say why (at least 3 characters)").max(500),
});
export type AdminImpersonateInput = z.infer<typeof adminImpersonateSchema>;

/** GET /admin/audit: across salons, newest first. */
export const adminAuditQuerySchema = z.object({
  tenantId: uuid("salon").optional(),
  /** Done by this user, or by a platform admin acting as them. */
  userId: uuid("user").optional(),
  /** An action, or a prefix ending in "." (e.g. "admin." or "impersonation."). */
  action: z.string().trim().regex(/^[a-z0-9_.]{1,80}$/, "Letters, digits, _ and .").optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AdminAuditQuery = z.infer<typeof adminAuditQuerySchema>;

/** GET /admin/metrics and /admin/usage: one calendar month in UTC (default: this month). */
export const adminMonthQuerySchema = z.object({ month: month.optional() });
export type AdminMonthQuery = z.infer<typeof adminMonthQuerySchema>;
/** GET /admin/usage: the month, a page at a time (most AI minutes first); the totals are always the whole month's. */
export const adminUsageQuerySchema = adminMonthQuerySchema.extend({
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type AdminUsageQuery = z.infer<typeof adminUsageQuerySchema>;

/** Global announcements: plain text (never rendered as HTML), shown from startsAt until endsAt (open-ended if null). */
const announcementFields = {
  title: z.string().trim().min(1, "Required").max(120),
  body: z.string().trim().min(1, "Required").max(2000),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable().default(null),
};
const endsAfterStart = (a: { startsAt?: string; endsAt?: string | null }) => !a.startsAt || !a.endsAt || Date.parse(a.endsAt) > Date.parse(a.startsAt);
export const adminAnnouncementSchema = z.object(announcementFields).refine(endsAfterStart, { message: "Must end after it starts", path: ["endsAt"] });
export type AdminAnnouncementInput = z.infer<typeof adminAnnouncementSchema>;
export const adminAnnouncementPatchSchema = z
  .object({
    title: announcementFields.title.optional(),
    body: announcementFields.body.optional(),
    startsAt: announcementFields.startsAt.optional(),
    endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .refine((a) => Object.keys(a).length > 0, "Nothing to change")
  .refine(endsAfterStart, { message: "Must end after it starts", path: ["endsAt"] });
export type AdminAnnouncementPatch = z.infer<typeof adminAnnouncementPatchSchema>;
