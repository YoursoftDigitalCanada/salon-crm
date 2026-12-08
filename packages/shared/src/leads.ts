import { z } from "zod";
import { optionalText } from "./onboarding";

/**
 * Leads (PLAN.md §2F "Leads pipeline (theme Deals page)", §5.5, §6 "CRUD /leads, PATCH /leads/:id/stage,
 * POST /leads/:id/convert, CRUD /lead-stages"; Phase 14).
 */

/** What a new salon's pipeline starts with (PLAN.md §2F: New → Contacted → Interested → Booked → Won/Lost). */
export const DEFAULT_LEAD_STAGES = [
  { name: "New", kind: "open" },
  { name: "Contacted", kind: "open" },
  { name: "Interested", kind: "open" },
  { name: "Booked", kind: "won" },
  { name: "Lost", kind: "lost" },
] as const;

export const LEAD_STAGE_KINDS = ["open", "won", "lost"] as const;
export type LeadStageKind = (typeof LEAD_STAGE_KINDS)[number];

/** Where an enquiry came from (PLAN.md §2F: booking page, WhatsApp, Instagram, walk-in, phone; plus Facebook Lead Ads). */
export const LEAD_SOURCES = ["manual", "booking_page", "whatsapp", "instagram", "facebook", "walk_in", "phone", "referral", "other"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

export const LEAD_NAME_MAX = 120;
export const LEAD_NOTES_MAX = 4000;

const uuid = (msg: string) => z.string().uuid(msg);
/** A money amount as the API keeps it (12,2), ≥ 0. */
const money = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .refine((v) => /^\d{1,10}(\.\d{1,2})?$/.test(v), "Use an amount like 120 or 120.50");
/** A phone as typed: normalised to E.164 with the salon's country by the API. */
const phoneInput = z
  .string()
  .trim()
  .max(40, "At most 40 characters")
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .optional();
const emailInput = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .transform((v) => (v === "" ? null : v))
  .refine((v) => v === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Enter a valid email")
  .nullable()
  .optional();

export const leadCreateSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(LEAD_NAME_MAX, `At most ${LEAD_NAME_MAX} characters`),
  phone: phoneInput,
  email: emailInput,
  source: z.enum(LEAD_SOURCES).default("manual"),
  /** Defaults to the salon's first open stage. */
  stageId: uuid("Unknown stage").optional(),
  value: money.default("0"),
  ownerUserId: uuid("Unknown team member").nullable().optional(),
  serviceInterest: optionalText(200),
  notes: optionalText(LEAD_NOTES_MAX),
});
export type LeadCreate = z.infer<typeof leadCreateSchema>;

export const leadUpdateSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a name").max(LEAD_NAME_MAX, `At most ${LEAD_NAME_MAX} characters`).optional(),
    phone: phoneInput,
    email: emailInput,
    source: z.enum(LEAD_SOURCES).optional(),
    value: money.optional(),
    ownerUserId: uuid("Unknown team member").nullable().optional(),
    serviceInterest: optionalText(200),
    notes: optionalText(LEAD_NOTES_MAX),
    lostReason: optionalText(300),
    lastContactedAt: z.string().datetime({ offset: true, message: "Use an ISO date-time" }).nullable().optional(),
  })
  .refine((d) => Object.values(d).some((v) => v !== undefined), { message: "Nothing to change" });
export type LeadUpdate = z.infer<typeof leadUpdateSchema>;

/** PATCH /leads/:id/stage */
export const leadStageMoveSchema = z.object({
  stageId: uuid("Unknown stage"),
  /** Moving to a lost stage may say why. */
  lostReason: optionalText(300),
});
export type LeadStageMove = z.infer<typeof leadStageMoveSchema>;

/** GET /leads */
export const leadListSchema = z.object({
  q: z.string().trim().max(100).optional(),
  stageId: uuid("Unknown stage").optional(),
  /** A team member's id, or "me", or "none" (nobody's). */
  owner: z.union([z.literal("me"), z.literal("none"), uuid("Unknown team member")]).optional(),
  source: z.enum(LEAD_SOURCES).optional(),
  /** open: in an open stage (or none); won / lost by the stage's kind. */
  status: z.enum(["open", "won", "lost"]).optional(),
  sort: z.enum(["recent", "value_desc", "value_asc", "name"]).default("recent"),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type LeadListQuery = z.infer<typeof leadListSchema>;

export const leadStageCreateSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(40, "At most 40 characters"),
  kind: z.enum(LEAD_STAGE_KINDS).default("open"),
  /** Position (0 first); defaults to the end of the open stages. */
  sort: z.number().int().min(0).max(100).optional(),
});
export type LeadStageCreate = z.infer<typeof leadStageCreateSchema>;

export const leadStageUpdateSchema = z
  .object({
    name: z.string().trim().min(1, "Enter a name").max(40, "At most 40 characters").optional(),
    kind: z.enum(LEAD_STAGE_KINDS).optional(),
    sort: z.number().int().min(0).max(100).optional(),
  })
  .refine((d) => d.name !== undefined || d.kind !== undefined || d.sort !== undefined, { message: "Nothing to change" });
export type LeadStageUpdate = z.infer<typeof leadStageUpdateSchema>;

/** DELETE /lead-stages/:id?moveTo=: the stage's leads go to another stage first. */
export const leadStageDeleteSchema = z.object({ moveTo: uuid("Unknown stage").optional() });

export interface LeadStageView {
  id: string;
  name: string;
  kind: LeadStageKind;
  sort: number;
  count: number;
}

export interface LeadView {
  id: string;
  name: string;
  phone: string | null;
  phoneE164: string | null;
  email: string | null;
  source: string | null;
  stageId: string | null;
  stage: { id: string; name: string; kind: LeadStageKind } | null;
  value: string;
  ownerUserId: string | null;
  ownerName: string | null;
  clientId: string | null;
  clientName: string | null;
  serviceInterest: string | null;
  notes: string | null;
  lostReason: string | null;
  lastContactedAt: string | null;
  meta: { leadgenId: string; formId: string | null; pageId: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

/* ---------------- Facebook Lead Ads (integration provider meta_leads) ---------------- */

/** POST /integrations/meta-leads: what Facebook Login hands back (a code, or the SDK's user token) and the Page the salon picked. */
export const metaLeadsConnectSchema = z
  .object({
    /** A Facebook Login code (exchanged on the server)… */
    code: z.string().trim().min(10).max(2000).optional(),
    /** …or the short-lived user token the JavaScript SDK's FB.login hands the page (exchanged for a long-lived one). */
    accessToken: z.string().trim().min(10).max(2000).optional(),
    pageId: z.string().trim().regex(/^\d{1,32}$/, "Pick a Facebook Page"),
  })
  .refine((d) => Boolean(d.code) !== Boolean(d.accessToken), { message: "Sign in with Facebook first", path: ["code"] });
export type MetaLeadsConnect = z.infer<typeof metaLeadsConnectSchema>;

export interface MetaLeadsView {
  /** The server has a Meta app for Lead Ads (or plays one with CHANNELS_MODE=fake). */
  available: boolean;
  fake: boolean;
  appId: string | null;
  graphVersion: string;
  status: "disconnected" | "connected" | "error";
  page: { id: string; name: string } | null;
  error: string | null;
  /** Why it is in error (Phase 14 review): META_TOKEN_EXPIRED or META_PERMISSION_DENIED; null otherwise. */
  errorCode: "META_TOKEN_EXPIRED" | "META_PERMISSION_DENIED" | null;
  connectedAt: string | null;
}

/** The leads queue (API → worker): fetch one Lead Ads lead from the Graph API and save it. */
export const META_LEADS_QUEUE = "meta-leads";
export interface MetaLeadJob {
  tenantId: string;
  pageId: string;
  leadgenId: string;
  formId: string | null;
  /** Meta's created_time (unix seconds), if the webhook gave it. */
  createdTime: number | null;
}

/**
 * CHANNELS_MODE=fake: the local stand-in for Meta's Graph API that the API (Facebook Login, Pages, subscribing) and the
 * worker (reading a lead) share through Redis, under this prefix: code:<code>, token:<token>, lead:<leadgen id>,
 * expired:<page id>, fail:<leadgen id> (answers left to fail).
 */
export const FAKE_META_LEADS = "dev:metaleads:";
/** The stand-in's Meta app (no account needed). */
export const FAKE_META_LEADS_APP = { appId: "100000000000003", appSecret: "fake-meta-leads-app-secret", verifyToken: "fake-meta-leads-verify-token" } as const;
export interface FakeMetaLead {
  id: string;
  pageId: string;
  formId: string;
  created_time: string;
  field_data: Array<{ name: string; values: string[] }>;
}

/**
 * The worker's changes reach the dashboards through the API: it publishes { tenantId, event, payload } on this Redis
 * channel (prefixed with QUEUE_PREFIX: "<prefix>:realtime-relay") after its transaction commits, and the API emits the
 * event to the salon's room. Only these events are relayed.
 */
export const REALTIME_RELAY_CHANNEL = "realtime-relay";
// Phase 16 (Dev A): "tenant.updated" from the worker's billing job (a salon's billing status moved).
// Phase 17 review (Dev B): "tenant.export.changed" from the tenant jobs runner (a salon data export finished or failed).
export const RELAYED_EVENTS = ["leads.changed", "tasks.changed", "activity.changed", "settings.changed", "tenant.updated", "tenant.export.changed"] as const;
export interface RelayMessage {
  tenantId: string;
  event: (typeof RELAYED_EVENTS)[number];
  payload?: Record<string, unknown>;
}
