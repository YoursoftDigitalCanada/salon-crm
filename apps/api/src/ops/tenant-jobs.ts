// Phase 17 review (Dev B; p17-devB-decisions.md D50-D60): the heavy, salon-wide jobs of a salon's data lifecycle, out of
// the API's request path. They run in the tenant jobs runner (dist/ops/tenant-jobs-cli.js, the `tenant-worker` compose
// service: the API image, so the salons' storage is the API's own StorageModule, Dev A's driver unchanged), or inside the
// API process in development and tests (TENANT_JOBS_IN_API).
//   - export: every table of a salon streamed table by table in batches (a cursor in one REPEATABLE READ snapshot) to
//     files in a temporary folder, zipped as a stream into a temporary file, then uploaded. Memory stays near one batch
//     plus one stored file; the upload still reads the finished zip (StorageProvider.upload takes a Buffer; D58).
//   - purge: a deleted salon erased once its restore window is over; the job retries (5 attempts, exponential backoff),
//     and one that runs early (a restore window made longer) puts itself back for the right day.
//   - the daily sweep: every salon past its window is purged even if its job was lost (Redis) or the database was
//     restored from a backup; data exports older than EXPORT_KEEP_DAYS are deleted; platform invoices of purged salons
//     past their 6 years are deleted; and the count of salons overdue for a purge is published as a metric.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Prisma, type PrismaClient, type Tx, withTenant, withUser } from "@salon/db";
import { type ConnectionOptions, DelayedError, type Job, Queue, Worker } from "bullmq";
import JSZip from "jszip";
import { decrypt } from "../common/crypto";
import { csvCell } from "../modules/clients/export.service";
import { PRIVATE_PREFIX, type StorageProvider } from "../modules/storage/storage.provider";

export const EXPORT_TYPE = "tenant.zip";
export const EXPORT_QUEUE = "tenant-exports";
export const PURGE_QUEUE = "tenant-purge";
export const MAINTENANCE_QUEUE = "tenant-maintenance";
const DAY_MS = 86_400_000;
/** Finished archives are deleted after this many days (to be confirmed with the owner, D57). */
export const EXPORT_KEEP_DAYS = 7;
/** A queued or running export older than this is marked failed when the owner asks for a new one (a crashed runner). */
export const EXPORT_STALE_MS = 2 * 3600_000;
/** Platform invoices of a purged salon are kept this long (tax records; 6 years to be confirmed with an accountant, CRA). */
export const INVOICE_KEEP_YEARS = 6;
/** Files (client photos, documents, signatures, logo) go in the archive up to this many bytes; the rest are listed. */
export const FILES_MAX_BYTES = 500 * 1024 * 1024;
const BATCH = 1000;
/**
 * Columns never exported: encrypted provider keys and tokens, password and token hashes, push keys, and the AI's
 * embedding vectors (rebuilt from the documents, meaningless outside the app).
 */
export const SECRET_COLUMN = /(_enc$|_hash$|secret|token|password|pepper|^keys$|^embedding$)/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ExportData = { tenantId: string; userId: string; exportId: string };
export type PurgeData = { tenantId: string };
export type MaintenanceData = { kind: "sweep" | "overdue" };
export interface ExportTotals {
  tables?: number;
  rows?: number;
  files?: number;
  filesSkipped?: number;
  bytes?: number;
  error?: string;
  expired?: boolean;
}

export interface TenantJobsDeps {
  /** The app's own pool: audit records written as a person (withUser). */
  prisma: PrismaClient;
  /**
   * The long-query pool for whole-salon reads and deletes. As the worker's login (app_worker) it can also run the
   * cross-salon functions of the sweep and the purge's user clean-up; as app_user those steps are skipped with a warning.
   */
  bulk: PrismaClient;
  storage: StorageProvider;
  purgeDays: number;
  /** ENCRYPTION_KEY: to read a stylist's Google refresh token and give it back to Google on a purge. */
  encryptionKey?: string;
  googleRevokeUrl?: string;
  /** Ends a salon's platform subscription at once at its provider (Stripe / Razorpay, or the fake driver). */
  cancelSubscription: (provider: string, subscriptionId: string) => Promise<void>;
  /** Tells the salon's dashboards (the API's realtime room, or the relay channel from the runner). */
  publish: (tenantId: string, event: "tenant.export.changed", payload: Record<string, unknown>) => void | Promise<void>;
  log: { log(m: string): void; warn(m: string): void; error(m: string): void };
  fetch?: typeof fetch;
}

export const day = (d: Date) => d.toISOString().slice(0, 10);

/** Only this salon's own objects are ever read into an export or deleted by a purge. */
export function ownKey(tenantId: string, key: string): boolean {
  return key.startsWith(`tenants/${tenantId}/`) || key.startsWith(`${PRIVATE_PREFIX}tenants/${tenantId}/`);
}

export function clean(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([k]) => !SECRET_COLUMN.test(k)));
}

const cell = (v: unknown) => csvCell(v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v) : (v as string | number | boolean));
const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** A file written in pieces, waiting for the disk when it is behind (so memory stays flat). */
class Sink {
  private readonly out;
  constructor(path: string) {
    this.out = createWriteStream(path);
  }
  async write(s: string) {
    if (!this.out.write(s)) await once(this.out, "drain");
  }
  async close() {
    this.out.end();
    await once(this.out, "finish");
  }
}

export function readme(salon: string): string {
  return [
    `All of ${salon || "the salon"}'s data, exported ${day(new Date())}.`,
    "",
    "salon.json      the salon's settings",
    "team.json       the people with access (name, email, role)",
    "tables/*.json   every table of the salon, one file each (the same data as .csv for spreadsheets)",
    "files/          client files, photos, consent signatures, the logo and documents uploaded for the AI",
    "manifest.json   how many rows each table has",
    "",
    "Left out on purpose: passwords, sign-in tokens, and the keys of connected services (payments, WhatsApp, Google),",
    "which are encrypted and only usable inside the app; and the AI's search vectors, which are rebuilt from documents.",
    "",
  ].join("\n");
}

const isPermissionDenied = (err: unknown) => typeof err === "object" && err !== null && /42501|permission denied/i.test(`${(err as { code?: unknown }).code ?? ""} ${String((err as { message?: unknown }).message ?? "")}`);

export class TenantJobs {
  constructor(private readonly d: TenantJobsDeps) {}

  private async audit(tx: Tx, e: { tenantId: string | null; userId: string | null; action: string; entity: string; entityId?: string | null; diff?: Prisma.InputJsonValue }) {
    await tx.auditLog.createMany({ data: [{ tenantId: e.tenantId, userId: e.userId, impersonatorId: null, action: e.action, entity: e.entity, entityId: e.entityId ?? null, diff: e.diff }] });
  }

  /* ------------------------------------------------------------------ export */

  async finishExport(tenantId: string, userId: string, id: string, status: "completed" | "failed", totals: ExportTotals, fileUrl?: string) {
    await withTenant(
      this.d.prisma,
      tenantId,
      async (tx) => {
        await tx.exportJob.update({ where: { id }, data: { status, totals: totals as unknown as Prisma.InputJsonValue, ...(fileUrl ? { fileUrl } : {}) } });
        await this.audit(tx, { tenantId, userId, action: status === "completed" ? "tenant.export" : "tenant.export.fail", entity: "export_job", entityId: id, diff: totals as unknown as Prisma.InputJsonValue });
      },
      { userId },
    );
    try {
      await this.d.publish(tenantId, "tenant.export.changed", { id, status, totals: totals as unknown as Record<string, unknown> });
    } catch {
      // the dashboard also polls; a lost notice only delays it
    }
  }

  /** The salon's tables (every base table with a tenant_id column) and their columns, in order, without secret ones. */
  private async tables(tx: Tx): Promise<{ table: string; columns: string[]; secret: string[] }[]> {
    const rows = await tx.$queryRaw<{ t: string; c: string }[]>`
      SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND EXISTS (
        SELECT 1 FROM information_schema.columns k WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'tenant_id')
      ORDER BY c.table_name, c.ordinal_position`;
    const out = new Map<string, { columns: string[]; secret: string[] }>();
    for (const r of rows) {
      const t = out.get(r.t) ?? { columns: [], secret: [] };
      (SECRET_COLUMN.test(r.c) ? t.secret : t.columns).push(r.c);
      out.set(r.t, t);
    }
    return [...out].map(([table, t]) => ({ table, ...t }));
  }

  async runExport({ tenantId, userId, exportId }: ExportData): Promise<void> {
    const j = await withTenant(this.d.prisma, tenantId, (tx) => tx.exportJob.findFirst({ where: { tenantId, id: exportId } }), { userId });
    if (!j) {
      this.d.log.warn(`tenant export ${exportId} not found: is another environment using the same QUEUE_PREFIX on this Redis?`);
      return;
    }
    if (j.status === "completed" || j.status === "failed") return;
    const dir = await mkdtemp(join(tmpdir(), "salon-export-"));
    try {
      await withTenant(this.d.prisma, tenantId, (tx) => tx.exportJob.update({ where: { id: exportId }, data: { status: "running" } }), { userId });
      const zip = new JSZip();
      const counts: Record<string, number> = {};
      const fileKeys: string[] = [];
      let salonName = "";
      let logo: string | null = null;
      let n = 0;
      const tmp = () => join(dir, `part-${++n}`);
      // One read-only snapshot of the whole salon, as the app's own role (row-level security keeps it to this salon).
      await withTenant(
        this.d.bulk,
        tenantId,
        async (tx) => {
          const salon = await tx.$queryRaw<{ r: Record<string, unknown> }[]>`SELECT to_jsonb(t) AS r FROM tenants t WHERE t.id = ${tenantId}::uuid`;
          const s = clean(salon[0]!.r);
          salonName = String(s.name ?? "");
          logo = s.logo_url ? this.d.storage.keyFromUrl(String(s.logo_url)) : null;
          zip.file("salon.json", JSON.stringify(s, null, 2));
          const team = await tx.membership.findMany({ where: { tenantId }, include: { user: { select: { name: true, email: true, phone: true, locale: true } } }, orderBy: { createdAt: "asc" } });
          zip.file("team.json", JSON.stringify(team.map((m) => ({ id: m.id, role: m.role, status: m.status, staffId: m.staffId, name: m.user.name, email: m.user.email, phone: m.user.phone, locale: m.user.locale, createdAt: m.createdAt })), null, 2));
          if (!UUID.test(tenantId)) throw new Error("bad salon id");
          for (const { table, columns, secret } of await this.tables(tx)) {
            // A cursor reads the table in batches; the salon id is a checked uuid, written into the statement because
            // DECLARE takes no bind parameters. Secret columns are left out in SQL, so they never reach this process.
            const cur = `export_${n + 1}`;
            const drop = secret.length ? ` - ARRAY[${secret.map((c) => `'${c.replace(/'/g, "''")}'`).join(", ")}]::text[]` : "";
            await tx.$executeRawUnsafe(`DECLARE ${cur} NO SCROLL CURSOR FOR SELECT to_jsonb(x)${drop} AS r FROM public.${quoteIdent(table)} x WHERE x.tenant_id = '${tenantId}'::uuid`);
            let json: Sink | null = null;
            let csv: Sink | null = null;
            let jsonPath = "";
            let csvPath = "";
            let rows = 0;
            for (;;) {
              const batch = await tx.$queryRawUnsafe<{ r: Record<string, unknown> }[]>(`FETCH ${BATCH} FROM ${cur}`);
              if (!batch.length) break;
              if (!json || !csv) {
                jsonPath = tmp();
                csvPath = tmp();
                json = new Sink(jsonPath);
                csv = new Sink(csvPath);
                await json.write("[\n");
                await csv.write(`\uFEFF${columns.map((c) => csvCell(c)).join(",")}\r\n`);
              }
              for (const { r } of batch) {
                await json.write(`${rows ? ",\n" : ""}${JSON.stringify(r)}`);
                await csv.write(`${columns.map((c) => cell(r[c])).join(",")}\r\n`);
                rows++;
              }
            }
            await tx.$executeRawUnsafe(`CLOSE ${cur}`);
            counts[table] = rows;
            if (json && csv) {
              await json.write("\n]\n");
              await json.close();
              await csv.close();
              zip.file(`tables/${table}.json`, createReadStream(jsonPath));
              zip.file(`tables/${table}.csv`, createReadStream(csvPath));
            }
          }
          for (const f of await tx.clientFile.findMany({ where: { tenantId }, select: { url: true } })) fileKeys.push(f.url);
          for (const f of await tx.consentSignature.findMany({ where: { tenantId }, select: { signatureUrl: true } })) fileKeys.push(f.signatureUrl);
          // Phase 18D: documents uploaded for the AI's knowledge.
          for (const f of await tx.knowledgeUpload.findMany({ where: { tenantId }, select: { storageKey: true } })) fileKeys.push(f.storageKey);
        },
        { userId, timeout: 3600_000, isolationLevel: "RepeatableRead" },
      );
      if (logo) fileKeys.push(logo);
      // Stored files, one at a time, through a temporary file each (only one is in memory at once).
      let bytes = 0;
      let files = 0;
      const skipped: string[] = [];
      for (const key of [...new Set(fileKeys)]) {
        if (!ownKey(tenantId, key)) continue;
        const body = await this.d.storage.read(key).catch(() => null);
        if (!body) continue;
        if (bytes + body.length > FILES_MAX_BYTES) {
          skipped.push(key);
          continue;
        }
        bytes += body.length;
        files++;
        const p = tmp();
        await writeFile(p, body);
        zip.file(`files/${key.startsWith(PRIVATE_PREFIX) ? key.slice(PRIVATE_PREFIX.length) : key}`, createReadStream(p));
      }
      if (skipped.length) zip.file("files-not-included.txt", `These files did not fit in this archive (more than ${FILES_MAX_BYTES / 1024 / 1024} MB of files); ask support for them:\n${skipped.join("\n")}\n`);
      const rows = Object.values(counts).reduce((x, y) => x + y, 0);
      zip.file("manifest.json", JSON.stringify({ salon: salonName, tenantId, exportedAt: new Date().toISOString(), tables: counts, rows, files, filesSkipped: skipped.length }, null, 2));
      zip.file("README.txt", readme(salonName));
      const zipPath = join(dir, "export.zip");
      const out = createWriteStream(zipPath);
      zip.generateNodeStream({ type: "nodebuffer", streamFiles: true, compression: "DEFLATE", compressionOptions: { level: 6 } }).pipe(out);
      await once(out, "finish");
      const body = await readFile(zipPath);
      const key = `${PRIVATE_PREFIX}tenants/${tenantId}/data-exports/${exportId}.zip`;
      await this.d.storage.upload({ key, body, contentType: "application/zip", contentLength: body.length, metadata: { tenant: tenantId } });
      await this.finishExport(tenantId, userId, exportId, "completed", { tables: Object.keys(counts).length, rows, files, filesSkipped: skipped.length, bytes: body.length }, key);
    } catch (err) {
      this.d.log.error(`tenant export ${exportId} failed: ${err instanceof Error ? err.stack : String(err)}`);
      await this.finishExport(tenantId, userId, exportId, "failed", { error: "Something went wrong while exporting" }).catch((e: unknown) => this.d.log.error(`could not mark export ${exportId} failed: ${String(e)}`));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Daily: finished archives older than EXPORT_KEEP_DAYS are deleted from storage (the row stays, marked expired). */
  async expireExports(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - EXPORT_KEEP_DAYS * DAY_MS);
    let gone = 0;
    for (const { tenant_id } of await this.d.bulk.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM app_rpt_tenants()`) {
      const old = await withTenant(this.d.bulk, tenant_id, (tx) => tx.exportJob.findMany({ where: { tenantId: tenant_id, type: EXPORT_TYPE, fileUrl: { not: null }, createdAt: { lt: before } }, select: { id: true, fileUrl: true, totals: true } }));
      for (const e of old) {
        try {
          if (e.fileUrl && ownKey(tenant_id, e.fileUrl)) await this.d.storage.delete(e.fileUrl);
          await withTenant(this.d.bulk, tenant_id, (tx) => tx.exportJob.update({ where: { id: e.id }, data: { fileUrl: null, totals: { ...((e.totals as Record<string, unknown>) ?? {}), expired: true } as Prisma.InputJsonValue } }));
          gone++;
        } catch (err) {
          this.d.log.error(`could not expire export ${e.id}: ${String(err)}`);
        }
      }
    }
    return gone;
  }

  /* ------------------------------------------------------------------ purge */

  /** When a deleted salon may be purged (deleted_at + TENANT_PURGE_DAYS), or null: not deleted (restored) or gone. */
  async purgeDueAt(tenantId: string): Promise<Date | null> {
    const t = await withTenant(this.d.bulk, tenantId, (tx) => tx.tenant.findUnique({ where: { id: tenantId }, select: { deletedAt: true } }));
    return t?.deletedAt ? new Date(t.deletedAt.getTime() + this.d.purgeDays * DAY_MS) : null;
  }

  /**
   * Erases a deleted salon for good once its grace period is over. First what lives outside the database: its platform
   * subscription is ended at the provider (so nothing is ever charged again; a failure stops the purge, which retries),
   * its stylists' Google Calendar access is given back (best effort) and its stored files are deleted. Then, in one
   * transaction, its platform invoices are labelled with its name and id (they are kept, D53) and the tenants row is
   * deleted, which takes every row of the salon with it (each tenant_id references tenants ON DELETE CASCADE). The record
   * of the purge is kept without a salon, under the person who deleted it; then the people who belonged only to this
   * salon are deleted. Backups still hold the salon until they expire. A salon restored meanwhile, or not due, is left.
   */
  async purge(tenantId: string, now = new Date()): Promise<{ purged: boolean; files: number }> {
    const found = await withTenant(this.d.bulk, tenantId, async (tx) => {
      const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, name: true, deletedAt: true, logoUrl: true } });
      if (!t?.deletedAt || t.deletedAt.getTime() + this.d.purgeDays * DAY_MS > now.getTime()) return null;
      const deletedBy = await tx.auditLog.findFirst({ where: { tenantId, action: "tenant.delete" }, orderBy: { createdAt: "desc" }, select: { userId: true } });
      const keys = new Set<string>();
      const add = (k: string | null | undefined) => k && ownKey(tenantId, k) && keys.add(k);
      (await tx.clientFile.findMany({ where: { tenantId }, select: { url: true } })).forEach((f) => add(f.url));
      (await tx.consentSignature.findMany({ where: { tenantId }, select: { signatureUrl: true } })).forEach((f) => add(f.signatureUrl));
      (await tx.exportJob.findMany({ where: { tenantId }, select: { fileUrl: true } })).forEach((f) => add(f.fileUrl));
      (await tx.importJob.findMany({ where: { tenantId }, select: { fileUrl: true, errorsUrl: true } })).forEach((f) => (add(f.fileUrl), add(f.errorsUrl)));
      // Phase 18D: documents uploaded for the AI's knowledge (private storage).
      (await tx.knowledgeUpload.findMany({ where: { tenantId }, select: { storageKey: true } })).forEach((f) => add(f.storageKey));
      if (t.logoUrl) add(this.d.storage.keyFromUrl(t.logoUrl));
      const subs = await tx.subscription.findMany({ where: { tenantId, status: { not: "cancelled" }, providerSubscriptionId: { not: null } }, select: { provider: true, providerSubscriptionId: true } });
      const google = await tx.staff.findMany({ where: { tenantId, gcalRefreshTokenEnc: { not: null } }, select: { id: true, gcalRefreshTokenEnc: true } });
      const members = (await tx.membership.findMany({ where: { tenantId }, select: { userId: true } })).map((m) => m.userId);
      return { slug: t.slug, deletedAt: t.deletedAt, userId: deletedBy?.userId ?? null, keys: [...keys], subs, google, members };
    });
    if (!found) return { purged: false, files: 0 };

    for (const s of found.subs) await this.d.cancelSubscription(s.provider, s.providerSubscriptionId!);
    let google = 0;
    for (const g of found.google) {
      try {
        if (!this.d.encryptionKey || !this.d.googleRevokeUrl) break;
        const f = this.d.fetch ?? fetch;
        await f(this.d.googleRevokeUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: decrypt(this.d.encryptionKey, g.gcalRefreshTokenEnc!) }), signal: AbortSignal.timeout(10_000) });
        google++;
      } catch (err) {
        this.d.log.warn(`purge ${tenantId}: Google access of staff ${g.id} not given back: ${String(err)}`);
      }
    }
    let files = 0;
    for (const k of found.keys) {
      try {
        await this.d.storage.delete(k);
        files++;
      } catch (err) {
        this.d.log.error(`purge ${tenantId}: could not delete ${k}: ${String(err)}`);
      }
    }
    await withTenant(
      this.d.bulk,
      tenantId,
      async (tx) => {
        await tx.$executeRaw`UPDATE platform_invoices i SET tenant_name = t.name, tenant_ref = t.id FROM tenants t WHERE t.id = ${tenantId}::uuid AND i.tenant_id = t.id`;
        await tx.$executeRaw`DELETE FROM tenants WHERE id = ${tenantId}::uuid`;
      },
      { timeout: 600_000 },
    );
    const diff = { slug: found.slug, deletedAt: found.deletedAt.toISOString(), files, subscriptionsCancelled: found.subs.length, googleRevoked: google };
    await this.auditPurge(tenantId, found.userId, diff);
    const users = await this.deleteOrphanUsers(tenantId, found.members);
    this.d.log.log(`purged salon ${tenantId} (${found.slug}): ${files} files, ${found.subs.length} subscriptions ended, ${users} people with no other salon deleted`);
    return { purged: true, files };
  }

  /**
   * The purge's record, always written (QA item 4): no salon, the person who deleted it or no one (deleted outside the
   * app). As the worker's login through app_audit_tenant_purged; without it, as that person (withUser) when known.
   */
  private async auditPurge(tenantId: string, userId: string | null, diff: Record<string, unknown>) {
    try {
      await this.d.bulk.$executeRaw`SELECT app_audit_tenant_purged(${tenantId}::uuid, ${userId}::uuid, ${JSON.stringify(diff)}::jsonb)`;
      return;
    } catch (err) {
      if (!isPermissionDenied(err) || !userId) {
        this.d.log.error(`purge ${tenantId}: the purge record was not written: ${String(err)}`);
        return;
      }
    }
    await withUser(this.d.prisma, userId, (tx) => this.audit(tx, { tenantId: null, userId, action: "tenant.purged", entity: "tenant", entityId: tenantId, diff: diff as Prisma.InputJsonValue })).catch((err: unknown) =>
      this.d.log.error(`purge ${tenantId}: the purge record was not written: ${String(err)}`),
    );
  }

  /** The people who belonged only to the purged salon (and aren't platform staff): deleted. Needs the worker's login. */
  private async deleteOrphanUsers(tenantId: string, ids: string[]): Promise<number> {
    if (!ids.length) return 0;
    try {
      const gone = await this.d.bulk.$queryRaw<{ id: string }[]>`SELECT app_delete_orphan_users AS id FROM app_delete_orphan_users(${ids}::uuid[])`;
      return gone.length;
    } catch (err) {
      if (isPermissionDenied(err)) {
        this.d.log.warn(`purge ${tenantId}: the people of the salon were not checked (this process isn't the worker's login, DATABASE_WORKER_URL); the daily sweep does it`);
        return 0;
      }
      throw err;
    }
  }

  /* ------------------------------------------------------------------ daily sweep */

  /** Salons whose restore window ended before `cutoff`. Needs the worker's login (app_tenants_due_for_purge). */
  async duePurges(cutoff: Date): Promise<string[]> {
    return (await this.d.bulk.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM app_tenants_due_for_purge(${cutoff})`).map((r) => r.tenant_id);
  }

  /** Salons more than a day past their purge: the job and the sweep both missed them (alert: TenantPurgeOverdue). */
  async overdueCount(now = new Date()): Promise<number> {
    return (await this.duePurges(new Date(now.getTime() - (this.d.purgeDays + 1) * DAY_MS))).length;
  }

  async sweep(now = new Date()): Promise<{ purged: number; failed: number; exportsExpired: number; invoicesExpired: number; overdue: number }> {
    let purged = 0;
    let failed = 0;
    for (const id of await this.duePurges(new Date(now.getTime() - this.d.purgeDays * DAY_MS))) {
      try {
        if ((await this.purge(id, now)).purged) purged++;
      } catch (err) {
        failed++;
        this.d.log.error(`sweep: purge of ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const exportsExpired = await this.expireExports(now);
    const cutoff = new Date(now);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - INVOICE_KEEP_YEARS);
    const invoicesExpired = (await this.d.bulk.$queryRaw<{ n: number }[]>`SELECT app_expire_orphan_invoices(${cutoff}) AS n`)[0]?.n ?? 0;
    const overdue = await this.overdueCount(now);
    this.d.log.log(`tenant sweep: ${purged} salons purged, ${failed} failed, ${exportsExpired} exports expired, ${invoicesExpired} old invoices deleted, ${overdue} overdue`);
    return { purged, failed, exportsExpired, invoicesExpired, overdue };
  }
}

/* ------------------------------------------------------------------ queues */

/** A purge job: retried 5 times with exponential backoff (1 min, 2, 4, 8, 16); its id lets a restore remove it. */
export function purgeJobOptions(tenantId: string, delayMs: number) {
  return { jobId: `purge-${tenantId}`, delay: Math.max(0, delayMs), attempts: 5, backoff: { type: "exponential" as const, delay: 60_000 }, removeOnComplete: true, removeOnFail: 100 };
}

export interface TenantJobQueues {
  exportQueue: Queue<ExportData>;
  purgeQueue: Queue<PurgeData>;
  maintenanceQueue?: Queue<MaintenanceData>;
  close(): Promise<void>;
}

/** The purge job: purges when due; early (the window changed), it moves itself to the due time (same job id). */
export async function runPurgeJob(jobs: TenantJobs, job: Pick<Job<PurgeData>, "data" | "moveToDelayed">, token?: string, now = new Date()) {
  const due = await jobs.purgeDueAt(job.data.tenantId);
  if (!due) return { purged: false, files: 0 };
  if (due.getTime() > now.getTime()) {
    await job.moveToDelayed(due.getTime(), token);
    throw new DelayedError();
  }
  return jobs.purge(job.data.tenantId, now);
}

/**
 * Starts the workers of the export and purge queues (and, in the runner, the maintenance queue: the daily sweep at
 * 08:00 UTC and the hourly overdue count). `onOverdue` receives the count (the runner's metric).
 */
export function startTenantJobWorkers(
  connection: ConnectionOptions,
  prefix: string,
  jobs: TenantJobs,
  opts: { maintenance?: boolean; onOverdue?: (n: number) => void; log?: (m: string) => void } = {},
): TenantJobQueues & { ready: Promise<void> } {
  const log = opts.log ?? console.error;
  const exportQueue = new Queue<ExportData>(EXPORT_QUEUE, { connection, prefix, defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 } });
  const purgeQueue = new Queue<PurgeData>(PURGE_QUEUE, { connection, prefix });
  const exportWorker = new Worker<ExportData>(EXPORT_QUEUE, (job) => jobs.runExport(job.data), { connection, prefix, concurrency: 1 });
  const purgeWorker = new Worker<PurgeData>(PURGE_QUEUE, (job, token) => runPurgeJob(jobs, job, token), { connection, prefix, concurrency: 1 });
  const closers: (() => Promise<unknown>)[] = [() => exportWorker.close(), () => purgeWorker.close(), () => exportQueue.close(), () => purgeQueue.close()];
  let closing = false;
  const report = (what: string) => (err: Error) => {
    if (closing && /Connection is closed/.test(err.message)) return;
    log(`[tenant-jobs] ${what}: ${String(err)}`);
  };
  exportQueue.on("error", report("export queue"));
  purgeQueue.on("error", report("purge queue"));
  exportWorker.on("error", report("export worker"));
  purgeWorker.on("error", report("purge worker"));
  purgeWorker.on("failed", (job, err) => log(`[tenant-jobs] purge of ${job?.data.tenantId ?? "?"} failed (attempt ${job?.attemptsMade ?? "?"} of 5): ${err.message}`));
  let maintenanceQueue: Queue<MaintenanceData> | undefined;
  let ready: Promise<void> = Promise.resolve();
  if (opts.maintenance) {
    const mq = new Queue<MaintenanceData>(MAINTENANCE_QUEUE, { connection, prefix, defaultJobOptions: { attempts: 2, backoff: { type: "exponential", delay: 300_000 }, removeOnComplete: 100, removeOnFail: 100 } });
    maintenanceQueue = mq;
    const mw = new Worker<MaintenanceData>(
      MAINTENANCE_QUEUE,
      async (job) => {
        const n = job.data.kind === "sweep" ? (await jobs.sweep()).overdue : await jobs.overdueCount();
        opts.onOverdue?.(n);
        return { overdue: n };
      },
      { connection, prefix, concurrency: 1 },
    );
    mq.on("error", report("maintenance queue"));
    mw.on("error", report("maintenance worker"));
    mw.on("failed", (job, err) => log(`[tenant-jobs] ${job?.data.kind ?? "?"} failed: ${err.message}`));
    closers.unshift(() => mw.close());
    closers.push(() => mq.close());
    ready = (async () => {
      await mq.upsertJobScheduler("tenant-sweep", { pattern: "0 8 * * *", tz: "UTC" }, { name: "sweep", data: { kind: "sweep" } });
      await mq.upsertJobScheduler("tenant-overdue", { every: 3600_000 }, { name: "overdue", data: { kind: "overdue" } });
    })();
  }
  return {
    exportQueue,
    purgeQueue,
    maintenanceQueue,
    ready,
    async close() {
      closing = true;
      for (const c of closers) await c().catch(() => undefined);
    },
  };
}
