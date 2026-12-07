import { randomUUID } from "node:crypto";
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { type ImportJob, Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { type ClientImport, IMPORT_SOURCES } from "@salon/shared";
import { Queue, Worker } from "bullmq";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { connectionFromUrl } from "../../infra/queues";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "../storage/storage.provider";
import { guessDateOrder, ImportFileError, mapRow, type MappedClient, readTable, suggestColumns, type Table } from "./import-format";
import { ClientMergeService } from "./merge.service";

/** Upload limit for a client list: 50,000 rows of a typical export is about 5 MB. */
export const IMPORT_MAX_BYTES = 10 * 1024 * 1024;
const CHUNK = 500;
const QUEUE = "imports";

const SOURCE_LABEL: Record<(typeof IMPORT_SOURCES)[number], string> = {
  fresha: "Fresha import",
  vagaro: "Vagaro import",
  booksy: "Booksy import",
  mindbody: "Mindbody import",
  square: "Square import",
  generic: "Import",
};

interface Totals {
  rows: number;
  processed: number;
  created: number;
  updated: number;
  duplicates: number;
  failed: number;
  warnings: number;
  possibleDuplicates?: number;
  error?: string;
}
interface Mapping {
  headers: string[];
  columns: ClientImport["columns"];
  dateOrder: ClientImport["dateOrder"];
  onExisting: ClientImport["onExisting"];
  fileName: string | null;
}
interface ReportLine {
  row: number;
  result: "failed" | "duplicate" | "warning";
  reason: string;
  clientId?: string;
}
type JobData = { tenantId: string; userId: string; importId: string };

const bad = (message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { file: [message] } });
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Import not found" });

const csvCell = (v: string) => {
  // A cell starting with = + - @ would run as a formula when the report is opened in Excel.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * Client import (PLAN.md §6, job `import.run` in §8): the upload is checked and stored at once, then a BullMQ job
 * creates the clients in chunks of 500, reporting progress over Socket.IO, and leaves a CSV report of the rows it
 * couldn't use. The queue runs in the API process for now (the worker app has no database or storage access yet);
 * the job carries only ids, so moving it to apps/worker later changes no data.
 */
@Injectable()
export class ClientImportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("ClientImport");
  private queue?: Queue<JobData>;
  private worker?: Worker<JobData>;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    @Inject(ENV) private readonly env: Env,
    private readonly merge: ClientMergeService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleInit() {
    const connection = connectionFromUrl(this.env.REDIS_URL);
    this.queue = new Queue<JobData>(QUEUE, { connection, prefix: this.env.QUEUE_PREFIX, defaultJobOptions: { attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 } });
    this.worker = new Worker<JobData>(QUEUE, (job) => this.run(job.data), { connection, prefix: this.env.QUEUE_PREFIX, concurrency: 1 });
    this.worker.on("error", (err) => this.log.error(`import worker: ${String(err)}`));
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }

  private tx<T>(tenantId: string, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, tenantId, fn, { userId });
  }

  private async country(tx: Tx, tenantId: string) {
    return (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } })).country;
  }

  private async table(file: Buffer | null): Promise<Table> {
    if (!file || file.length === 0) throw bad("Choose a file to import");
    if (file.length > IMPORT_MAX_BYTES) throw bad("A file can be at most 10 MB");
    try {
      return await readTable(file);
    } catch (err) {
      if (err instanceof ImportFileError) throw bad(err.message);
      throw err;
    }
  }

  private out(j: ImportJob) {
    const m = j.mapping as unknown as Partial<Mapping>;
    return {
      id: j.id,
      source: j.source,
      status: j.status,
      fileName: m.fileName ?? null,
      onExisting: m.onExisting ?? "skip",
      totals: j.totals as unknown as Totals,
      hasReport: Boolean(j.errorsUrl),
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
    };
  }

  /** Step 1: what's in the file, and which column we think holds what. Nothing is saved. */
  async preview(a: TenantAuth, file: Buffer | null) {
    const t = await this.table(file);
    const country = await this.tx(a.tenantId, a.userId, (tx) => this.country(tx, a.tenantId));
    const columns = suggestColumns(t.headers);
    const bi = columns.indexOf("birthday");
    const dateOrder = guessDateOrder(bi >= 0 ? t.rows.map((r) => r[bi] ?? "") : [], country);
    return { format: t.format, rows: t.rows.length, headers: t.headers, sample: t.rows.slice(0, 5), columns, dateOrder, country };
  }

  /** Step 2: store the file and queue the import with the mapping the person confirmed. */
  async start(a: TenantAuth, file: Buffer | null, fileName: string | null, d: ClientImport) {
    const t = await this.table(file);
    if (d.columns.length !== t.headers.length)
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "The column choices don't match the file; preview it again", fields: { columns: ["The column choices don't match the file"] } });
    const id = randomUUID();
    const key = `${PRIVATE_PREFIX}tenants/${a.tenantId}/imports/${id}.${t.format}`;
    await this.storage.upload({ key, body: file!, contentType: t.format === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "text/csv", contentLength: file!.length, metadata: { tenant: a.tenantId } });
    const mapping: Mapping = { headers: t.headers, columns: d.columns, dateOrder: d.dateOrder, onExisting: d.onExisting, fileName: fileName ? fileName.slice(0, 200) : null };
    const totals: Totals = { rows: t.rows.length, processed: 0, created: 0, updated: 0, duplicates: 0, failed: 0, warnings: 0 };
    let row: ImportJob;
    try {
      row = await this.tx(a.tenantId, a.userId, async (tx) => {
        const j = await tx.importJob.create({
          data: { id, tenantId: a.tenantId, type: "clients", source: d.source, fileUrl: key, mapping: mapping as unknown as Prisma.InputJsonValue, totals: totals as unknown as Prisma.InputJsonValue },
        });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "client.import.start", entity: "import_job", entityId: id, ip: a.ip, diff: { source: d.source, rows: t.rows.length, onExisting: d.onExisting } });
        return j;
      });
    } catch (err) {
      await this.storage.delete(key).catch(() => undefined);
      throw err;
    }
    try {
      await this.queue!.add("import.run", { tenantId: a.tenantId, userId: a.userId, importId: id }, { jobId: id });
    } catch (err) {
      this.log.error(`could not queue import ${id}: ${String(err)}`);
      await this.finish(a.tenantId, a.userId, id, "failed", { ...totals, error: "The import could not be started; try again" });
      throw new ServiceUnavailableException({ code: "UNAVAILABLE", message: "The import could not be started; try again in a minute" });
    }
    return this.out(row);
  }

  list(a: TenantAuth) {
    return this.tx(a.tenantId, a.userId, async (tx) => {
      const rows = await tx.importJob.findMany({ where: { tenantId: a.tenantId, type: "clients" }, orderBy: { createdAt: "desc" }, take: 20 });
      return { data: rows.map((j) => this.out(j)) };
    });
  }

  async get(a: TenantAuth, id: string) {
    const j = await this.tx(a.tenantId, a.userId, (tx) => tx.importJob.findFirst({ where: { tenantId: a.tenantId, id, type: "clients" } }));
    if (!j) throw notFound();
    return this.out(j);
  }

  /** The CSV of rows that failed, were already clients, or came in with a warning. */
  async report(a: TenantAuth, id: string): Promise<Buffer> {
    const j = await this.tx(a.tenantId, a.userId, (tx) => tx.importJob.findFirst({ where: { tenantId: a.tenantId, id, type: "clients" } }));
    if (!j?.errorsUrl || !j.errorsUrl.startsWith(`${PRIVATE_PREFIX}tenants/${a.tenantId}/`)) throw notFound();
    const body = await this.storage.read(j.errorsUrl);
    if (!body) throw notFound();
    return body;
  }

  /* ---------------- the job ---------------- */

  private async finish(tenantId: string, userId: string, id: string, status: "completed" | "failed", totals: Totals, reportKey?: string | null) {
    await this.tx(tenantId, userId, async (tx) => {
      await tx.importJob.update({ where: { id }, data: { status, totals: totals as unknown as Prisma.InputJsonValue, ...(reportKey !== undefined ? { errorsUrl: reportKey } : {}) } });
      await this.audit.write(tx, { tenantId, userId, action: status === "completed" ? "client.import" : "client.import.fail", entity: "import_job", entityId: id, diff: totals as unknown as Prisma.InputJsonValue });
    });
    this.realtime.toTenant(tenantId, "imports.changed", { id, status, totals });
  }

  /** Runs one import. Safe to run again after a crash: it carries on from the last chunk it saved. */
  async run({ tenantId, userId, importId }: JobData): Promise<void> {
    const j = await this.tx(tenantId, userId, (tx) => tx.importJob.findFirst({ where: { tenantId, id: importId } }));
    if (!j) {
      this.log.warn(`import ${importId} not found: is another environment using QUEUE_PREFIX "${this.env.QUEUE_PREFIX}" on this Redis?`);
      return;
    }
    if (j.status === "completed" || j.status === "failed") return;
    const m = j.mapping as unknown as Mapping;
    const totals = { ...(j.totals as unknown as Totals) };
    try {
      await this.tx(tenantId, userId, (tx) => tx.importJob.update({ where: { id: importId }, data: { status: "running" } }));
      const file = await this.storage.read(j.fileUrl);
      if (!file) throw new ImportFileError("The uploaded file is missing; upload it again");
      const table = await readTable(file);
      const country = await this.tx(tenantId, userId, (tx) => this.country(tx, tenantId));
      const opts = { columns: m.columns, dateOrder: m.dateOrder, country, defaultSource: SOURCE_LABEL[j.source] };
      const mapped = table.rows.map((cells, i) => mapRow(cells, i + 2, opts));

      // The first row with a phone number wins; later rows with the same number are duplicates within the file.
      const firstWithPhone = new Map<string, number>();
      const report: ReportLine[] = [];
      for (const r of mapped) {
        for (const w of r.warnings) report.push({ row: r.row, result: "warning", reason: w });
        if (!r.client) {
          report.push({ row: r.row, result: "failed", reason: r.errors.join("; ") });
          continue;
        }
        const p = r.client.phone;
        if (p && firstWithPhone.has(p)) {
          report.push({ row: r.row, result: "duplicate", reason: `Same phone as row ${firstWithPhone.get(p)}` });
          r.client = null;
        } else if (p) firstWithPhone.set(p, r.row);
      }
      // Counted for the whole file once, so a resumed run doesn't count them twice.
      totals.failed = mapped.filter((r) => r.errors.length).length;
      totals.warnings = report.filter((l) => l.result === "warning").length;
      if (totals.processed === 0) totals.duplicates = report.filter((l) => l.result === "duplicate").length;

      const createdIds: string[] = [];
      for (let start = totals.processed; start < mapped.length; start += CHUNK) {
        const chunk = mapped.slice(start, start + CHUNK);
        await this.tx(tenantId, userId, async (tx) => {
          // One import at a time per salon, and not at the same moment as a merge rewrites clients.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:client-import`}, 0))`;
          const res = await this.saveChunk(tx, tenantId, m.onExisting, chunk.filter((r): r is typeof r & { client: MappedClient } => r.client !== null));
          totals.created += res.created.length;
          totals.updated += res.updated;
          totals.duplicates += res.duplicates.length;
          createdIds.push(...res.created);
          report.push(...res.duplicates);
          totals.processed = Math.min(start + CHUNK, mapped.length);
          await tx.importJob.update({ where: { id: importId }, data: { totals: totals as unknown as Prisma.InputJsonValue } });
        });
        this.realtime.toTenant(tenantId, "imports.changed", { id: importId, status: "running", totals });
      }

      totals.possibleDuplicates = await this.tx(tenantId, userId, async (tx) => (await this.merge.pairs(tx, tenantId, createdIds)).length);
      const reportKey = report.length ? await this.writeReport(tenantId, importId, table, report) : null;
      await this.finish(tenantId, userId, importId, "completed", totals, reportKey);
      this.realtime.toTenant(tenantId, "clients.changed", {});
    } catch (err) {
      if (!(err instanceof ImportFileError)) this.log.error(`import ${importId} failed: ${err instanceof Error ? err.stack : String(err)}`);
      await this.finish(tenantId, userId, importId, "failed", { ...totals, error: err instanceof ImportFileError ? err.message : "Something went wrong while importing" }).catch((e: unknown) =>
        this.log.error(`could not mark import ${importId} failed: ${String(e)}`),
      );
    }
  }

  /** Saves up to 500 rows in one transaction. A phone that already belongs to a client is a duplicate (or fills that client in). */
  private async saveChunk(tx: Tx, tenantId: string, onExisting: Mapping["onExisting"], rows: { row: number; client: MappedClient }[]) {
    const created: string[] = [];
    const duplicates: ReportLine[] = [];
    let updated = 0;
    const phones = rows.map((r) => r.client.phone).filter((p): p is string => Boolean(p));
    const existing = new Map(
      (await tx.client.findMany({ where: { tenantId, deletedAt: null, phoneE164: { in: phones } } })).map((c) => [c.phoneE164!, c] as const),
    );
    const tagsFor = new Map<string, string[]>(); // client id → tag names

    const fresh: { id: string; row: number; client: MappedClient }[] = [];
    for (const r of rows) {
      const old = r.client.phone ? existing.get(r.client.phone) : undefined;
      if (!old) {
        fresh.push({ id: randomUUID(), ...r });
        continue;
      }
      if (onExisting === "fill") {
        const c = r.client;
        const data: Prisma.ClientUpdateInput = {};
        if (!old.lastName && c.lastName) data.lastName = c.lastName;
        if (!old.email && c.email) data.email = c.email;
        if (old.gender === "unspecified" && c.gender !== "unspecified") data.gender = c.gender;
        if (!old.birthday && c.birthday) data.birthday = new Date(`${c.birthday}T00:00:00Z`);
        if (!old.address && c.address) data.address = c.address;
        if (!old.notes && c.notes) data.notes = c.notes;
        if (Object.keys(data).length || c.tags.length) {
          if (Object.keys(data).length) await tx.client.update({ where: { id: old.id }, data });
          tagsFor.set(old.id, c.tags);
          updated++;
          continue;
        }
      }
      duplicates.push({ row: r.row, result: "duplicate", reason: `Already a client: ${[old.firstName, old.lastName].filter(Boolean).join(" ")}`, clientId: old.id });
    }

    if (fresh.length) {
      // ON CONFLICT DO NOTHING: a client added by hand with the same phone a moment ago wins, and the row is a duplicate.
      const saved = await tx.client.createManyAndReturn({
        data: fresh.map((r) => ({
          id: r.id,
          tenantId,
          firstName: r.client.firstName,
          lastName: r.client.lastName,
          phoneE164: r.client.phone,
          email: r.client.email,
          gender: r.client.gender,
          birthday: r.client.birthday ? new Date(`${r.client.birthday}T00:00:00Z`) : null,
          address: r.client.address,
          notes: r.client.notes,
          source: r.client.source,
          optInMarketing: r.client.optInMarketing,
        })),
        skipDuplicates: true,
        select: { id: true },
      });
      const ok = new Set(saved.map((s) => s.id));
      for (const r of fresh) {
        if (ok.has(r.id)) {
          created.push(r.id);
          tagsFor.set(r.id, r.client.tags);
        } else duplicates.push({ row: r.row, result: "duplicate", reason: "Already a client with this phone" });
      }
    }

    await this.applyTags(tx, tenantId, tagsFor);
    return { created, updated, duplicates };
  }

  /** Tags by name, matched ignoring case to the salon's tags; new names become new tags. */
  private async applyTags(tx: Tx, tenantId: string, tagsFor: Map<string, string[]>) {
    const first = new Map<string, string>();
    for (const n of [...tagsFor.values()].flat()) if (!first.has(n.toLowerCase())) first.set(n.toLowerCase(), n);
    const names = [...first.entries()];
    if (!names.length) return;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:tag-names`}, 0))`;
    const have = await tx.tag.findMany({ where: { tenantId, deletedAt: null, OR: names.map(([, n]) => ({ name: { equals: n, mode: "insensitive" as const } })) } });
    const id = new Map(have.map((t) => [t.name.toLowerCase(), t.id] as const));
    const missing = names.filter(([k]) => !id.has(k));
    if (missing.length) {
      const made = await tx.tag.createManyAndReturn({ data: missing.map(([, n]) => ({ tenantId, name: n })), select: { id: true, name: true } });
      for (const t of made) id.set(t.name.toLowerCase(), t.id);
    }
    const links = [...tagsFor.entries()].flatMap(([clientId, ns]) => ns.map((n) => ({ tenantId, clientId, tagId: id.get(n.toLowerCase())! })));
    if (links.length) await tx.clientTag.createMany({ data: links, skipDuplicates: true });
  }

  private async writeReport(tenantId: string, importId: string, table: Table, report: ReportLine[]) {
    const order = { failed: 0, duplicate: 1, warning: 2 };
    const lines = [...report].sort((x, y) => x.row - y.row || order[x.result] - order[y.result]);
    const label = { failed: "Not imported", duplicate: "Already a client", warning: "Imported with a warning" };
    const out = [["Row", "Result", "Reason", "Existing client id", ...table.headers].map(csvCell).join(",")];
    for (const l of lines) out.push([String(l.row), label[l.result], l.reason, l.clientId ?? "", ...(table.rows[l.row - 2] ?? [])].map(csvCell).join(","));
    const body = Buffer.from(`\uFEFF${out.join("\r\n")}\r\n`, "utf8");
    const key = `${PRIVATE_PREFIX}tenants/${tenantId}/imports/${importId}-report.csv`;
    await this.storage.upload({ key, body, contentType: "text/csv; charset=utf-8", contentLength: body.length, metadata: { tenant: tenantId } });
    return key;
  }
}
