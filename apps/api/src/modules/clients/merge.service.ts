import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { ClientMerge } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { clientOut, ClientsService } from "./clients.service";

/** How alike two names must be (pg_trgm similarity, 0–1) to count as a possible duplicate on their own. */
export const NAME_SIMILARITY = 0.6;
export const DUPLICATES_LIMIT = 100;

const quote = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

interface Ref {
  table: string;
  column: string;
  /** Unique indexes on that table that include the column: the other columns of each. */
  uniques: string[][];
}

export interface PairRow {
  a: string;
  b: string;
  name_sim: number;
  same_email: boolean;
  same_phone: boolean;
}

/**
 * Duplicate detection and merge (PLAN.md §5.4: "same phone + similar name (pg_trgm)"). A phone belongs to one client per
 * salon here, so exact phone repeats can't exist; what is flagged instead: the same email, phones whose last 10 digits
 * match (one saved with the wrong country code), or names at least NAME_SIMILARITY alike, unless both records have
 * different phones or different emails (two "Rahul Kumar"s with their own numbers are two people).
 */
@Injectable()
export class ClientMergeService {
  private refs: Promise<Ref[]> | null = null;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly clients: ClientsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /**
   * Every column that points at a client, read from the database itself, so a table added later is merged too without
   * anyone remembering to list it here. The self-reference (referred by) is handled on its own.
   */
  private references(tx: Tx): Promise<Ref[]> {
    this.refs ??= (async () => {
      const cols = await tx.$queryRaw<{ table: string; column: string }[]>`
        SELECT DISTINCT c.conrelid::regclass::text AS "table", a.attname AS "column"
        FROM pg_constraint c
        JOIN LATERAL unnest(c.conkey, c.confkey) AS k(l, r) ON true
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.l
        JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.r
        WHERE c.contype = 'f' AND c.confrelid = 'clients'::regclass AND ra.attname = 'id' AND c.conrelid <> 'clients'::regclass
        ORDER BY 1, 2`;
      const out: Ref[] = [];
      for (const { table, column } of cols) {
        const idx = await tx.$queryRaw<{ cols: string[] }[]>`
          SELECT array_agg(a.attname ORDER BY a.attnum)::text[] AS cols
          FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE i.indrelid = ${table}::regclass AND i.indisunique AND NOT i.indisprimary AND i.indexprs IS NULL
          GROUP BY i.indexrelid
          HAVING bool_or(a.attname = ${column})`;
        out.push({ table, column, uniques: idx.map((r) => r.cols.filter((c) => c !== column)) });
      }
      return out;
    })().catch((err) => {
      this.refs = null;
      throw err;
    });
    return this.refs;
  }

  /* ---------------- duplicates ---------------- */

  /** Possible duplicate pairs; `only` keeps the pairs that involve that client (or any of those clients). */
  async pairs(tx: Tx, tenantId: string, only?: string | string[]): Promise<PairRow[]> {
    await tx.$executeRaw`SELECT set_config('pg_trgm.similarity_threshold', ${String(NAME_SIMILARITY)}, true)`;
    const ids = only === undefined ? null : Array.isArray(only) ? only : [only];
    if (ids && ids.length === 0) return [];
    const focus = ids ? Prisma.sql`AND (p.id = ANY(${ids}::uuid[]) OR p.b_id = ANY(${ids}::uuid[]))` : Prisma.empty;
    // Candidates from three sources whose cost doesn't depend on the planner's guess of the salon's size: clients
    // grouped by email, grouped by the last 10 phone digits, and look-alike names through app_client_name_pairs (one
    // trigram index probe per client; see its migration). An OR of the three in one self-join compares every pair:
    // 25M for 5,000 clients. The rules below then decide which candidates are duplicates; the pairs are read back by id.
    return tx.$queryRaw<PairRow[]>`
      WITH c AS MATERIALIZED (
        SELECT id, email, nullif(right(regexp_replace(coalesce(phone_e164, ''), '\\D', '', 'g'), 10), '') AS tail
        FROM clients WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL
      ),
      groups AS (
        SELECT array_agg(id) AS ids FROM c WHERE email IS NOT NULL GROUP BY email HAVING count(*) > 1
        UNION ALL
        SELECT array_agg(id) FROM c WHERE length(tail) = 10 GROUP BY tail HAVING count(*) > 1
      ),
      cand AS (
        SELECT x AS a, y AS b FROM groups CROSS JOIN LATERAL unnest(groups.ids) x CROSS JOIN LATERAL unnest(groups.ids) y WHERE x < y
        UNION
        SELECT n.a, n.b FROM app_client_name_pairs(${NAME_SIMILARITY}::real, ${ids}::uuid[]) n
      ),
      pairs AS (
        SELECT a.*, b.id AS b_id, b.email AS b_email, b.phone_e164 AS b_phone, b.full_name AS b_name, b.tail AS b_tail
        FROM cand
        CROSS JOIN LATERAL (
          SELECT id, email, phone_e164, (coalesce(first_name, '') || ' ' || coalesce(last_name, '')) AS full_name,
                 nullif(right(regexp_replace(coalesce(phone_e164, ''), '\\D', '', 'g'), 10), '') AS tail
          FROM clients WHERE id = cand.a
        ) a
        CROSS JOIN LATERAL (
          SELECT id, email, phone_e164, (coalesce(first_name, '') || ' ' || coalesce(last_name, '')) AS full_name,
                 nullif(right(regexp_replace(coalesce(phone_e164, ''), '\\D', '', 'g'), 10), '') AS tail
          FROM clients WHERE id = cand.b
        ) b
      )
      SELECT p.id AS a, p.b_id AS b,
             similarity(p.full_name, p.b_name)::float8 AS name_sim,
             coalesce(p.email = p.b_email, false) AS same_email,
             coalesce(length(p.tail) = 10 AND p.tail = p.b_tail, false) AS same_phone
      FROM pairs p
      WHERE (
              (p.email IS NOT NULL AND p.email = p.b_email)
           OR (length(p.tail) = 10 AND p.tail = p.b_tail)
           OR (p.full_name % p.b_name
               AND NOT (p.phone_e164 IS NOT NULL AND p.b_phone IS NOT NULL AND p.phone_e164 <> p.b_phone)
               AND NOT (p.email IS NOT NULL AND p.b_email IS NOT NULL AND p.email <> p.b_email))
            ) ${focus}
      ORDER BY (p.email = p.b_email OR p.tail = p.b_tail) DESC NULLS LAST, similarity(p.full_name, p.b_name) DESC, p.id, p.b_id
      LIMIT ${DUPLICATES_LIMIT}`;
  }

  private async pairsOut(tx: Tx, a: TenantAuth, rows: PairRow[]) {
    const ids = [...new Set(rows.flatMap((r) => [r.a, r.b]))];
    const clients = await tx.client.findMany({ where: { tenantId: a.tenantId, id: { in: ids } }, include: { clientTags: { include: { tag: true } } } });
    const by = new Map(clients.map((c) => [c.id, clientOut(c)]));
    return rows.map((r) => ({
      reasons: [...(r.same_email ? ["same_email"] : []), ...(r.same_phone ? ["same_phone"] : []), ...(r.name_sim >= NAME_SIMILARITY ? ["similar_name"] : [])],
      nameSimilarity: Math.round(r.name_sim * 100) / 100,
      clients: [by.get(r.a)!, by.get(r.b)!],
    }));
  }

  /** Possible duplicates across the salon, strongest first (same email or phone, then by how alike the names are). */
  duplicates(a: TenantAuth) {
    return this.tx(a, async (tx) => ({ data: await this.pairsOut(tx, a, await this.pairs(tx, a.tenantId)) }));
  }

  /** Possible duplicates of one client (shown on their profile). */
  duplicatesOf(a: TenantAuth, id: string) {
    return this.tx(a, async (tx) => {
      await this.clients.visible(tx, a, id);
      return { data: await this.pairsOut(tx, a, await this.pairs(tx, a.tenantId, id)) };
    });
  }

  /* ---------------- merge ---------------- */

  async merge(a: TenantAuth, d: ClientMerge) {
    const out = await this.tx(a, async (tx) => {
      // One merge at a time per salon: two merges sharing a client must not each move half of its history.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:client-merge`}, 0))`;
      const keep = await this.clients.visible(tx, a, d.keepId);
      const merged = await tx.client.findMany({ where: { tenantId: a.tenantId, id: { in: d.mergeIds }, deletedAt: null } });
      if (merged.length !== d.mergeIds.length) throw new NotFoundException({ code: "NOT_FOUND", message: "Client not found", fields: { mergeIds: ["Client not found"] } });
      // Oldest first, so the earliest record's details win where the kept one is blank.
      merged.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
      const ids = merged.map((m) => m.id);
      const moved: Record<string, number> = {};

      for (const ref of await this.references(tx)) {
        const t = quote(ref.table);
        const c = quote(ref.column);
        let n = 0;
        for (const from of ids) {
          // Rows the kept client already has (the same tag, campaign or class): the merged one's copy goes.
          for (const others of ref.uniques) {
            const same = others.map((o) => `k.${quote(o)} IS NOT DISTINCT FROM m.${quote(o)}`).join(" AND ") || "true";
            await tx.$executeRawUnsafe(`DELETE FROM ${t} m WHERE m.${c} = $1::uuid AND EXISTS (SELECT 1 FROM ${t} k WHERE k.${c} = $2::uuid AND ${same})`, from, keep.id);
          }
          n += await tx.$executeRawUnsafe(`UPDATE ${t} SET ${c} = $2::uuid WHERE ${c} = $1::uuid AND tenant_id = $3::uuid`, from, keep.id, a.tenantId);
        }
        if (n) moved[ref.table] = (moved[ref.table] ?? 0) + n;
      }
      // Who they referred now counts for the kept client; the kept client can't have been referred by itself.
      await tx.client.updateMany({ where: { tenantId: a.tenantId, referredByClientId: { in: ids }, id: { not: keep.id } }, data: { referredByClientId: keep.id } });

      // Remove the merged records first, so the kept one can take a phone number one of them held.
      await tx.client.updateMany({ where: { tenantId: a.tenantId, id: { in: ids } }, data: { deletedAt: new Date() } });

      const fill: Prisma.ClientUncheckedUpdateInput = {};
      const filled: string[] = [];
      const take = <K extends keyof typeof keep>(k: K, blank: (v: (typeof keep)[K]) => boolean = (v) => v === null) => {
        if (!blank(keep[k])) return;
        const from = merged.find((m) => !blank(m[k as keyof typeof m] as (typeof keep)[K]));
        if (from) {
          (fill as Record<string, unknown>)[k as string] = from[k as keyof typeof from];
          filled.push(k as string);
        }
      };
      for (const k of ["lastName", "phoneE164", "email", "birthday", "address", "source", "preferredStaffId", "locale", "householdId", "telegramChatId", "viberUserId"] as const) take(k);
      take("gender", (v) => v === "unspecified");
      if (keep.referredByClientId && ids.includes(keep.referredByClientId)) fill.referredByClientId = null;
      else if (!keep.referredByClientId) {
        const from = merged.find((m) => m.referredByClientId && m.referredByClientId !== keep.id && !ids.includes(m.referredByClientId));
        if (from) {
          fill.referredByClientId = from.referredByClientId;
          filled.push("referredByClientId");
        }
      }
      const notes = [keep.notes, ...merged.map((m) => m.notes)].filter((x): x is string => !!x && !!x.trim());
      if (notes.length > 1 || (!keep.notes && notes.length)) fill.notes = [...new Set(notes)].join("\n\n").slice(0, 2000);
      // Consent is the person's, given on either record: a channel they agreed to on any of them stays agreed.
      for (const k of ["optInMarketing", "optInWhatsapp", "optInSms", "optInEmail"] as const) {
        if (!keep[k] && merged.some((m) => m[k])) {
          fill[k] = true;
          filled.push(k);
        }
      }
      // Totals add up (imported history included); the last visit is the latest of them.
      const all = [keep, ...merged];
      fill.visitsCount = all.reduce((s, c) => s + c.visitsCount, 0);
      fill.noShowCount = all.reduce((s, c) => s + c.noShowCount, 0);
      fill.loyaltyPoints = all.reduce((s, c) => s + c.loyaltyPoints, 0);
      fill.totalSpent = all.reduce((s, c) => s.add(c.totalSpent), new Prisma.Decimal(0));
      fill.walletBalance = all.reduce((s, c) => s.add(c.walletBalance), new Prisma.Decimal(0));
      const last = all.map((c) => c.lastVisitAt).filter((x): x is Date => !!x);
      fill.lastVisitAt = last.length ? new Date(Math.max(...last.map((x) => x.getTime()))) : null;
      await tx.client.update({ where: { id: keep.id }, data: fill });

      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "client.merge",
        entity: "client",
        entityId: keep.id,
        ip: a.ip,
        diff: {
          merged: merged.map((m) => ({ id: m.id, name: [m.firstName, m.lastName].filter(Boolean).join(" "), phone: m.phoneE164, email: m.email })),
          filled,
          moved,
        } as Prisma.InputJsonValue,
      });
      const after = await tx.client.findUniqueOrThrow({ where: { id: keep.id }, include: { clientTags: { include: { tag: true }, orderBy: { tag: { name: "asc" } } } } });
      return { client: clientOut(after), merged: ids, moved };
    });
    this.realtime.toTenant(a.tenantId, "clients.changed", { id: d.keepId, merged: d.mergeIds });
    return out;
  }
}
