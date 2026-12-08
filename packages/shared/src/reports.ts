// Reports (PLAN.md §2K "Analytics … exports", §6 "Reports": GET /reports/{…} (+ ?format=csv|xlsx), §7 "Reports (all /
// own commission)"). Dates are local dates in the salon's time zone, both ends included.
import { z } from "zod";
import { dateSchema } from "./setup";

/** The longest range a report covers, in days (both ends included). */
export const REPORT_MAX_DAYS = 366;
/** The default range when none is given: the last 30 days up to today. */
export const REPORT_DEFAULT_DAYS = 30;

export const REPORT_FORMATS = ["json", "csv", "xlsx"] as const;
export const reportFormatSchema = z.enum(REPORT_FORMATS).default("json");
export type ReportFormatValue = z.infer<typeof reportFormatSchema>;

/** The reports Dev A owns (Dev B owns dashboard, calls and whatsapp). */
export const REPORT_KINDS = ["revenue", "services", "products", "staff", "clients", "retention", "no-shows", "leads", "campaigns", "csat", "commissions", "z-report"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

const uuid = (what: string) => z.string().uuid(`Not a valid ${what}`);

/** ?from&to&branchId&staffId&format: the range and filters every report takes (each uses the filters that make sense). */
export const reportQuerySchema = z.object({
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  branchId: uuid("branch").optional(),
  staffId: uuid("staff member").optional(),
  format: reportFormatSchema,
});
export type ReportQuery = z.infer<typeof reportQuerySchema>;

/** GET /reports/commissions?period=YYYY-MM (the month, as the commission report). */
export const reportCommissionsSchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "A month like 2026-12"),
  format: reportFormatSchema,
});
export type ReportCommissionsQuery = z.infer<typeof reportCommissionsSchema>;

/** GET /reports/z-report: one register session's Z-report (sessionId), or the sessions opened in the range. */
export const reportZSchema = reportQuerySchema.omit({ staffId: true }).extend({ sessionId: uuid("register session").optional() });
export type ReportZQuery = z.infer<typeof reportZSchema>;

const money = z
  .string()
  .trim()
  .regex(/^\d{1,9}(\.\d{1,2})?$/, "An amount like 5000 or 5000.50");

/** PUT /reports/staff/targets: each stylist's monthly sales target (null: none). */
export const staffTargetsSchema = z.object({
  targets: z
    .array(z.object({ staffId: uuid("staff member"), monthlyTarget: money.nullable() }))
    .min(1, "Nothing to save")
    .max(500)
    .refine((t) => new Set(t.map((x) => x.staffId)).size === t.length, "A stylist is listed twice"),
});
export type StaffTargetsInput = z.infer<typeof staffTargetsSchema>;

/** The worker's nightly stats.rebuild (PLAN.md §9): client stats recomputed, report views refreshed. */
export const STATS_QUEUE = "stats";
export type StatsJob = { kind: "rebuild" };
