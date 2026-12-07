import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { type ExportJob, type Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { ClientExport, ClientFilter } from "@salon/shared";
import ExcelJS from "exceljs";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "../storage/storage.provider";
import { ClientsService } from "./clients.service";

const QUEUE = "exports";
const PAGE = 1000;
type Format = ClientExport["format"];
type JobData = { tenantId: string; userId: string; exportId: string };
interface Params {
  format: Format;
  ids?: string[];
  filter?: ClientFilter;
  segmentId?: string;
}
interface Totals {
  rows?: number;
  error?: string;
}

const TYPES: Record<Format, string> = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  json: "application/json; charset=utf-8",
};
const notFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Export not found" });

/** The columns, in order: a header and how to read it from a client. */
type Row = Prisma.ClientGetPayload<{ include: { clientTags: { include: { tag: true } }; preferredStaff: { select: { name: true } } } }>;
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");
const COLUMNS: [header: string, key: string, get: (c: Row) => string | number | boolean | null][] = [
  ["Client ID", "id", (c) => c.id],
  ["First name", "firstName", (c) => c.firstName],
  ["Last name", "lastName", (c) => c.lastName],
  ["Phone", "phone", (c) => c.phoneE164],
  ["Email", "email", (c) => c.email],
  ["Gender", "gender", (c) => c.gender],
  ["Birthday", "birthday", (c) => (c.birthday ? day(c.birthday) : null)],
  ["Address", "address", (c) => c.address],
  ["Tags", "tags", (c) => c.clientTags.map((t) => t.tag.name).join(", ")],
  ["Notes", "notes", (c) => c.notes],
  ["Source", "source", (c) => c.source],
  ["Preferred stylist", "preferredStaff", (c) => c.preferredStaff?.name ?? null],
  ["Marketing opt-in", "optInMarketing", (c) => c.optInMarketing],
  ["WhatsApp opt-in", "optInWhatsapp", (c) => c.optInWhatsapp],
  ["SMS opt-in", "optInSms", (c) => c.optInSms],
  ["Email opt-in", "optInEmail", (c) => c.optInEmail],
  ["Visits", "visits", (c) => c.visitsCount],
  ["Total spent", "totalSpent", (c) => Number(c.totalSpent.toFixed(2))],
  ["Last visit", "lastVisitAt", (c) => (c.lastVisitAt ? c.lastVisitAt.toISOString() : null)],
  ["No-shows", "noShows", (c) => c.noShowCount],
  ["Loyalty points", "loyaltyPoints", (c) => c.loyaltyPoints],
  ["Client since", "createdAt", (c) => c.createdAt.toISOString()],
];

/** A CSV cell; text starting with = + - @ gets a leading ' so a spreadsheet shows it instead of running it as a formula. */
export const csvCell = (v: string | number | boolean | null) => {
  if (v === null) return "";
  if (typeof v !== "string") return String(v);
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * Client export (PLAN.md §6 "Export CSV/Excel/JSON", job `export.run` in §8). The request is checked and stored, a
 * BullMQ job writes the file under private/ in pages of 1,000, and the person downloads it through the API. Needs
 * clients.export and clients.view: an export is everyone's data, so a staff member who sees only their own clients
 * never gets one, whatever they were granted.
 */
@Injectable()
export class ClientExportService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("ClientExport");
  private q?: OpenQueue<JobData>;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    @Inject(ENV) private readonly env: Env,
    private readonly clients: ClientsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleInit() {
    this.q = openQueue<JobData>(this.env, QUEUE, (d) => this.run(d), this.log);
  }

  async onModuleDestroy() {
    await this.q?.close();
  }

  private tx<T>(tenantId: string, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, tenantId, fn, { userId });
  }

  private out(j: ExportJob) {
    const p = j.params as unknown as Params;
    return { id: j.id, format: p.format, status: j.status, totals: j.totals as unknown as Totals, ready: j.status === "completed" && Boolean(j.fileUrl), createdAt: j.createdAt, updatedAt: j.updatedAt };
  }

  async start(a: TenantAuth, d: ClientExport) {
    const params: Params = { format: d.format, ...(d.ids ? { ids: [...new Set(d.ids)] } : {}), ...(d.filter ? { filter: d.filter } : {}), ...(d.segmentId ? { segmentId: d.segmentId } : {}) };
    const id = randomUUID();
    const row = await this.tx(a.tenantId, a.userId, async (tx) => {
      // The filter and segment are checked now, so a bad one is a 400/404 here rather than a failed job.
      if (d.segmentId) await this.clients.segment(tx, a.tenantId, d.segmentId, "segmentId");
      if (d.filter) await this.clients.where(tx, a, d.filter);
      const j = await tx.exportJob.create({ data: { id, tenantId: a.tenantId, type: `clients.${d.format}`, params: params as unknown as Prisma.InputJsonValue } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "client.export.start",
        entity: "export_job",
        entityId: id,
        ip: a.ip,
        diff: { format: d.format, ids: d.ids?.length ?? null, filter: (d.filter ?? null) as Prisma.InputJsonValue, segmentId: d.segmentId ?? null },
      });
      return j;
    });
    try {
      await this.q!.queue.add("export.run", { tenantId: a.tenantId, userId: a.userId, exportId: id }, { jobId: id });
    } catch (err) {
      this.log.error(`could not queue export ${id}: ${String(err)}`);
      await this.finish(a.tenantId, a.userId, id, "failed", { error: "The export could not be started; try again" });
      throw new ServiceUnavailableException({ code: "UNAVAILABLE", message: "The export could not be started; try again in a minute" });
    }
    return this.out(row);
  }

  list(a: TenantAuth) {
    return this.tx(a.tenantId, a.userId, async (tx) => {
      const rows = await tx.exportJob.findMany({ where: { tenantId: a.tenantId, type: { startsWith: "clients." } }, orderBy: { createdAt: "desc" }, take: 20 });
      return { data: rows.map((j) => this.out(j)) };
    });
  }

  private find(a: TenantAuth, id: string) {
    return this.tx(a.tenantId, a.userId, (tx) => tx.exportJob.findFirst({ where: { tenantId: a.tenantId, id, type: { startsWith: "clients." } } }));
  }

  async get(a: TenantAuth, id: string) {
    const j = await this.find(a, id);
    if (!j) throw notFound();
    return this.out(j);
  }

  /** The finished file. Each download is audited: it is the salon's client list leaving the system. */
  async download(a: TenantAuth, id: string): Promise<{ body: Buffer; type: string; name: string }> {
    const j = await this.find(a, id);
    if (!j?.fileUrl || j.status !== "completed" || !j.fileUrl.startsWith(`${PRIVATE_PREFIX}tenants/${a.tenantId}/`)) throw notFound();
    const body = await this.storage.read(j.fileUrl);
    if (!body) throw notFound();
    const format = (j.params as unknown as Params).format;
    await this.audit.record({ tenantId: a.tenantId, userId: a.userId, action: "client.export.download", entity: "export_job", entityId: id, ip: a.ip });
    return { body, type: TYPES[format], name: `clients-${j.createdAt.toISOString().slice(0, 10)}.${format}` };
  }

  /* ---------------- the job ---------------- */

  private async finish(tenantId: string, userId: string, id: string, status: "completed" | "failed", totals: Totals, fileUrl?: string) {
    await this.tx(tenantId, userId, async (tx) => {
      await tx.exportJob.update({ where: { id }, data: { status, totals: totals as unknown as Prisma.InputJsonValue, ...(fileUrl ? { fileUrl } : {}) } });
      await this.audit.write(tx, { tenantId, userId, action: status === "completed" ? "client.export" : "client.export.fail", entity: "export_job", entityId: id, diff: totals as unknown as Prisma.InputJsonValue });
    });
    this.realtime.toTenant(tenantId, "exports.changed", { id, status, totals });
  }

  async run({ tenantId, userId, exportId }: JobData): Promise<void> {
    const j = await this.tx(tenantId, userId, (tx) => tx.exportJob.findFirst({ where: { tenantId, id: exportId } }));
    if (!j) {
      this.log.warn(`export ${exportId} not found: is another environment using QUEUE_PREFIX "${this.env.QUEUE_PREFIX}" on this Redis?`);
      return;
    }
    if (j.status === "completed" || j.status === "failed") return;
    const p = j.params as unknown as Params;
    try {
      await this.tx(tenantId, userId, (tx) => tx.exportJob.update({ where: { id: exportId }, data: { status: "running" } }));
      // The job runs as the person who asked, who had clients.view (checked by the route), so every client is in scope.
      const a = { tenantId, userId, staffId: null, perms: ["clients.view"] } as unknown as TenantAuth;
      const rows: Row[] = [];
      await this.tx(tenantId, userId, async (tx) => {
        const parts: Prisma.ClientWhereInput[] = [{ tenantId, deletedAt: null }];
        if (p.ids) parts.push({ id: { in: p.ids } });
        if (p.filter) parts.push(await this.clients.where(tx, a, p.filter));
        if (p.segmentId) parts.push(await this.clients.where(tx, a, (await this.clients.segment(tx, tenantId, p.segmentId)).filter));
        // Pages by id, so a client added mid-export can't shift a page and appear twice.
        let after: string | undefined;
        for (;;) {
          const page = await tx.client.findMany({
            where: { AND: [...parts, ...(after ? [{ id: { gt: after } }] : [])] },
            include: { clientTags: { include: { tag: true }, orderBy: { tag: { name: "asc" } } }, preferredStaff: { select: { name: true } } },
            orderBy: { id: "asc" },
            take: PAGE,
          });
          rows.push(...page);
          if (page.length < PAGE) break;
          after = page[page.length - 1]!.id;
        }
      });
      // Name order for people reading the file.
      rows.sort((x, y) => `${x.firstName} ${x.lastName ?? ""}`.localeCompare(`${y.firstName} ${y.lastName ?? ""}`) || x.id.localeCompare(y.id));
      const body = await this.render(p.format, rows);
      const key = `${PRIVATE_PREFIX}tenants/${tenantId}/exports/${exportId}.${p.format}`;
      await this.storage.upload({ key, body, contentType: TYPES[p.format], contentLength: body.length, metadata: { tenant: tenantId } });
      await this.finish(tenantId, userId, exportId, "completed", { rows: rows.length }, key);
    } catch (err) {
      this.log.error(`export ${exportId} failed: ${err instanceof Error ? err.stack : String(err)}`);
      await this.finish(tenantId, userId, exportId, "failed", { error: "Something went wrong while exporting" }).catch((e: unknown) => this.log.error(`could not mark export ${exportId} failed: ${String(e)}`));
    }
  }

  private async render(format: Format, rows: Row[]): Promise<Buffer> {
    if (format === "json") return Buffer.from(JSON.stringify(rows.map((c) => Object.fromEntries(COLUMNS.map(([, k, get]) => [k, get(c)]))), null, 2));
    if (format === "csv") {
      const lines = [COLUMNS.map(([h]) => csvCell(h)).join(","), ...rows.map((c) => COLUMNS.map(([, , get]) => csvCell(get(c))).join(","))];
      return Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8"); // the BOM makes Excel read UTF-8 (Hindi names, accents)
    }
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Clients", { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = COLUMNS.map(([h, k]) => ({ header: h, key: k, width: Math.max(12, h.length + 2) }));
    ws.getRow(1).font = { bold: true };
    // Values go in as plain values: exceljs writes strings as text, never formulas.
    for (const c of rows) ws.addRow(Object.fromEntries(COLUMNS.map(([, k, get]) => [k, get(c)])));
    return Buffer.from(await wb.xlsx.writeBuffer());
  }
}
