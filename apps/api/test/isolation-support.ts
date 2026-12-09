// Phase 17 tenant-isolation suite helpers (SECURITY.md "Tenant isolation"): rows in every tenant table for a salon,
// made straight from the catalog, so every route that takes an id can be tried with a real id of another salon; and a
// fingerprint of a salon's rows to prove a sweep changed nothing of it.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";

interface Column {
  table: string;
  column: string;
  dataType: string;
  udt: string;
  nullable: boolean;
  hasDefault: boolean;
  generated: boolean;
}
interface Fk {
  table: string;
  cols: string[];
  refTable: string;
  refCols: string[];
}

export interface Synth {
  /** Tables that have at least one row of the salon after filling. */
  filled: string[];
  /** Tables still without a row, with the last reason. */
  missing: Record<string, string>;
}

export async function tenantTables(owner: pg.Client): Promise<string[]> {
  const r = await owner.query<{ t: string }>(
    `SELECT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE' ORDER BY 1`,
  );
  return r.rows.map((x) => x.t);
}

/**
 * Give the salon at least one row in every tenant table it has none in: NOT NULL columns get a value of their type (a
 * text carries `marker`, so it can be spotted in a response), the first allowed value of a CHECK list or enum, and
 * foreign keys point at the salon's own rows (so tables are filled parents first, over several passes). Runs as the
 * database owner. Tables that refuse every attempt are reported, not failed.
 */
/** Values a table's own CHECKs need that a value by type can't guess (time order, code formats, a non-empty list). */
const later = (h: number) => new Date(Date.now() + 7 * 86_400_000 + h * 3_600_000).toISOString();
const code = () => Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 31)]).join("")).join("-");
const OVERRIDES: Record<string, () => Record<string, unknown>> = {
  appointments: () => ({ starts_at: later(0), ends_at: later(1) }),
  appointment_items: () => ({ starts_at: later(0), ends_at: later(1) }),
  class_sessions: () => ({ starts_at: later(0), ends_at: later(1), capacity: 5 }),
  staff_time_off: () => ({ starts_at: later(0), ends_at: later(1) }),
  staff_busy_blocks: () => ({ starts_at: later(0), ends_at: later(1) }),
  coupons: () => ({ code: `ISO${randomUUID().slice(0, 8)}` }),
  gift_cards: () => ({ code: code() }),
  commissions: () => ({ period: "2030-01" }),
  packages: () => ({ items: JSON.stringify([{ serviceId: randomUUID(), qty: 1 }]) }),
  meta_lead_pages: () => ({ page_id: String(Date.now()) }),
  website_sources: () => ({ url: "https://iso.example/" }),
  knowledge_uploads: () => ({ kind: "txt", size_bytes: 10 }),
};

export async function fillTenant(owner: pg.Client, tenantId: string, marker: string): Promise<Synth> {
  const tables = await tenantTables(owner);
  const cols = (
    await owner.query<{ table_name: string; column_name: string; data_type: string; udt_name: string; is_nullable: string; column_default: string | null; is_generated: string; identity_generation: string | null }>(
      `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default, is_generated, identity_generation
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY ordinal_position`,
      [tables],
    )
  ).rows.map<Column>((c) => ({ table: c.table_name, column: c.column_name, dataType: c.data_type, udt: c.udt_name, nullable: c.is_nullable === "YES", hasDefault: c.column_default !== null || c.identity_generation !== null, generated: c.is_generated === "ALWAYS" }));
  const fks = (
    await owner.query<{ t: string; rt: string; cols: string[]; refcols: string[] }>(
      `SELECT c.conrelid::regclass::text AS t, c.confrelid::regclass::text AS rt,
              ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o) AS cols,
              ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o) AS refcols
         FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`,
    )
  ).rows.map<Fk>((f) => ({ table: f.t.replace(/"/g, ""), cols: f.cols, refTable: f.rt.replace(/"/g, ""), refCols: f.refcols }));
  const enums = new Map((await owner.query<{ typname: string; label: string }>(`SELECT t.typname, (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder LIMIT 1) AS label FROM pg_type t WHERE t.typtype = 'e'`)).rows.map((r) => [r.typname, r.label]));
  // CHECK (col = ANY (ARRAY['a'::text, …])) or (col = 'a'): the first allowed literal of a constraint on one column.
  const allowed = new Map<string, string>();
  for (const c of (await owner.query<{ t: string; def: string }>(`SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace`)).rows) {
    const m = /\(\(?([a-z_]+)\)?(?:::text)? = ANY \(\(?ARRAY\['([^']*)'/.exec(c.def) ?? /\(\(?([a-z_]+)\)?(?:::text)? = '([^']*)'/.exec(c.def);
    if (m && !allowed.has(`${c.t}.${m[1]}`)) allowed.set(`${c.t.replace(/"/g, "")}.${m[1]}`, m[2]!);
  }
  const has = async (t: string) => (await owner.query(`SELECT 1 FROM "${t}" WHERE tenant_id = $1 LIMIT 1`, [tenantId])).rowCount! > 0;
  const missing: Record<string, string> = {};
  let todo = [] as string[];
  for (const t of tables) if (!(await has(t))) todo.push(t);
  for (let pass = 0; pass < 8 && todo.length; pass++) {
    const next: string[] = [];
    for (const t of todo) {
      const tc = cols.filter((c) => c.table === t);
      const values = new Map<string, unknown>([["tenant_id", tenantId]]);
      let blocked = "";
      // Foreign keys whose columns must be set (any NOT NULL column without a default in it): the salon's own parent row.
      for (const fk of fks.filter((f) => f.table === t)) {
        const needed = fk.cols.some((c) => c !== "tenant_id" && tc.find((x) => x.column === c && !x.nullable && !x.hasDefault));
        if (!needed) continue;
        const parentTenant = fk.refTable === "tenants" ? null : (await owner.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name='tenant_id'`, [fk.refTable])).rowCount;
        const where = fk.refTable === "tenants" ? "id = $1" : parentTenant ? "tenant_id = $1" : "true";
        const parent = await owner.query(`SELECT ${fk.refCols.map((c) => `"${c}"`).join(", ")} FROM "${fk.refTable}" WHERE ${where} LIMIT 1`, where === "true" ? [] : [tenantId]);
        if (!parent.rowCount) {
          blocked = `waits for ${fk.refTable}`;
          break;
        }
        fk.cols.forEach((c, i) => values.set(c, parent.rows[0][fk.refCols[i]!]));
      }
      if (blocked) {
        missing[t] = blocked;
        next.push(t);
        continue;
      }
      for (const [k, v] of Object.entries(OVERRIDES[t]?.() ?? {})) if (!values.has(k)) values.set(k, v);
      for (const c of tc) {
        if (values.has(c.column) || c.generated || c.hasDefault || c.nullable) continue;
        values.set(c.column, valueFor(c, enums, allowed.get(`${t}.${c.column}`), marker));
      }
      const names = [...values.keys()];
      try {
        await owner.query(`INSERT INTO "${t}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`, names.map((n) => values.get(n)));
        delete missing[t];
      } catch (e) {
        missing[t] = String((e as Error).message).slice(0, 160);
        next.push(t);
      }
    }
    if (next.length === todo.length && pass > 2) break;
    todo = next;
  }
  const filled: string[] = [];
  for (const t of tables) if (await has(t)) filled.push(t);
  for (const t of filled) delete missing[t];
  return { filled, missing };
}

function valueFor(c: Column, enums: Map<string, string>, allowedValue: string | undefined, marker: string): unknown {
  if (allowedValue !== undefined) return allowedValue;
  if (enums.has(c.udt)) return enums.get(c.udt);
  switch (c.dataType) {
    case "text":
    case "character varying":
      // An encrypted column holds encrypt()'s shape (base64 of iv 12 | tag 16 | ciphertext), as security-pass.spec.ts
      // checks of every *_enc value: random bytes of that shape (never decrypted here).
      if (c.column.endsWith("_enc")) return randomBytes(40).toString("base64");
      return `${marker}-${c.column}-${randomUUID().slice(0, 8)}`;
    case "USER-DEFINED":
      if (c.udt === "citext") return `${marker}-${randomUUID().slice(0, 8)}@iso.test`;
      if (c.udt === "vector") return `[${Array(1536).fill(0).join(",")}]`;
      return null;
    case "uuid":
      return randomUUID();
    case "integer":
    case "smallint":
    case "bigint":
    case "numeric":
    case "real":
    case "double precision":
      return 1;
    case "boolean":
      return false;
    case "timestamp with time zone":
    case "timestamp without time zone":
      return new Date(Date.now() + 7 * 86_400_000).toISOString();
    case "date":
      return "2030-01-15";
    case "time without time zone":
      return "10:00";
    case "interval":
      return "1 hour";
    case "json":
    case "jsonb":
      return "{}";
    case "ARRAY":
      return "{}";
    case "inet":
      return "127.0.0.1";
    case "bytea":
      return Buffer.from([0]);
    case "tsvector":
      return "";
    case "tstzrange":
      return `[${new Date(Date.now() + 7 * 86_400_000).toISOString()},${new Date(Date.now() + 7 * 86_400_000 + 3_600_000).toISOString()})`;
    default:
      return `${marker}`;
  }
}

/** One id (as text) per tenant table that has an id column, and every id of the salon (for spotting a leak). */
export async function tenantIds(owner: pg.Client, tenantId: string, tables: string[]): Promise<{ byTable: Map<string, string[]>; all: Set<string> }> {
  const byTable = new Map<string, string[]>();
  const all = new Set<string>([tenantId]);
  const withId = new Set((await owner.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'id' AND data_type = 'uuid'`)).rows.map((r) => r.t));
  for (const t of tables) {
    if (!withId.has(t)) continue;
    const ids = (await owner.query<{ id: string }>(`SELECT id::text AS id FROM "${t}" WHERE tenant_id = $1 ORDER BY created_at NULLS LAST, id LIMIT 200`, [tenantId]).catch(() => owner.query<{ id: string }>(`SELECT id::text AS id FROM "${t}" WHERE tenant_id = $1 LIMIT 200`, [tenantId]))).rows.map((r) => r.id);
    if (ids.length) byTable.set(t, ids);
    for (const id of ids) all.add(id);
  }
  return { byTable, all };
}

/** A fingerprint of every row the salon has, per table: a sweep from another salon must leave it as it was. */
export async function fingerprint(owner: pg.Client, tenantId: string, tables: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of tables) {
    const r = await owner.query<{ h: string | null; n: number }>(`SELECT md5(string_agg(md5(x::text), '' ORDER BY md5(x::text))) AS h, count(*)::int AS n FROM "${t}" x WHERE tenant_id = $1`, [tenantId]);
    out[t] = `${r.rows[0]!.n}:${r.rows[0]!.h ?? ""}`;
  }
  return out;
}
