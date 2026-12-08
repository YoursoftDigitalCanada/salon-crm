import { z } from "zod";

/** GET /search?q= (PLAN.md §2K command palette; Phase 14): grouped results, a few per group. */
export const SEARCH_GROUPS = ["clients", "appointments", "leads", "tasks", "products"] as const;
export type SearchGroup = (typeof SEARCH_GROUPS)[number];

/** Shorter queries would scan whole tables: a 400 (and the palette doesn't ask). Under SEARCH_CONTAINS_MIN only prefixes match. */
export const SEARCH_MIN = 2;
export const SEARCH_CONTAINS_MIN = 3;
export const searchQuerySchema = z.object({
  q: z.string().trim().min(SEARCH_MIN, `Type at least ${SEARCH_MIN} characters`).max(100, "At most 100 characters"),
  /** Per group (default 5). */
  limit: z.coerce.number().int().min(1).max(20).default(5),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

export interface SearchHit {
  id: string;
  title: string;
  subtitle: string | null;
  /** The in-app path to open, e.g. "/contacts/<id>". */
  link: string;
}
export type SearchResult = Record<SearchGroup, SearchHit[]>;

/** GET /activity (PLAN.md §2K "Activity feed … filterable"; built on audit_logs). Theme types. */
export const ACTIVITY_TYPES = ["deal", "contact", "email", "task", "system"] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export const activityQuerySchema = z.object({
  type: z.enum(ACTIVITY_TYPES).optional(),
  q: z.string().trim().max(100).optional(),
  from: z.string().datetime({ offset: true, message: "Use an ISO date-time" }).optional(),
  to: z.string().datetime({ offset: true, message: "Use an ISO date-time" }).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type ActivityQuery = z.infer<typeof activityQuerySchema>;

export interface ActivityItem {
  id: string;
  type: ActivityType;
  /** The theme's icon and tone for this kind of event. */
  icon: string;
  tone: "green" | "accent" | "blue" | "amber" | "red" | "pink";
  title: string;
  body: string;
  action: string;
  entity: string;
  entityId: string | null;
  /** `support`: a platform admin did it while acting as this member (Phase 16); `name` then says so. */
  who: { id: string; name: string; support?: boolean } | null;
  at: string;
}
