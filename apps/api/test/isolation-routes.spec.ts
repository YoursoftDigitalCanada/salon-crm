// Phase 17 tenant-isolation suite, API routes (PLAN.md Phase 17 "full tenant-isolation suite"; SECURITY.md).
// Every route the API registers is read from Nest's own route metadata (test/routes.ts), so a new route is covered
// without being listed. Two salons, A and B, each get a row in every tenant table (isolation-support.ts). Then, signed
// in as A's owner (every permission, every module on):
// 1. every route that takes an id is called with B's real ids (and, for nested routes, A's own parent with B's child),
//    with a valid body (made from the route's own zod schema; zod-sample.ts) carrying B's ids: the answer must be 404 or
//    403 (a 400 could be the body, not the salon), unless the route is on an explicit list below with its reason; and
//    it must carry none of B's ids or text;
// 2. every GET route with ids is called with A's own ids (nested lists under A's parents): nothing of B comes back;
// 3. every GET list is called with B's ids in the usual filters (?clientId=…); the answer must carry none of B's data;
// 4. creates (appointments, sales, waitlist, client notes, gift cards, packages, and every other POST with id fields)
//    are called with B's ids in the body: refused, while the same body with A's ids is accepted;
// 5. afterwards every row of B is exactly as it was, and no row of A points at a row of B;
// 6. last, the same bodies with A's ids on A's routes: A's own calls (the bodies are valid; the routes work).
// Phase 17 review (finding 5) made 1, 2, 4 and 6 stricter or new.
// Public routes keyed by a salon's slug are public by design (B's booking page is B's to show) and are left out; so are
// /dev/* routes (404 in production and outside fake/capture modes).
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { at, nextWeekday, salonIn } from "./booking-fixtures";
import { fillTenant, fingerprint, tenantIds, tenantTables } from "./isolation-support";
import { nestRoutes, type NestRoute } from "./routes";
import { call, freshIp, type Harness, openHarness, register } from "./support";
import { validBody } from "./zod-sample";
import { FEATURE_FLAG_KEYS } from "@salon/shared";

let h: Harness;
beforeAll(async () => {
  // No background knowledge-base rebuild during the sweep (it would change B's rows by B's own setup, not the sweep).
  h = await openHarness({ KNOWLEDGE_SYNC_DELAY_MS: "600000" });
}, 120_000);
afterAll(() => h.close());

/**
 * Which table a route's id belongs to: by the path segment before it (the one before that for nested routes that
 * reuse a word). Every id-taking route must resolve here, so a new route fails this suite until it is mapped.
 */
const BY_SEGMENT: Record<string, string> = {
  agents: "agents",
  appointments: "appointments",
  branches: "branches",
  calls: "calls",
  campaigns: "campaigns",
  "chat/channels": "chat_channels",
  "channels/messages": "chat_messages",
  "channels/members": "users",
  channels: "channel_accounts",
  classes: "class_sessions",
  "classes/attendees": "class_attendees",
  clients: "clients",
  "clients/files": "client_files",
  "clients/notes": "client_notes",
  "clients/household": "clients",
  "clients/tags": "tags",
  "clients/exports": "export_jobs",
  "clients/imports": "import_jobs",
  "tenant/exports": "export_jobs",
  closures: "closures",
  "consent-forms": "consent_forms",
  coupons: "coupons",
  "gift-cards": "gift_cards",
  inbox: "conversations",
  "inbox/messages": "messages",
  "inbox/quick-replies": "quick_replies",
  "inventory/categories": "product_categories",
  "inventory/products": "products",
  "inventory/purchase-orders": "purchase_orders",
  "inventory/stocktakes": "stocktakes",
  "inventory/suppliers": "suppliers",
  invitations: "invitations",
  "kb/faqs": "faq_entries",
  "kb/notes": "knowledge_notes",
  "kb/uploads": "knowledge_uploads",
  "lead-stages": "lead_stages",
  leads: "leads",
  "me/tenants": "tenants",
  members: "memberships",
  "membership-plans": "membership_plans",
  "messaging/log": "notification_log",
  "messaging/templates": "message_templates",
  packages: "packages",
  "phone-numbers": "phone_numbers",
  "register-sessions": "register_sessions",
  resources: "resources",
  reviews: "reviews",
  sales: "sales",
  segments: "segments",
  "service-categories": "service_categories",
  services: "services",
  staff: "staff",
  "staff/time-off": "staff_time_off",
  tags: "tags",
  tasks: "tasks",
  "tax-rates": "tax_rates",
  waitlist: "waitlist",
  "walk-ins": "walk_in_queue",
  "whatsapp/templates": "wa_templates",
  workflows: "workflows",
  "billing/invoices": "platform_invoices",
  "auth/sessions": "refresh_tokens",
  announcements: "announcements",
  "admin/announcements": "announcements",
  "admin/impersonations": "impersonation_sessions",
  "admin/plans": "plans",
  "admin/tenants": "tenants",
  "client-files": "client_files",
  "consent-signatures": "consent_signatures",
  "call-recordings": "call_recordings",
  "hooks/sms": "tenants",
  "hooks/telegram": "tenants",
  "hooks/viber": "tenants",
  webhooks: "tenants",
  "hooks/whatsapp/flow": "tenants",
  "hooks/whatsapp-twilio": "tenants",
  "hooks/whatsapp/salon": "tenants",
};
/** Params that are not row ids: what to send instead (B's where it can be B's). */
const NOT_IDS: Record<string, (b: World) => string> = {
  action: () => "cancel",
  event: () => "status",
  provider: () => "stripe",
  channel: () => "telegram",
  code: (b) => b.giftCode,
  token: () => "x".repeat(43),
  file: (b) => `${b.tenantId}.ics`,
  ref: (b) => b.ref ?? "ZZZZZZ",
  slug: (b) => b.slug,
};
/**
 * Answers that are 2xx by design whatever the id: the campaign open pixel is always a GIF and a click always goes on to
 * the booking site (an unknown or foreign token is simply not counted; campaigns.service.ts), so a mail client never
 * shows a broken image or an error page. Nothing of any salon is in either answer (checked below all the same).
 */
const ALWAYS_OK = new Set(["GET /api/v1/public/campaigns/:token/click", "GET /api/v1/public/campaigns/:token/open.gif"]);
/** Platform-wide (not salon) tables: no salon rows to fill (they no longer excuse a 2xx in the sweep; review finding 5a). */
const PLATFORM = new Set(["users", "tenants", "announcements", "plans", "impersonation_sessions", "refresh_tokens", "platform_invoices"]);

interface World {
  tenantId: string;
  slug: string;
  token: string;
  userId: string;
  /** The owner's live session (refresh-token family): DELETE /auth/sessions/:id takes it. */
  sessionId: string;
  /** A gift card's code (GET /gift-cards/:code, a gift-card payment's reference). */
  giftCode: string;
  ref?: string;
  ids: Map<string, string[]>;
  all: Set<string>;
}

function tableFor(route: NestRoute, param: string): string | null {
  const segs = route.path.replace(/^\/api\/v1\//, "").split("/");
  const i = segs.indexOf(`:${param}`);
  const words = segs.slice(0, i).filter((s) => !s.startsWith(":"));
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    const key = words.slice(-n).join("/");
    if (BY_SEGMENT[key]) return BY_SEGMENT[key]!;
  }
  // /clients/:id/files/:fileId: the two words before, skipping the parent id
  const prev = segs[i - 1];
  const grand = segs.slice(0, i - 1).filter((s) => !s.startsWith(":")).pop();
  if (grand && prev && BY_SEGMENT[`${grand}/${prev}`]) return BY_SEGMENT[`${grand}/${prev}`]!;
  return null;
}

function idFor(w: World, table: string): string {
  if (table === "tenants") return w.tenantId;
  if (table === "users") return w.userId;
  if (table === "refresh_tokens") return w.sessionId;
  return w.ids.get(table)?.[0] ?? randomUUID();
}

const urlWith = (route: NestRoute, values: Record<string, string>) => route.path.replace(/^\/api\/v1/, "").replace(/:([A-Za-z0-9_]+)/g, (_, p: string) => encodeURIComponent(values[p]!));

/** B's ids and text in an answer, other than the ones we sent. */
function leaks(body: unknown, b: World, sent: string[]): string[] {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  const found = [...b.all].filter((id) => !sent.includes(id) && text.includes(id));
  if (text.includes("isoB-")) found.push("isoB text");
  return found;
}

/** HTTP error code of an answer, for the diagnostics. */
const code = (b: unknown): string => (b && typeof b === "object" ? ((b as { error?: { code?: string } }).error?.code ?? "") : "");

/**
 * The body a route is called with: made from its own zod schema with every id field one of `w`'s rows (zod-sample.ts),
 * so the same body with A's ids is valid and a refusal of B's can't be a validation error. Routes without a schema get
 * B's ids in the usual fields (a handler that reads one from the raw body is tried as well).
 */
function bodyFor(r: NestRoute, w: World): unknown {
  if (r.method === "GET" || r.method === "DELETE") return undefined;
  const own = BODIES[`${r.method} ${r.path}`];
  if (own) return own(w);
  if (r.bodySchema) return validBody(r.bodySchema, { src: w, path: r.path, marker: "probe" }).body;
  return { clientId: idFor(w, "clients"), staffId: idFor(w, "staff"), serviceId: idFor(w, "services"), serviceIds: [idFor(w, "services")], branchId: idFor(w, "branches"), appointmentId: idFor(w, "appointments"), productId: idFor(w, "products"), saleId: idFor(w, "sales") };
}

/** A real (blank, greyscale) PNG of the given size: copied from consent.spec.ts (a signature is at least 50×20). */
function png(w: number, hgt: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(hgt, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((w + 1) * hgt, 255);
  for (let y = 0; y < hgt; y++) raw[y * (w + 1)] = 0; // filter byte per row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Bodies the sampler can't make (a refinement over the whole body), by hand; each is checked against its schema below. */
const BODIES: Record<string, (w: World) => unknown> = {
  // One change at a time (inbox.ts conversationUpdateSchema).
  "PATCH /api/v1/inbox/:id": (w) => ({ clientId: idFor(w, "clients") }),
  // All seven days, each once (onboarding.ts onboardingHoursSchema).
  // At least one flag (admin.ts adminFlagsSchema).
  "PATCH /api/v1/admin/tenants/:id/flags": () => ({ flags: { [FEATURE_FLAG_KEYS[0]]: true } }),
  // A real (1×1) PNG: the server reads the image (consent.spec.ts draws bigger ones).
  "POST /api/v1/clients/:id/consents": (w) => ({ formId: idFor(w, "consent_forms"), signature: `data:image/png;base64,${png(60, 30).toString("base64")}` }),
  "PUT /api/v1/branches/:id/hours": () => ({ days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, isClosed: false, openTime: "09:00", closeTime: "18:00" })) }),
};

/** Routes whose body can't be made here, with the reason; they are on ALLOW for the status they give instead. */
const NO_VALID_BODY: Record<string, string> = {
  // No id in the path or the body: the browser's own subscription (a real push service URL and its keys) for the caller.
  "POST /api/v1/push/subscribe": "a browser push subscription (a real push service and keys); nothing of any salon in it",
  // Multipart upload, not JSON (the file and its kind); refused as 400 "Send the file as an upload" before any read.
  "POST /api/v1/clients/:id/files": "a multipart upload, not a JSON body",
  // Phase 18C: Meta's ids, an app secret and a System User token, in formats the sampler can't make; no id of any salon
  // in the path or the body (it connects the caller's own salon only). whatsapp-own-app.spec.ts covers it.
  "POST /api/v1/whatsapp/own-app": "Meta app and account ids, an app secret and a token; nothing of any salon in it",
};

/** The query a route is called with, from its own zod schema (ids from `w`): a missing required field would be a 400. */
function queryFor(r: NestRoute, w: World): string {
  if (!r.querySchema) return "";
  const { body } = validBody(r.querySchema, { src: w, path: r.path, marker: "probe" });
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) if (v !== null && typeof v !== "object") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Every uuid in a body. */
const idsIn = (body: unknown): string[] => (body === undefined ? [] : JSON.stringify(body).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []);

/**
 * Routes that can't answer 404/403 to another salon's id, with the reason. Everything else must: a 400 could be the
 * body (review finding 5c), a 2xx is a leak, a 5xx is a bug. Keys are "METHOD path"; values the statuses allowed.
 */
const UNSIGNED = "a provider webhook: the unsigned call is refused by the signature check (keyed by the salon in the path) before any read";
const ALLOW: Record<string, { status: number[]; why: string; mixedOnly?: boolean }> = {
  "POST /api/v1/hooks/sms/:tenantId": { status: [401], why: UNSIGNED },
  "POST /api/v1/hooks/telegram/:tenantId": { status: [401], why: UNSIGNED },
  "POST /api/v1/hooks/viber/:tenantId": { status: [401], why: UNSIGNED },
  // Meta's WhatsApp Flows protocol: 432 = "request signature authentication fails" (wa-flow.service.ts).
  "POST /api/v1/hooks/whatsapp/flow/:tenant": { status: [432], why: UNSIGNED },
  // Phase 18E: Twilio's WhatsApp calls, signed with the salon's own auth token (as hooks/sms).
  "POST /api/v1/hooks/whatsapp-twilio/:tenantId": { status: [401], why: UNSIGNED },
  // Phase 18C: a salon's own Meta app's webhook. Unsigned (or without that salon's verify token) is 401, alike for any
  // salon in the path, before anything of the salon is answered.
  "POST /api/v1/hooks/whatsapp/salon/:tenantId": { status: [401], why: UNSIGNED },
  "GET /api/v1/hooks/whatsapp/salon/:tenantId": { status: [401], why: "Meta's webhook handshake: refused without that salon's own verify token, as for an unknown salon" },
  "POST /api/v1/clients/:id/files": { status: [400], why: "a multipart upload: a JSON call is refused before the client is read (NO_VALID_BODY); client-files.spec.ts covers B's client with a real upload" },
  // :channel is a kind (telegram, viber, sms), not a row: the salon is always the caller's own, so there is no B id to
  // send; a valid body would call the provider for real (Telegram getMe), which this test server can't.
  "PUT /api/v1/channels/:channel": { status: [400], why: "no id: the route acts on the caller's own salon only" },
  // A's own channel with B's user: A's synthetic channel is a direct chat, which has no members to change (B-only: 404).
  "DELETE /api/v1/chat/channels/:id/members/:userId": { status: [400], why: "A's own direct chat, which has no members to change", mixedOnly: true },
};

/** A's call with B's ids was refused the way it must be. */
function refused(r: NestRoute, res: { status: number; body: unknown }, mixed = false): boolean {
  const key = `${r.method} ${r.path}`;
  if (ALWAYS_OK.has(key)) return true;
  if (res.status === 404 || res.status === 403) return true;
  // 503 = a provider this test server has no keys for (Google, the voice service): refused before any lookup.
  if (res.status === 503) return true;
  const allow = ALLOW[key];
  if (!allow || (allow.mixedOnly && !mixed)) return false;
  return allow.status.includes(res.status);
}

/**
 * A create refused because of the very field that held B's id: 400/422 naming that field "not found" (or "not in your
 * team"). The body is valid (its schema accepts it), so this is the salon's answer to B's row, not the body's shape.
 */
function refusedForTheId(res: { status: number; body: unknown }, body: unknown, b: World): boolean {
  if (res.status !== 400 && res.status !== 422) return false;
  const err = (res.body as { error?: { message?: string; fields?: Record<string, string[]> } })?.error;
  if (!err?.fields || !/not found|isn't in your|not in your/i.test(err.message ?? "")) return false;
  const flat = JSON.stringify(body);
  return Object.keys(err.fields).some((k) => {
    const field = k.split(".").pop()!;
    const m = flat.match(new RegExp(`"${field}":(\\[[^\\]]*\\]|"[^"]*")`));
    return !!m && [...b.all].some((id) => m[1]!.includes(id));
  });
}

/** POST /sales/sync answers 200 with a result per offline sale: refused means every one failed as not found. */
function syncRefusedEach(r: NestRoute, res: { status: number; body: unknown }): boolean {
  if (r.path !== "/api/v1/sales/sync" || res.status !== 200) return false;
  const results = (res.body as { results?: Array<{ status: string; error?: { code?: string } }> }).results ?? [];
  return results.length > 0 && results.every((x) => x.status === "failed" && x.error?.code === "NOT_FOUND");
}

/**
 * A's own create can still meet a scheduling answer (the synthetic salon has no shifts or skills): 409 SLOT_TAKEN or
 * STAFF_CANNOT_DO come only after A's client, staff and service were read in A's salon, so the body reached them.
 */
const SCHEDULING = new Set(["SLOT_TAKEN", "STAFF_CANNOT_DO"]);

/** Rows of A (any tenant table) that name a row of B. */
async function crossRefs(a: World, b: World, tables: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const t of tables) {
    const rows = (await h.owner.query<{ j: string }>(`SELECT row_to_json(x)::text AS j FROM "${t}" x WHERE tenant_id = $1`, [a.tenantId])).rows;
    for (const { j } of rows) {
      const hit = [...b.all].find((id) => j.includes(id));
      if (hit) out.push(`${t}: ${hit}`);
    }
  }
  return out;
}

async function world(marker: string): Promise<World> {
  const r = await register(h);
  expect(r.status).toBe(201);
  const tenantId = r.body.tenant.id as string;
  const userId = r.body.user.id as string;
  const synth = await fillTenant(h.owner, tenantId, marker);
  if (Object.keys(synth.missing).length) console.warn(`isolation ${marker}: not filled: ${JSON.stringify(synth.missing)}`);
  const { byTable, all } = await tenantIds(h.owner, tenantId, synth.filled);
  const slug = (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [tenantId])).rows[0].slug as string;
  const ref = (await h.owner.query("SELECT ref_code FROM appointments WHERE tenant_id = $1 AND ref_code IS NOT NULL LIMIT 1", [tenantId])).rows[0]?.ref_code as string | undefined;
  const sessionId = (await h.owner.query("SELECT family_id::text AS f FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1", [userId])).rows[0].f as string;
  all.add(sessionId);
  const giftCode = (await h.owner.query("SELECT code::text AS c FROM gift_cards WHERE tenant_id = $1 LIMIT 1", [tenantId])).rows[0].c as string;
  return { tenantId, slug, token: r.token, userId, sessionId, giftCode, ref, ids: byTable, all };
}

describe("tenant isolation: every API route, salon A's owner with salon B's ids", () => {
  let A: World;
  let B: World;
  let routes: NestRoute[];
  const tables: string[] = [];

  beforeAll(async () => {
    A = await world("isoA");
    B = await world("isoB");
    tables.push(...(await tenantTables(h.owner)));
    routes = nestRoutes(h.app).filter((r) => !r.path.startsWith("/api/v1/dev/"));
  }, 120_000);

  it("every tenant table has rows of both salons (so the ids tried are real)", async () => {
    const missing = tables.filter((t) => !A.ids.has(t) && !B.ids.has(t));
    // Tables without an id column (keyed by tenant_id alone) are not addressed by id in any route.
    const withId = new Set((await h.owner.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.columns WHERE table_schema='public' AND column_name='id' AND data_type='uuid'`)).rows.map((r) => r.t));
    const unfilled = missing.filter((t) => withId.has(t));
    // Reported, not failed: a table no route reads by id may refuse a made-up row (its CHECKs); mapped tables are checked below.
    if (unfilled.length) console.warn(`isolation: tables without rows: ${unfilled.join(", ")}`);
    const mapped = new Set(Object.values(BY_SEGMENT));
    expect(unfilled.filter((t) => mapped.has(t) && !PLATFORM.has(t))).toEqual([]);
  });

  it("every route that takes an id is mapped to the table it reads (a new route fails here until it is)", () => {
    const unmapped = routes
      .filter((r) => !(r.isPublic && r.params.includes("slug")))
      .flatMap((r) => r.params.filter((p) => !NOT_IDS[p] && !tableFor(r, p)).map((p) => `${r.method} ${r.path} (:${p})`));
    expect(unmapped).toEqual([]);
  });

  it("every probed route gets a body and query that its own schema accepts (else it is on NO_VALID_BODY with the reason)", () => {
    const bad: string[] = [];
    for (const r of routes.filter((x) => x.params.length > 0 || x.method === "POST")) {
      const key = `${r.method} ${r.path}`;
      if (NO_VALID_BODY[key]) continue;
      const body = bodyFor(r, A);
      if (r.bodySchema && body !== undefined) {
        const p = r.bodySchema.safeParse(body);
        if (!p.success) bad.push(`${key}: body ${JSON.stringify(p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`))}`);
      }
      if (r.querySchema && !validBody(r.querySchema, { src: A, path: r.path, marker: "probe" }).ok) bad.push(`${key}: query`);
    }
    expect(bad).toEqual([]);
  });

  it("refuses every id of another salon, on every route, with a valid body, and gives nothing of it away; B's rows are untouched", async () => {
    const before = await fingerprint(h.owner, B.tenantId, tables);
    const failures: string[] = [];
    const seen: string[] = [];
    let probes = 0;
    const byRoute = routes.filter((r) => r.params.length > 0 && !(r.isPublic && r.params.includes("slug")));
    for (const r of byRoute) {
      const key = `${r.method} ${r.path}`;
      const valuesB: Record<string, string> = {};
      const valuesMixed: Record<string, string> = {};
      r.params.forEach((p, i) => {
        const t = tableFor(r, p);
        const b = NOT_IDS[p] ? NOT_IDS[p]!(B) : idFor(B, t!);
        valuesB[p] = b;
        // Nested: A's own parent, B's child (the classic IDOR shape).
        valuesMixed[p] = i < r.params.length - 1 && !NOT_IDS[p] ? idFor(A, t!) : b;
      });
      // The mixed shape only when a later param is itself a row id (not /appointments/:id/:action).
      const nestedIds = r.params.filter((p) => !NOT_IDS[p]).length > 1;
      const variants = nestedIds ? [valuesB, valuesMixed] : [valuesB];
      const body = bodyFor(r, B);
      for (const values of variants) {
        const url = urlWith(r, values) + queryFor(r, B);
        const sent = [...Object.values(values), ...idsIn(url)];
        const res = await call(h, r.method, url, { token: A.token, body, ip: freshIp(), origin: null });
        probes++;
        seen.push(`${key} → ${res.status} ${code(res.body)}`);
        const leaked = leaks(res.body, B, [...sent, ...idsIn(body)]);
        if (!refused(r, res, values === valuesMixed)) failures.push(`${key} [${url}] → ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
        if (leaked.length) failures.push(`${key} [${url}] leaked ${leaked.slice(0, 3).join(", ")}`);
      }
    }
    // ISO_DIAG=<file>: every probe's answer, for reading the sweep by hand.
    if (process.env.ISO_DIAG) writeFileSync(process.env.ISO_DIAG, seen.join("\n"));
    expect(probes).toBeGreaterThan(200);
    expect(failures).toEqual([]);
    expect(await fingerprint(h.owner, B.tenantId, tables)).toEqual(before);
  }, 600_000);

  it("GET routes called with A's own ids (nested lists under A's parents) answer nothing of B", async () => {
    const failures: string[] = [];
    let probes = 0;
    const gets = routes.filter((x) => x.method === "GET" && x.params.length > 0 && !(x.isPublic && x.params.includes("slug")));
    for (const g of gets) {
      const values = Object.fromEntries(g.params.map((p) => [p, NOT_IDS[p] ? NOT_IDS[p]!(A) : idFor(A, tableFor(g, p)!)]));
      const res = await call(h, "GET", urlWith(g, values), { token: A.token, ip: freshIp(), origin: null });
      probes++;
      if (res.status >= 500 && res.status !== 503) failures.push(`GET ${g.path} → ${res.status}`);
      const leaked = leaks(res.body, B, []);
      if (leaked.length) failures.push(`GET ${g.path} leaked ${leaked.slice(0, 3).join(", ")}`);
    }
    expect(probes).toBeGreaterThan(50);
    expect(failures).toEqual([]);
  }, 300_000);

  it("creates with another salon's ids in the body (appointments, sales, waitlist, client notes, gift cards, packages, …) are refused; no row of A points at B", async () => {
    const before = await fingerprint(h.owner, B.tenantId, tables);
    const failures: string[] = [];
    const route = (method: string, path: string) => {
      const r = routes.find((x) => x.method === method && x.path === `/api/v1${path}`);
      expect(r?.bodySchema ?? `${method} ${path} has no body schema`).toBeTruthy();
      return r!;
    };
    const appt = route("POST", "/appointments");
    const sale = route("POST", "/sales");
    const wait = route("POST", "/waitlist");
    const note = route("POST", "/clients/:id/notes");
    const pack = route("POST", "/packages");
    // A sale line of each kind that names a row, and a gift-card payment with B's card (pos.ts saleCreateSchema).
    const saleWith = (w: World, extra: Record<string, unknown>, item: Record<string, unknown> = {}) => ({
      items: [{ type: "service", refId: idFor(w, "services"), qty: 1, ...item }],
      ...extra,
    });
    const asB = [
      { what: "appointment for B's client, staff and service", r: appt, url: "/appointments", body: bodyFor(appt, B) },
      { what: "sale of B's service by B's stylist", r: sale, url: "/sales", body: saleWith(B, {}, { staffId: idFor(B, "staff") }) },
      { what: "sale to B's client", r: sale, url: "/sales", body: saleWith(A, { clientId: idFor(B, "clients") }) },
      { what: "sale checking out B's appointment", r: sale, url: "/sales", body: saleWith(A, { appointmentId: idFor(B, "appointments") }) },
      { what: "sale in B's branch", r: sale, url: "/sales", body: saleWith(A, { branchId: idFor(B, "branches") }) },
      { what: "sale of B's package", r: sale, url: "/sales", body: { clientId: idFor(A, "clients"), items: [{ type: "package", refId: idFor(B, "packages"), qty: 1 }] } },
      { what: "sale of B's membership plan", r: sale, url: "/sales", body: { clientId: idFor(A, "clients"), items: [{ type: "membership", refId: idFor(B, "membership_plans") }] } },
      { what: "service paid from B's client package", r: sale, url: "/sales", body: saleWith(A, { clientId: idFor(A, "clients") }, { clientPackageId: idFor(B, "client_packages") }) },
      { what: "sale paid with B's gift card", r: sale, url: "/sales", body: saleWith(A, { payments: [{ method: "gift_card", amount: "1.00", reference: B.giftCode }] }, { unitPrice: "10.00" }) },
      { what: "waitlist entry for B's client, service and stylist", r: wait, url: "/waitlist", body: bodyFor(wait, B) },
      { what: "note on B's client", r: note, url: `/clients/${idFor(B, "clients")}/notes`, body: bodyFor(note, B) },
      { what: "package of B's service", r: pack, url: "/packages", body: bodyFor(pack, B) },
    ];
    // Every other create (no row id in its path) whose valid body names one of B's rows.
    for (const r of routes.filter((x) => x.method === "POST" && x.bodySchema && !x.isPublic && x.params.length === 0 && ![appt, sale, wait, pack].includes(x)))
      if (idsIn(bodyFor(r, B)).some((id) => B.all.has(id))) asB.push({ what: "body ids", r, url: urlWith(r, {}), body: bodyFor(r, B) });
    for (const p of asB) {
      if (!p.r.bodySchema!.safeParse(p.body).success) failures.push(`${p.what}: the body is not valid (${JSON.stringify(p.body).slice(0, 120)})`);
      const res = await call(h, "POST", p.url, { token: A.token, body: p.body, ip: freshIp(), origin: null });
      if (!refused(p.r, res) && !refusedForTheId(res, p.body, B) && !syncRefusedEach(p.r, res)) failures.push(`${p.what}: POST ${p.url} → ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
      const leaked = leaks(res.body, B, [...idsIn(p.body), ...idsIn(p.url), B.giftCode]);
      if (leaked.length) failures.push(`${p.what}: leaked ${leaked.slice(0, 3).join(", ")}`);
    }
    expect(asB.length).toBeGreaterThan(15);
    // B's gift card by its code: not found for A.
    const card = await call(h, "GET", `/gift-cards/${encodeURIComponent(B.giftCode)}`, { token: A.token, ip: freshIp(), origin: null });
    expect(card.status).toBe(404);
    // The same creates with A's own rows are accepted (so the refusals above were about the salon, not the body).
    // The waitlist control uses a client of A made here: a client can wait for a service only once (409 ALREADY_WAITING),
    // and A's first client may already be waiting for A's first service (fillTenant's waitlist row, or an earlier call),
    // depending on which rows come first. A fresh client keeps the control about the salon, whatever ran before.
    const fresh = await call(h, "POST", "/clients", { token: A.token, body: { firstName: "isoA-waitlist", phone: `+9196${String(Date.now() % 100_000_000).padStart(8, "0")}` }, ip: freshIp(), origin: null });
    expect(fresh.status).toBe(201);
    const waitA = { ...(bodyFor(wait, A) as Record<string, unknown>), clientId: fresh.body.id as string };
    expect(wait.bodySchema!.safeParse(waitA).success).toBe(true);
    const asA = [
      { what: "appointment", url: "/appointments", body: bodyFor(appt, A) },
      { what: "sale", url: "/sales", body: saleWith(A, { clientId: idFor(A, "clients") }, { staffId: idFor(A, "staff") }) },
      { what: "waitlist", url: "/waitlist", body: waitA },
      { what: "note", url: `/clients/${idFor(A, "clients")}/notes`, body: bodyFor(note, A) },
      { what: "package", url: "/packages", body: bodyFor(pack, A) },
    ];
    for (const p of asA) {
      const res = await call(h, "POST", p.url, { token: A.token, body: p.body, ip: freshIp(), origin: null });
      if (res.status >= 300 && !(res.status === 409 && SCHEDULING.has(code(res.body)))) failures.push(`control ${p.what} with A's rows: POST ${p.url} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    }
    const mine = await call(h, "GET", `/gift-cards/${encodeURIComponent(A.giftCode)}`, { token: A.token, ip: freshIp(), origin: null });
    if (mine.status !== 200) failures.push(`control GET A's own gift card → ${mine.status}`);
    expect(failures).toEqual([]);
    expect(await fingerprint(h.owner, B.tenantId, tables)).toEqual(before);
    expect(await crossRefs(A, B, tables)).toEqual([]);
  }, 300_000);

  it("GET lists filtered by another salon's ids answer nothing of that salon", async () => {
    const q = new URLSearchParams({ clientId: idFor(B, "clients"), staffId: idFor(B, "staff"), serviceId: idFor(B, "services"), branchId: idFor(B, "branches"), appointmentId: idFor(B, "appointments"), productId: idFor(B, "products"), segmentId: idFor(B, "segments"), campaignId: idFor(B, "campaigns"), leadId: idFor(B, "leads"), callId: idFor(B, "calls"), conversationId: idFor(B, "conversations"), tagId: idFor(B, "tags"), tenantId: B.tenantId });
    const failures: string[] = [];
    let probes = 0;
    for (const r of routes.filter((x) => x.method === "GET" && x.params.length === 0 && !x.path.includes("/admin/") && !x.path.startsWith("/api/v1/public"))) {
      const res = await call(h, "GET", `${urlWith(r, {})}?${q}`, { token: A.token, ip: freshIp(), origin: null });
      probes++;
      if (res.status >= 500 && res.status !== 503) failures.push(`GET ${r.path} → ${res.status}`);
      const leaked = leaks(res.body, B, [...q.values()]);
      if (leaked.length) failures.push(`GET ${r.path} leaked ${leaked.slice(0, 3).join(", ")}`);
    }
    expect(probes).toBeGreaterThan(100);
    expect(failures).toEqual([]);
  }, 600_000);

  it("control: B's own token gets B's data from the same GET routes with the same ids (so the ids tried were live)", async () => {
    const c = idFor(B, "clients");
    const r = await call(h, "GET", `/clients/${c}`, { token: B.token, origin: null });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain(c);
    let answered = 0;
    const gets = routes.filter((x) => x.method === "GET" && x.params.length > 0 && !x.isPublic && x.params.every((p) => !NOT_IDS[p]));
    for (const g of gets) {
      const values = Object.fromEntries(g.params.map((p) => [p, idFor(B, tableFor(g, p)!)]));
      const res = await call(h, "GET", urlWith(g, values), { token: B.token, ip: freshIp(), origin: null });
      if (res.status === 200) answered++;
    }
    // Most of the id GETs answer their own salon (some need a row in a particular state, e.g. a finished export).
    expect(answered).toBeGreaterThan(gets.length / 2);
  }, 300_000);
  it("the chat-member allow-list item by hand: on A's own named channel, B's user is 404 and nothing changes; B's channel is 404", async () => {
    // ALLOW lets the mixed variant (A's synthetic channel, a direct chat, with B's user) answer 400: a direct chat has no
    // members to change, refused before the user is looked at. Here the same route on a channel that does have members.
    const ch = await call(h, "POST", "/chat/channels", { token: A.token, body: { kind: "channel", name: "iso members", memberIds: [] }, ip: freshIp(), origin: null });
    expect(ch.status).toBe(201);
    const before = await fingerprint(h.owner, B.tenantId, tables);
    const members = async () => (await h.owner.query("SELECT user_id FROM chat_members WHERE channel_id = $1 ORDER BY 1", [ch.body.id])).rows;
    const had = await members();
    const mixed = await call(h, "DELETE", `/chat/channels/${ch.body.id}/members/${B.userId}`, { token: A.token, ip: freshIp(), origin: null });
    expect([mixed.status, code(mixed.body)]).toEqual([404, "NOT_FOUND"]);
    expect(leaks(mixed.body, B, [B.userId])).toEqual([]);
    expect(await members()).toEqual(had);
    // B's own channel (the B-only variant of the sweep): 404 as well.
    const bOnly = await call(h, "DELETE", `/chat/channels/${idFor(B, "chat_channels")}/members/${B.userId}`, { token: A.token, ip: freshIp(), origin: null });
    expect(bOnly.status).toBe(404);
    expect(await fingerprint(h.owner, B.tenantId, tables)).toEqual(before);
  });

  it("last: the same calls with A's own ids and bodies reach A's rows (the bodies are valid; the routes work)", async () => {
    // DELETEs last (they take A's rows away); not A's own sign-in session; not the public, webhook or platform routes
    // (no A token there). The sweep's 404/403 for B are about the salon only if A's own call isn't refused the same way.
    const order = (r: NestRoute) => (r.method === "DELETE" ? 1 : 0);
    const mine = routes
      .filter((r) => r.params.length > 0 && !r.isPublic && !r.path.includes("/admin/") && !r.path.includes("/hooks/") && !r.path.includes("/auth/sessions"))
      .sort((x, y) => order(x) - order(y));
    const failures: string[] = [];
    let answered = 0;
    for (const r of mine) {
      const values = Object.fromEntries(r.params.map((p) => [p, NOT_IDS[p] ? NOT_IDS[p]!(A) : idFor(A, tableFor(r, p)!)]));
      const res = await call(h, r.method, urlWith(r, values) + queryFor(r, A), { token: A.token, body: bodyFor(r, A), ip: freshIp(), origin: null });
      if (res.status < 300) answered++;
      const err = (res.body as { error?: { code?: string; message?: string } })?.error;
      if (res.status >= 500 && res.status !== 503) failures.push(`${r.method} ${r.path} → ${res.status}`);
      // The schema's own refusal ("Some fields are invalid") would mean the body tried on B was not a valid one either.
      if (res.status === 400 && err?.message === "Some fields are invalid" && !NO_VALID_BODY[`${r.method} ${r.path}`])
        failures.push(`${r.method} ${r.path}: A's body refused by its schema ${JSON.stringify(res.body).slice(0, 200)}`);
    }
    expect(failures).toEqual([]);
    // Most of them answer A (some need a row in a particular state, a provider, or a real upload).
    expect(answered).toBeGreaterThan(mine.length / 2);
  }, 600_000);
});

describe("public manage links: salon A's page with salon B's booking ref", () => {
  const DAY = nextWeekday(2);
  let n = 0;
  const phone = () => `96${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
  const slugOf = async (tenantId: string) => (await h.owner.query("SELECT slug FROM tenants WHERE id = $1", [tenantId])).rows[0].slug as string;

  it("GET /public/:slug/ics/:ref and /public/:slug/review/:ref with A's slug and B's ref (and B's real token) are 404", async () => {
    const a = await salonIn(h);
    const b = await salonIn(h);
    const [slugA, slugB] = [await slugOf(a.tenantId), await slugOf(b.tenantId)];
    const r = await call(h, "POST", `/public/${slugB}/bookings`, {
      origin: null,
      ip: freshIp(),
      body: { serviceIds: [b.svc.cut], staffId: b.staff[0], startsAt: at(DAY, "11:00"), firstName: "Ann", lastName: "Rao", phone: phone(), email: `iso.${Date.now()}@example.test` },
    });
    expect(r.status).toBe(201);
    const ref = r.body.ref as string;
    const token = new URL(r.body.manageUrl as string).searchParams.get("token")!;
    const id = (await h.owner.query("SELECT id FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [b.tenantId, ref])).rows[0].id as string;
    expect((await call(h, "POST", `/appointments/${id}/complete`, { token: b.token, body: {} })).status).toBe(200);
    const get = (slug: string, kind: "ics" | "review") => call(h, "GET", `/public/${slug}/${kind}/${ref}?token=${encodeURIComponent(token)}`, { origin: null, ip: freshIp() });
    // Controls: B's own page answers them (so the ref and token are live).
    const icsB = await get(slugB, "ics");
    expect(icsB.status).toBe(200);
    expect(String(icsB.body)).toContain("BEGIN:VCALENDAR");
    expect((await get(slugB, "review")).status).toBe(200);
    // A's page: B's booking is not there.
    for (const kind of ["ics", "review"] as const) {
      const res = await get(slugA, kind);
      expect([kind, res.status]).toEqual([kind, 404]);
      expect(JSON.stringify(res.body)).not.toContain(ref);
    }
  }, 120_000);
});
