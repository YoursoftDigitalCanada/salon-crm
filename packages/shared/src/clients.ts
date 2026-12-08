import { z } from "zod";
import { optionalText } from "./onboarding";
import { dateSchema } from "./setup";
import { PHONE_INPUT } from "./market";
import { e164Schema, localeSchema } from "./validation";

/** Clients CRM (PLAN.md §6 "CRM / Clients", §5.4). */

const name = (max: number) => z.string().trim().min(1, "Required").max(max, `At most ${max} characters`);
const uuid = (what: string) => z.string().uuid(`Pick a ${what}`);
// International form, or a local number ("416-555-0123") that the API reads in the salon's country and stores as E.164
// (Phase 17); one that can't be read is refused there, with an example from the salon's country.
const phone = z.union([e164Schema, z.string().trim().regex(PHONE_INPUT, "Enter a phone number"), z.literal("").transform(() => null)]).nullable().optional();
const email = z.union([z.string().trim().toLowerCase().email("Enter a valid email address").max(254), z.literal("").transform(() => null)]).nullable().optional();

export const GENDERS = ["female", "male", "other", "unspecified"] as const;
export const NOTE_KINDS = ["note", "formula", "allergy", "medical"] as const;
export const OPT_IN_CHANNELS = ["marketing", "whatsapp", "sms", "email"] as const;

/**
 * A birthday: a real date, not before 1900 and not in the future (Pronto's rule). "Future" allows one day of slack,
 * since today in the salon's zone can be tomorrow in UTC.
 */
export const birthdaySchema = dateSchema.refine((v) => v >= "1900-01-01" && Date.parse(`${v}T00:00:00Z`) <= Date.now() + 86_400_000, "Enter a valid birthday");

export const clientCreateSchema = z.object({
  firstName: name(80),
  lastName: optionalText(80),
  phone,
  email,
  gender: z.enum(GENDERS).optional(),
  birthday: z.union([birthdaySchema, z.literal("").transform(() => null)]).nullable().optional(),
  address: optionalText(300),
  source: optionalText(60),
  referredByClientId: uuid("client").nullable().optional(),
  notes: optionalText(2000),
  preferredStaffId: uuid("staff member").nullable().optional(),
  locale: localeSchema.nullable().optional(),
  optInMarketing: z.boolean().optional(),
  optInWhatsapp: z.boolean().optional(),
  optInSms: z.boolean().optional(),
  optInEmail: z.boolean().optional(),
  tagIds: z.array(uuid("tag")).max(50, "At most 50 tags").optional(),
});
export const clientUpdateSchema = clientCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ClientCreate = z.infer<typeof clientCreateSchema>;
export type ClientUpdate = z.infer<typeof clientUpdateSchema>;

/* ---------------- list filters (also what a saved segment stores) ---------------- */

const csvIds = z
  .union([z.array(z.string()), z.string()])
  .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.string().uuid("Not a valid id")).max(50));
const num = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const money = z.coerce.number().min(0).max(100_000_000);

/** Who to show: every condition must hold. Stored as a segment's filter, so only add optional keys. */
export const clientFilterSchema = z
  .object({
    q: z.string().trim().max(100).optional(),
    tagIds: csvIds.optional(),
    gender: z.enum(GENDERS).optional(),
    preferredStaffId: z.string().uuid().optional(),
    optIn: z.enum(OPT_IN_CHANNELS).optional(),
    birthdayMonth: num(1, 12).optional(),
    minVisits: num(0, 100_000).optional(),
    maxVisits: num(0, 100_000).optional(),
    minSpent: money.optional(),
    /** Seen within / not seen for this many days ("lapsed 60 days" = notSeenDays 60). Never-seen clients count as not seen. */
    seenWithinDays: num(1, 3650).optional(),
    notSeenDays: num(1, 3650).optional(),
    createdFrom: dateSchema.optional(),
    createdTo: dateSchema.optional(),
  })
  .superRefine((f, ctx) => {
    if (f.minVisits !== undefined && f.maxVisits !== undefined && f.maxVisits < f.minVisits)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["maxVisits"], message: "Less than the minimum" });
    if (f.createdFrom && f.createdTo && f.createdTo < f.createdFrom) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["createdTo"], message: "Ends before it starts" });
  });
export type ClientFilter = z.infer<typeof clientFilterSchema>;

export const CLIENT_SORTS = ["name", "createdAt", "lastVisitAt", "totalSpent", "visitsCount"] as const;
export const clientListQuerySchema = z.intersection(
  clientFilterSchema,
  z.object({
    sort: z.enum(CLIENT_SORTS).default("name"),
    dir: z.enum(["asc", "desc"]).optional(),
    /** A saved segment's filter, combined with any filter given here. */
    segmentId: z.string().uuid().optional(),
    page: num(1, 100_000).default(1),
    limit: num(1, 100).default(50),
  }),
);
export type ClientListQuery = z.infer<typeof clientListQuerySchema>;

/* ---------------- tags and notes ---------------- */

export const tagCreateSchema = z.object({
  name: name(40),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #7c5cff").transform((c) => c.toLowerCase()).nullable().optional(),
});
export const tagUpdateSchema = tagCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type TagCreate = z.infer<typeof tagCreateSchema>;
export type TagUpdate = z.infer<typeof tagUpdateSchema>;

export const clientNoteCreateSchema = z.object({
  body: z.string().trim().min(1, "Required").max(5000, "At most 5000 characters"),
  kind: z.enum(NOTE_KINDS).optional(),
  isPinned: z.boolean().optional(),
});
export const clientNoteUpdateSchema = clientNoteCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ClientNoteCreate = z.infer<typeof clientNoteCreateSchema>;
export type ClientNoteUpdate = z.infer<typeof clientNoteUpdateSchema>;

/* ---------------- saved segments and bulk actions ---------------- */

export const segmentCreateSchema = z.object({ name: name(80), filter: clientFilterSchema });
export const segmentUpdateSchema = segmentCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type SegmentCreate = z.infer<typeof segmentCreateSchema>;
export type SegmentUpdate = z.infer<typeof segmentUpdateSchema>;

export const BULK_ACTIONS = ["tag", "untag", "delete", "optOut"] as const;
export const BULK_MAX_IDS = 1000;
/**
 * One action on many clients: the ticked ones (`ids`), or everyone matching a filter ("select all 2,340"). With a
 * filter the caller says how many it expects, so a list that changed in between never surprises them.
 */
export const clientBulkSchema = z
  .object({
    action: z.enum(BULK_ACTIONS),
    ids: z.array(uuid("client")).min(1, "Pick at least one client").max(BULK_MAX_IDS, `At most ${BULK_MAX_IDS} at once; use a filter for more`).optional(),
    filter: clientFilterSchema.optional(),
    expectedCount: z.number().int().min(0).optional(),
    tagId: uuid("tag").optional(),
    channel: z.enum(OPT_IN_CHANNELS).optional(),
  })
  .superRefine((b, ctx) => {
    if (!!b.ids === !!b.filter) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ids"], message: "Give either the clients or a filter" });
    if (b.filter && !b.ids && b.expectedCount === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["expectedCount"], message: "Required with a filter" });
    if ((b.action === "tag" || b.action === "untag") && !b.tagId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tagId"], message: "Pick a tag" });
    if (b.action === "optOut" && !b.channel) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["channel"], message: "Pick a channel" });
  });
export type ClientBulk = z.infer<typeof clientBulkSchema>;

/* ---------------- duplicates and merge ---------------- */

export const MERGE_MAX = 10;
/**
 * Merge clients into one: `keepId` stays, the others' history (appointments, sales, notes, files, tags, messages, …)
 * moves to it, their blank-on-the-kept-record details fill in, and they are removed.
 */
export const clientMergeSchema = z
  .object({
    keepId: uuid("client"),
    mergeIds: z.array(uuid("client")).min(1, "Pick at least one client to merge").max(MERGE_MAX, `At most ${MERGE_MAX} at once`),
  })
  .superRefine((m, ctx) => {
    if (m.mergeIds.includes(m.keepId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mergeIds"], message: "Can't merge a client into itself" });
    if (new Set(m.mergeIds).size !== m.mergeIds.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mergeIds"], message: "Listed twice" });
  });
export type ClientMerge = z.infer<typeof clientMergeSchema>;

/* ---------------- timeline ---------------- */

export const TIMELINE_TYPES = ["created", "note", "file", "appointment", "sale", "review", "call", "consent", "message"] as const;
export type TimelineType = (typeof TIMELINE_TYPES)[number];
export const timelineQuerySchema = z.object({
  /** Only these kinds of events (comma list). */
  types: z
    .union([z.array(z.string()), z.string()])
    .transform((v) => (Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(z.enum(TIMELINE_TYPES)).min(1))
    .optional(),
  /** The `next` value from the previous page. */
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type TimelineQuery = z.infer<typeof timelineQuerySchema>;

/* ---------------- import ---------------- */

/** Where a client list came from. Only changes the hints shown and the client's "source"; columns are read the same way. */
export const IMPORT_SOURCES = ["fresha", "vagaro", "booksy", "mindbody", "square", "generic"] as const;
/** What a column can hold. address, notes and tags may come from several columns (joined); the rest from one. */
export const IMPORT_FIELDS = ["firstName", "lastName", "fullName", "phone", "email", "gender", "birthday", "address", "notes", "tags", "source", "optInMarketing"] as const;
export const IMPORT_MULTI_FIELDS = ["address", "notes", "tags"] as const;
/** How to read a date like 03/04/1990: day first, month first, or year first. */
export const DATE_ORDERS = ["dmy", "mdy", "ymd"] as const;
/** A row whose phone already belongs to a client: leave that client alone, or fill in only what they're missing. */
export const IMPORT_ON_EXISTING = ["skip", "fill"] as const;
export const IMPORT_MAX_ROWS = 50_000;
export const IMPORT_MAX_COLUMNS = 200;

export type ImportField = (typeof IMPORT_FIELDS)[number];

/** Sent with the file when starting an import: one entry per column of the file (null = ignore that column). */
export const clientImportSchema = z
  .object({
    source: z.enum(IMPORT_SOURCES).default("generic"),
    columns: z.array(z.enum(IMPORT_FIELDS).nullable()).min(1, "The file has no columns").max(IMPORT_MAX_COLUMNS),
    dateOrder: z.enum(DATE_ORDERS).default("dmy"),
    onExisting: z.enum(IMPORT_ON_EXISTING).default("skip"),
  })
  .superRefine((v, ctx) => {
    const used = new Map<string, number>();
    v.columns.forEach((f, i) => {
      if (!f) return;
      if (used.has(f) && !(IMPORT_MULTI_FIELDS as readonly string[]).includes(f))
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["columns", i], message: "Another column already holds this" });
      used.set(f, i);
    });
    if (!used.has("firstName") && !used.has("fullName")) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["columns"], message: "Pick the column with the client's name" });
  });
export type ClientImport = z.infer<typeof clientImportSchema>;

/* ---------------- export ---------------- */

export const CLIENT_EXPORT_FORMATS = ["csv", "xlsx", "json"] as const;
export const EXPORT_MAX_IDS = 50_000;

/** Who to export: ticked clients, or everyone matching a filter and/or saved segment; nothing given = every client. */
export const clientExportSchema = z
  .object({
    format: z.enum(CLIENT_EXPORT_FORMATS),
    ids: z.array(uuid("client")).min(1, "Pick at least one client").max(EXPORT_MAX_IDS).optional(),
    filter: clientFilterSchema.optional(),
    segmentId: uuid("segment").optional(),
  })
  .superRefine((v, ctx) => {
    if (v.ids && (v.filter || v.segmentId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ids"], message: "Give either the clients or a filter" });
  });
export type ClientExport = z.infer<typeof clientExportSchema>;

/* ---------------- consent forms ---------------- */

export const CONSENT_BODY_MAX = 20_000;
/** A drawn signature as a PNG data URL; about 500 KB of image at most. */
export const SIGNATURE_MAX_CHARS = 700_000;

/** The form's text is typed as plain text (blank line = new paragraph); it is stored as escaped HTML. */
export const consentFormCreateSchema = z.object({
  name: name(120),
  body: z.string().trim().min(1, "Required").max(CONSENT_BODY_MAX, `At most ${CONSENT_BODY_MAX} characters`),
  isActive: z.boolean().optional(),
});
export const consentFormUpdateSchema = consentFormCreateSchema.partial().refine((v) => Object.keys(v).length > 0, "Nothing to change");
export type ConsentFormCreate = z.infer<typeof consentFormCreateSchema>;
export type ConsentFormUpdate = z.infer<typeof consentFormUpdateSchema>;

export const consentSignSchema = z.object({
  formId: uuid("form"),
  signature: z
    .string()
    .max(SIGNATURE_MAX_CHARS, "The signature image is too large")
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/, "Sign in the box"),
});
export type ConsentSign = z.infer<typeof consentSignSchema>;

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const UNESC: Record<string, string> = Object.fromEntries(Object.entries(ESC).map(([k, v]) => [v, k]));

/** Plain text → safe HTML: everything escaped, paragraphs on blank lines, line breaks kept. */
export function consentTextToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .map((p) => `<p>${p.trim().replace(/[&<>"']/g, (c) => ESC[c]!).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** The reverse of consentTextToHtml, for editing. */
export function consentHtmlToText(html: string): string {
  return html
    .replace(/^<p>|<\/p>$/g, "")
    .split("</p><p>")
    .map((p) => p.replace(/<br>/g, "\n").replace(/&(amp|lt|gt|quot|#39);/g, (e) => UNESC[e]!))
    .join("\n\n");
}

/* ---------------- household: family members on one phone number (Phase 17, acceptance #24) ---------------- */

/**
 * POST /clients/:id/household: another person on this client's number (a child, a partner). A number belongs to one
 * client per salon, so the new profile has none of its own: it shares the household's number (the holder's).
 */
export const householdMemberCreateSchema = z.object({
  firstName: name(80),
  lastName: optionalText(80),
  birthday: z.union([birthdaySchema, z.literal("").transform(() => null)]).nullable().optional(),
  locale: localeSchema.nullable().optional(),
});
export type HouseholdMemberCreate = z.infer<typeof householdMemberCreateSchema>;

/** One person in a household, as GET /clients/:id/household lists them. */
export interface HouseholdMember {
  id: string;
  name: string;
  firstName: string;
  lastName: string | null;
  /** The number's holder: the one profile with the phone. */
  holdsNumber: boolean;
}
export interface HouseholdView {
  /** The number they share (the holder's); null when the household has no holder with a number. */
  phone: string | null;
  /** Everyone on the number, the holder first; just this client when they're alone. */
  members: HouseholdMember[];
}
