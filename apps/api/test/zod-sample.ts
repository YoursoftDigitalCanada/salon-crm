// Phase 17 review (finding 5c): a valid request body for a route, made from the route's own zod schema (test/routes.ts
// reads it from the @Body(new ZodPipe(schema)) parameter), with every id field filled from one salon's real rows. The
// isolation sweep makes the same body twice, with salon A's ids and with salon B's: A's own call shows the body is
// valid, so B's refusal can't be a validation error.
import { randomUUID } from "node:crypto";
import type { z, ZodTypeAny } from "zod";

/** A salon's real ids, by table (isolation-support.ts tenantIds), and the few that aren't in a tenant table. */
export interface IdSource {
  tenantId: string;
  userId: string;
  ids: Map<string, string[]>;
}

/** Which table an id field names, by its key (and the route, where a word means two tables). */
export function tableOfField(key: string, path: string): string | null {
  const k = key.replace(/Ids?$/, "").replace(/_ids?$/, "");
  const inventory = path.includes("/inventory/");
  const map: Record<string, string> = {
    client: "clients",
    staff: "staff",
    stylist: "staff",
    service: "services",
    branch: "branches",
    appointment: "appointments",
    product: "products",
    sale: "sales",
    supplier: "suppliers",
    category: inventory ? "product_categories" : "service_categories",
    resource: "resources",
    package: "packages",
    giftCard: "gift_cards",
    coupon: "coupons",
    segment: "segments",
    template: "message_templates",
    stage: "lead_stages",
    lead: "leads",
    tag: "tags",
    taxRate: "tax_rates",
    membershipPlan: "membership_plans",
    plan: "membership_plans",
    consentForm: "consent_forms",
    form: "consent_forms",
    campaign: "campaigns",
    workflow: "workflows",
    call: "calls",
    conversation: "conversations",
    agent: "agents",
    classSession: "class_sessions",
    session: "class_sessions",
    purchaseOrder: "purchase_orders",
    stocktake: "stocktakes",
    phoneNumber: "phone_numbers",
    household: "clients",
    member: "clients",
    payer: "clients",
    referrer: "clients",
    referredBy: "clients",
    assignee: "users",
    assignedTo: "users",
    user: "users",
    owner: "users",
    waitlist: "waitlist",
    note: "client_notes",
    file: "client_files",
    register: "register_sessions",
    registerSession: "register_sessions",
    review: "reviews",
    faq: "faq_entries",
    channel: "chat_channels",
    message: "messages",
    task: "tasks",
    room: "resources",
    tenant: "tenants",
    replyTo: "chat_messages",
    // A sale line's item: the first kind the sampler picks is a service (pos.ts saleItemSchema).
    ref: "services",
    clientPackage: "client_packages",
  };
  return map[k] ?? null;
}

const isIdKey = (key: string) => /(Id|Ids|_id|_ids)$/.test(key);

export function idOf(src: IdSource, table: string | null): string {
  if (table === "tenants") return src.tenantId;
  if (table === "users") return src.userId;
  return (table && src.ids.get(table)?.[0]) || randomUUID();
}

interface Ctx {
  src: IdSource;
  path: string;
  /** Text fields carry this (the sweep spots B's text in answers). */
  marker: string;
}

type Def = { typeName: string } & Record<string, unknown>;
const def = (s: ZodTypeAny) => (s as unknown as { _def: Def })._def;

/** Values by field name for strings whose format a regex alone can't tell. */
function stringFor(key: string, s: ZodTypeAny, c: Ctx): string {
  const checks = ((def(s).checks as Array<{ kind: string; value?: unknown; regex?: RegExp }>) ?? []);
  const has = (k: string) => checks.some((x) => x.kind === k);
  const min = Number(checks.find((x) => x.kind === "min")?.value ?? 0);
  const max = Number(checks.find((x) => x.kind === "max")?.value ?? 200);
  if (has("uuid")) return isIdKey(key) || key === "id" ? idOf(c.src, tableOfField(key, c.path)) : randomUUID();
  if (has("email")) return `${c.marker.toLowerCase()}.${Date.now()}@example.test`;
  if (has("url")) return "https://example.test/x";
  if (has("datetime")) return new Date(Date.now() + 9 * 86_400_000).toISOString();
  if (has("date")) return "2030-01-15";
  const regex = checks.find((x) => x.kind === "regex")?.regex;
  const candidates = [
    ...(/(^|[^a-z])(time|start|end|from|to|opens?|closes?)$/i.test(key) ? ["10:00", "2030-01-15"] : []),
    ...(/date|day|from|to|until|since/i.test(key) ? ["2030-01-15"] : []),
    ...(/At$/.test(key) ? [new Date(Date.now() + 9 * 86_400_000).toISOString()] : []),
    ...(/phone|mobile|e164/i.test(key) ? ["+14165550123"] : []),
    ...(/currency/i.test(key) ? ["CAD"] : []),
    ...(/colou?r/i.test(key) ? ["#336699"] : []),
    ...(/amount|price|value|total|cost|rate|tip|deposit|balance/i.test(key) ? ["10.00", "10"] : []),
    ...(/month|period/i.test(key) ? ["2030-01"] : []),
    ...(/locale|language|lang/i.test(key) ? ["en"] : []),
    ...(/timezone/i.test(key) ? ["America/Toronto"] : []),
    ...(/code/i.test(key) ? ["ISO12345"] : []),
    ...(/token/i.test(key) ? ["x".repeat(43)] : []),
    "10:00",
    "2030-01-15",
    "10.00",
    "+14165550123",
    "en",
  ];
  if (regex) {
    const hit = candidates.find((v) => regex.test(v));
    if (hit) return hit;
  }
  if (/(^|[^a-z])(time|opens?|closes?)$/i.test(key) && !regex) return candidates[0]!;
  if (/phone|e164/i.test(key)) return "+14165550123";
  if (/amount|price|value|total|cost|deposit|balance/i.test(key)) return "10.00";
  const text = `${c.marker}-${key}`.slice(0, Math.max(1, max));
  return text.length >= min ? text : text.padEnd(min, "x");
}

/**
 * A value for `s`: required fields always, optional ones only when they are ids (so B's ids are tried in them) or when
 * `full`. Refinements are not reasoned about: the result is checked with safeParse by the caller.
 */
export function sample(s: ZodTypeAny, c: Ctx, key = "", full = false): unknown {
  const d = def(s);
  switch (d.typeName) {
    case "ZodObject": {
      const shape = (s as unknown as z.AnyZodObject).shape as Record<string, ZodTypeAny>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(shape)) {
        const optional = v.isOptional();
        if (optional && !full && !isIdKey(k)) continue;
        const val = sample(v, c, k, full);
        if (val !== undefined) out[k] = val;
      }
      return out;
    }
    case "ZodOptional":
    case "ZodNullable":
      return sample(d.innerType as ZodTypeAny, c, key, full);
    case "ZodDefault":
      return sample(d.innerType as ZodTypeAny, c, key, full);
    case "ZodCatch":
      return sample(d.innerType as ZodTypeAny, c, key, full);
    case "ZodBranded":
      return sample(d.type as ZodTypeAny, c, key, full);
    case "ZodReadonly":
      return sample(d.innerType as ZodTypeAny, c, key, full);
    case "ZodEffects":
      return sample(d.schema as ZodTypeAny, c, key, full);
    case "ZodPipeline":
      return sample(d.in as ZodTypeAny, c, key, full);
    case "ZodLazy":
      return sample((d.getter as () => ZodTypeAny)(), c, key, full);
    case "ZodString":
      return stringFor(key, s, c);
    case "ZodNumber": {
      const checks = (d.checks as Array<{ kind: string; value?: number; inclusive?: boolean }>) ?? [];
      const min = checks.find((x) => x.kind === "min");
      const max = checks.find((x) => x.kind === "max");
      let n = min ? (min.inclusive === false ? min.value! + 1 : min.value!) : 1;
      if (n <= 0 && !min) n = 1;
      if (max && n > max.value!) n = max.value!;
      return n;
    }
    case "ZodBigInt":
      return 1;
    case "ZodBoolean":
      return true;
    case "ZodDate":
      return new Date(Date.now() + 9 * 86_400_000).toISOString();
    case "ZodLiteral":
      return d.value;
    case "ZodEnum":
      return (d.values as string[])[0];
    case "ZodNativeEnum":
      return Object.values(d.values as Record<string, unknown>)[0];
    case "ZodArray": {
      const min = (d.minLength as { value: number } | null)?.value ?? 1;
      return Array.from({ length: Math.max(1, min) }, () => sample(d.type as ZodTypeAny, c, key.replace(/s$/, ""), full));
    }
    case "ZodTuple":
      return (d.items as ZodTypeAny[]).map((x) => sample(x, c, key, full));
    case "ZodRecord":
    case "ZodMap":
      return {};
    case "ZodSet":
      return [];
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const options = (d.options as ZodTypeAny[] | Map<unknown, ZodTypeAny>) instanceof Map ? [...(d.options as Map<unknown, ZodTypeAny>).values()] : (d.options as ZodTypeAny[]);
      // An id field tries the option that takes an id first (staffId: "any" | uuid → the uuid, so another salon's id is sent).
      const made = options.map((o) => ({ o, v: sample(o, c, key, full) }));
      if (isIdKey(key)) made.sort((x, y) => Number(typeof y.v === "string" && /^[0-9a-f-]{36}$/.test(y.v)) - Number(typeof x.v === "string" && /^[0-9a-f-]{36}$/.test(x.v)));
      for (const { o, v } of made) if (o.safeParse(v).success) return v;
      return sample(options[0]!, c, key, full);
    }
    case "ZodIntersection": {
      const l = sample(d.left as ZodTypeAny, c, key, full);
      const r = sample(d.right as ZodTypeAny, c, key, full);
      return typeof l === "object" && typeof r === "object" ? { ...(l as object), ...(r as object) } : l;
    }
    case "ZodNull":
      return null;
    case "ZodAny":
    case "ZodUnknown":
      return "x";
    default:
      return undefined;
  }
}

/** Values tried, in order, at a path a refinement refused ("Up to 2 decimals", "Ends before it starts", …). */
const REPAIRS: unknown[] = ["10.00", 10, 1, "1", "18:00", new Date(Date.now() + 10 * 86_400_000).toISOString(), "2030-01-16", "123456", "America/Toronto", "ON", true, false, null, [], undefined];

function setAt(obj: unknown, path: (string | number)[], v: unknown): unknown {
  if (!path.length) return v;
  const copy = (Array.isArray(obj) ? [...(obj as unknown[])] : { ...((obj as object) ?? {}) }) as Record<string | number, unknown>;
  const [k, ...rest] = path;
  copy[k!] = setAt(copy[k!], rest, v);
  return copy;
}

/** Fix the fields a refinement refused, one path at a time, with the first value that clears that path. */
function repair(schema: ZodTypeAny, body: unknown, c: Ctx): unknown {
  for (let round = 0; round < 8; round++) {
    const r = schema.safeParse(body);
    if (r.success) return body;
    const paths = [...new Set(r.error.issues.map((i) => JSON.stringify(i.path)))].map((x) => JSON.parse(x) as (string | number)[]).filter((x) => x.length);
    if (!paths.length) return body;
    let changed = false;
    for (const path of paths) {
      const count = (b: unknown) => {
        const x = schema.safeParse(b);
        return x.success ? 0 : x.error.issues.filter((i) => JSON.stringify(i.path) === JSON.stringify(path)).length;
      };
      const now = count(body);
      const issues = (b: unknown) => {
        const x = schema.safeParse(b);
        return x.success ? 0 : x.error.issues.length;
      };
      // An id by the field's name (a list's item takes the list's key: tagIds.0 → tags), then the fixed values; last,
      // undefined drops an optional field nothing else satisfies.
      const named = [...path].reverse().find((x): x is string => typeof x === "string") ?? "";
      const id = idOf(c.src, tableOfField(named.replace(/s$/, ""), c.path));
      // Else drop the whole top-level field (an optional one; a required one would only move the issue).
      const tries = [...[id, ...REPAIRS].map((v) => setAt(body, path, v)), setAt(body, [path[0]!], undefined)];
      const fix = tries.find((b) => count(b) < now && schema.safeParse(b).success) ?? tries.find((b) => count(b) < now && issues(b) <= issues(body));
      if (fix !== undefined) {
        body = fix;
        changed = true;
      }
    }
    if (!changed) return body;
  }
  return body;
}

/** A body for the schema that parses, preferring the smallest (required fields and ids), else with every field. */
export function validBody(schema: ZodTypeAny, c: Ctx): { body: unknown; ok: boolean } {
  for (const full of [false, true]) {
    const body = repair(schema, sample(schema, c, "", full), c);
    if (schema.safeParse(body).success) return { body, ok: true };
  }
  return { body: sample(schema, c, "", false), ok: false };
}
