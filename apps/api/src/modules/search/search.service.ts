// GET /search?q= (PLAN.md §2K "Command palette (⌘K): search clients/appointments/products, run actions"; Phase 14):
// grouped results (clients, appointments, leads, tasks, products), a few per group, each group only when the caller
// may see it, and within it only what they may see:
// - clients: `clients.view` all; `clients.own` only their own (preferred stylist, or served them), as ClientsService;
// - appointments: the bookings module; `appointments.all` all, `appointments.own` those with one of their services;
// - leads: the crm module and `clients.view` (as /leads);
// - tasks: `tasks.use`, as /tasks shows them (owners and managers all; others theirs);
// - products: the inventory module and `inventory.view` or `inventory.manage`.
// Every query runs under withTenant (RLS) and names the salon too. Ranking: an exact phone first (the query read as a
// phone of the salon's country), then a name that starts with the query, then trigram similarity (pg_trgm, indexed:
// 20261207000200_security clients, 20261209000400_search_trgm leads/tasks/products). The query's %, _ and \ are
// escaped for LIKE. At least 2 characters (the schema); under 3 only prefixes match (no contains, no trigram), so a
// one- or two-letter query can't scan whole tables (Phase 14 review).
import { Inject, Injectable } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { SEARCH_CONTAINS_MIN, SEARCH_GROUPS, type SearchGroup, type SearchHit, type SearchQuery, type SearchResult } from "@salon/shared";
import type { TenantAuth } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { tryLeadPhone } from "../leads/lead-normalization";
import { seesAllTasks } from "../tasks/tasks.service";

/** LIKE's own characters, escaped (backslash is the default escape character). */
export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

interface Terms {
  q: string;
  /** The query for trigram similarity; null for a short query (prefix only). */
  fuzzy: string | null;
  prefix: string;
  contains: string;
  phone: string | null;
  digits: string | null;
}

interface Hit {
  id: string;
  title: string;
  subtitle: string | null;
}

/** Which groups this caller may search. */
export function groupsFor(a: Pick<TenantAuth, "perms" | "modules" | "staffId">): Set<SearchGroup> {
  const can = (p: string) => (a.perms as string[]).includes(p);
  const on = (m: string) => a.modules.includes(m);
  const out = new Set<SearchGroup>();
  if (can("clients.view") || can("clients.own")) out.add("clients");
  if (on("bookings") && (can("appointments.all") || (can("appointments.own") && a.staffId))) out.add("appointments");
  if (on("crm") && can("clients.view")) out.add("leads");
  if (can("tasks.use")) out.add("tasks");
  if (on("inventory") && (can("inventory.view") || can("inventory.manage"))) out.add("products");
  return out;
}

@Injectable()
export class SearchService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  async search(a: TenantAuth, f: SearchQuery): Promise<SearchResult> {
    const allowed = groupsFor(a);
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const country = (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { country: true } })).country;
        const q = f.q.trim();
        const digits = q.replace(/\D/g, "");
        const short = q.length < SEARCH_CONTAINS_MIN;
        const t: Terms = {
          q,
          fuzzy: short ? null : q,
          prefix: `${escapeLike(q)}%`,
          // A short query matches as a prefix only.
          contains: short ? `${escapeLike(q)}%` : `%${escapeLike(q)}%`,
          phone: /^[\d\s()+.-]{6,}$/.test(q) ? tryLeadPhone(q, country) : null,
          digits: digits.length >= 4 && /^[\d\s()+.-]+$/.test(q) ? `%${digits}%` : null,
        };
        const out = Object.fromEntries(SEARCH_GROUPS.map((g) => [g, [] as SearchHit[]])) as SearchResult;
        if (allowed.has("clients")) out.clients = (await this.clients(tx, a, t, f.limit)).map((h) => ({ ...h, link: `/contacts/${h.id}` }));
        // The calendar opens on a day (its route takes a date), the appointment's own day in the salon.
        if (allowed.has("appointments")) out.appointments = (await this.appointments(tx, a, t, f.limit)).map(({ day, ...h }) => ({ ...h, link: `/calendar/${day}` }));
        if (allowed.has("leads")) out.leads = (await this.leads(tx, a, t, f.limit)).map((h) => ({ ...h, link: `/deals/${h.id}` }));
        if (allowed.has("tasks")) out.tasks = (await this.tasks(tx, a, t, f.limit)).map((h) => ({ ...h, link: `/tasks/${h.id}` }));
        if (allowed.has("products")) out.products = (await this.products(tx, a, t, f.limit)).map((h) => ({ ...h, link: `/inventory/${h.id}` }));
        return out;
      },
      { userId: a.userId },
    );
  }

  private clientScope(a: TenantAuth, alias: string): Prisma.Sql {
    if ((a.perms as string[]).includes("clients.view")) return Prisma.sql`TRUE`;
    if (!a.staffId) return Prisma.sql`FALSE`;
    const c = Prisma.raw(alias);
    return Prisma.sql`(${c}.preferred_staff_id = ${a.staffId}::uuid OR EXISTS (
      SELECT 1 FROM appointments ap JOIN appointment_items ai ON ai.appointment_id = ap.id AND ai.tenant_id = ap.tenant_id
       WHERE ap.tenant_id = ${c}.tenant_id AND ap.client_id = ${c}.id AND ap.deleted_at IS NULL AND ai.deleted_at IS NULL AND ai.staff_id = ${a.staffId}::uuid))`;
  }

  private clients(tx: Tx, a: TenantAuth, t: Terms, limit: number) {
    const name = Prisma.sql`(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, ''))`;
    return tx.$queryRaw<Hit[]>`
      SELECT c.id, trim(${name}) AS title, coalesce(c.phone_e164, c.email::text) AS subtitle
        FROM clients c
       WHERE c.tenant_id = ${a.tenantId}::uuid AND c.deleted_at IS NULL AND ${this.clientScope(a, "c")}
         AND (c.phone_e164 = ${t.phone} OR ${name} ILIKE ${t.contains} OR c.last_name ILIKE ${t.prefix} OR c.email::text ILIKE ${t.contains}
              OR ${name} % ${t.fuzzy}::text OR (${t.digits}::text IS NOT NULL AND c.phone_e164 LIKE ${t.digits}))
       ORDER BY CASE WHEN c.phone_e164 = ${t.phone} THEN 0 WHEN ${name} ILIKE ${t.prefix} OR c.last_name ILIKE ${t.prefix} THEN 1 ELSE 2 END,
                similarity(${name}, ${t.fuzzy}::text) DESC, ${name}, c.id
       LIMIT ${limit}`;
  }

  private appointments(tx: Tx, a: TenantAuth, t: Terms, limit: number) {
    const name = Prisma.sql`(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, ''))`;
    const own = (a.perms as string[]).includes("appointments.all")
      ? Prisma.sql`TRUE`
      : Prisma.sql`EXISTS (SELECT 1 FROM appointment_items ai WHERE ai.tenant_id = ap.tenant_id AND ai.appointment_id = ap.id AND ai.deleted_at IS NULL AND ai.staff_id = ${a.staffId}::uuid)`;
    return tx.$queryRaw<Array<Hit & { day: string }>>`
      SELECT ap.id, coalesce(nullif(trim(${name}), ''), ap.ref_code) AS title, to_char(ap.starts_at AT TIME ZONE t.timezone, 'YYYY-MM-DD') AS day,
             ap.ref_code || ' · ' || to_char(ap.starts_at AT TIME ZONE t.timezone, 'YYYY-MM-DD HH24:MI') || ' · ' || ap.status AS subtitle
        FROM appointments ap
        JOIN tenants t ON t.id = ap.tenant_id
        LEFT JOIN clients c ON c.id = ap.client_id AND c.tenant_id = ap.tenant_id AND c.deleted_at IS NULL
       WHERE ap.tenant_id = ${a.tenantId}::uuid AND ap.deleted_at IS NULL AND ${own}
         AND (upper(ap.ref_code) = upper(${t.q}) OR c.phone_e164 = ${t.phone} OR ${name} ILIKE ${t.contains} OR c.last_name ILIKE ${t.prefix} OR ${name} % ${t.fuzzy}::text)
       ORDER BY CASE WHEN upper(ap.ref_code) = upper(${t.q}) OR c.phone_e164 = ${t.phone} THEN 0 WHEN ${name} ILIKE ${t.prefix} OR c.last_name ILIKE ${t.prefix} THEN 1 ELSE 2 END,
                similarity(${name}, ${t.fuzzy}::text) DESC, ap.starts_at DESC, ap.id
       LIMIT ${limit}`;
  }

  private leads(tx: Tx, a: TenantAuth, t: Terms, limit: number) {
    return tx.$queryRaw<Hit[]>`
      SELECT l.id, l.name AS title, concat_ws(' · ', s.name, coalesce(l.phone_e164, l.email::text)) AS subtitle
        FROM leads l LEFT JOIN lead_stages s ON s.id = l.stage_id AND s.tenant_id = l.tenant_id
       WHERE l.tenant_id = ${a.tenantId}::uuid AND l.deleted_at IS NULL
         AND (l.phone_e164 = ${t.phone} OR l.name ILIKE ${t.contains} OR l.email::text ILIKE ${t.contains} OR l.name % ${t.fuzzy}::text
              OR (${t.digits}::text IS NOT NULL AND l.phone_e164 LIKE ${t.digits}))
       ORDER BY CASE WHEN l.phone_e164 = ${t.phone} THEN 0 WHEN l.name ILIKE ${t.prefix} THEN 1 ELSE 2 END, similarity(l.name, ${t.fuzzy}::text) DESC, l.name, l.id
       LIMIT ${limit}`;
  }

  private tasks(tx: Tx, a: TenantAuth, t: Terms, limit: number) {
    const scope = seesAllTasks(a) ? Prisma.sql`TRUE` : Prisma.sql`(k.assignee_user_id = ${a.userId}::uuid OR k.created_by = ${a.userId}::uuid)`;
    return tx.$queryRaw<Hit[]>`
      SELECT k.id, k.title, concat_ws(' · ', k.status::text, to_char(k.due_at AT TIME ZONE t.timezone, 'YYYY-MM-DD HH24:MI')) AS subtitle
        FROM tasks k JOIN tenants t ON t.id = k.tenant_id
       WHERE k.tenant_id = ${a.tenantId}::uuid AND k.deleted_at IS NULL AND ${scope}
         AND (k.title ILIKE ${t.contains} OR k.title % ${t.fuzzy}::text)
       ORDER BY CASE WHEN k.title ILIKE ${t.prefix} THEN 1 ELSE 2 END, similarity(k.title, ${t.fuzzy}::text) DESC, k.title, k.id
       LIMIT ${limit}`;
  }

  private products(tx: Tx, a: TenantAuth, t: Terms, limit: number) {
    return tx.$queryRaw<Hit[]>`
      SELECT p.id, p.name AS title, concat_ws(' · ', p.brand, p.sku) AS subtitle
        FROM products p
       WHERE p.tenant_id = ${a.tenantId}::uuid AND p.deleted_at IS NULL
         AND (p.sku = ${t.q} OR p.barcode = ${t.q} OR p.name ILIKE ${t.contains} OR p.brand ILIKE ${t.prefix} OR p.name % ${t.fuzzy}::text)
       ORDER BY CASE WHEN p.sku = ${t.q} OR p.barcode = ${t.q} THEN 0 WHEN p.name ILIKE ${t.prefix} THEN 1 ELSE 2 END, similarity(p.name, ${t.fuzzy}::text) DESC, p.name, p.id
       LIMIT ${limit}`;
  }
}
