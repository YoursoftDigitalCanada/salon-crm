// The owner's own knowledge sources (Phase 18D): uploaded documents and the salon's website. (Notes are plain rows:
// notes.controller.ts.) Both are read in the background, on queues of this API like the knowledge sync
// (knowledge-sync.ts; infra/queues.ts openQueue): an upload is stored (private storage, as client files), its row made
// "queued", and a job reads its text (upload-text.ts: PDF and Word in a worker thread with a time and memory limit);
// a website is saved, then a job imports it (website-import.ts: SSRF checks at every request, robots.txt, same site,
// page, size and time limits). When a job is done the salon's knowledge sync is queued, which turns the text into
// knowledge documents (owner-source.ts) next to the CRM's. Removing a source removes its knowledge documents (and
// their chunks and embeddings) at once, in the same transaction, and its stored file; the sync then has nothing to add.
// Every change is audited. Owners and managers (settings.manage), as the FAQs.
import { randomBytes } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { openQueue, type OpenQueue } from "../../infra/queues";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "../storage/storage.provider";
import { KnowledgeSyncQueue } from "./knowledge-sync";
import {
  extractUploadText,
  MAX_UPLOADS,
  sniffUpload,
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_CHARS,
  UPLOAD_TYPES,
  type UploadKind,
  UPLOADS_TOTAL_MAX_CHARS,
  UploadTextError,
} from "./upload-text";
import { DEFAULT_POLICY, parseSiteUrl, WebFetchError, type WebPolicy } from "./web-fetch";
import { importWebsite, MAX_PAGES, WEBSITE_MAX_CHARS } from "./website-import";

const EXTRACT_QUEUE = "knowledge-extract";
const WEBSITE_QUEUE = "knowledge-website";
/** A website import that says "queued" or "running" for longer than this is taken as lost (a stopped server). */
const IMPORT_STALE_MS = 10 * 60_000;

interface ExtractJob {
  tenantId: string;
  uploadId: string;
}
interface WebsiteJob {
  tenantId: string;
  websiteId: string;
}

const bad = (message: string, code = "VALIDATION_ERROR", field = "file") =>
  new BadRequestException({ code, message, fields: { [field]: [message] } });
const gone = (what: string) =>
  new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });

/** A file name as it can be shown: no folders, no control characters, at most 200 characters. */
export function cleanFileName(name: string | undefined): string {
  const base = (name ?? "")
    .split(/[\\/]/)
    .pop()!
    // eslint-disable-next-line no-control-regex -- control characters are what is removed
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return (base || "document").slice(0, 200);
}

/** Takes the salon's knowledge lock (the sync's, knowledge.service.ts) so a removal and a sync's write never interleave. */
const knowledgeLock = (tx: Tx, tenantId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}::text || 'knowledge', 0))`;

@Injectable()
export class KnowledgeSourcesService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("KnowledgeSources");
  private extractQ?: OpenQueue<ExtractJob>;
  private websiteQ?: OpenQueue<WebsiteJob>;
  /** What the website import may reach: always DEFAULT_POLICY in the API; tests point it at a local test server. */
  webPolicy: WebPolicy = DEFAULT_POLICY;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    private readonly audit: AuditService,
    private readonly sync: KnowledgeSyncQueue,
  ) {}

  onModuleInit() {
    this.extractQ = openQueue<ExtractJob>(
      this.env,
      EXTRACT_QUEUE,
      (d) => this.runExtract(d),
      this.log,
    );
    this.websiteQ = openQueue<WebsiteJob>(
      this.env,
      WEBSITE_QUEUE,
      (d) => this.runImport(d),
      this.log,
    );
  }

  async onModuleDestroy() {
    await Promise.all([this.extractQ?.close(), this.websiteQ?.close()]);
  }

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>) {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  /** Chunks per knowledge document key, for the lists (what the AI has of each source). */
  private async chunksByKey(
    tx: Tx,
    tenantId: string,
    keys: string[],
  ): Promise<Map<string, number>> {
    if (!keys.length) return new Map();
    const docs = await tx.knowledgeDocument.findMany({
      where: { tenantId, sourceUrl: { in: keys }, deletedAt: null },
      select: { sourceUrl: true, _count: { select: { knowledgeChunks: true } } },
    });
    return new Map(docs.map((d) => [d.sourceUrl!, d._count.knowledgeChunks]));
  }

  /* ------------------------------------------------------------------ uploads */

  async listUploads(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const rows = await tx.knowledgeUpload.findMany({
        where: { tenantId: a.tenantId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          fileName: true,
          kind: true,
          sizeBytes: true,
          status: true,
          error: true,
          chars: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      const chunks = await this.chunksByKey(
        tx,
        a.tenantId,
        rows.map((r) => `upload:${r.id}`),
      );
      const used = rows.filter((r) => r.status === "completed").reduce((n, r) => n + r.chars, 0);
      return {
        data: rows.map((r) => ({ ...r, chunks: chunks.get(`upload:${r.id}`) ?? 0 })),
        limits: {
          files: MAX_UPLOADS,
          maxBytes: UPLOAD_MAX_BYTES,
          maxChars: UPLOAD_MAX_CHARS,
          totalChars: UPLOADS_TOTAL_MAX_CHARS,
          usedChars: used,
        },
      };
    });
  }

  async upload(a: TenantAuth, fileName: string | undefined, file: Buffer | null) {
    if (!file || file.length === 0) throw bad("Choose a file to upload");
    if (file.length > UPLOAD_MAX_BYTES) throw bad("A file can be at most 10 MB");
    const name = cleanFileName(fileName);
    let kind: UploadKind;
    try {
      kind = sniffUpload(file, name);
    } catch (err) {
      if (err instanceof UploadTextError)
        throw bad(err.message, err.code === "EMPTY" ? "VALIDATION_ERROR" : "UNSUPPORTED_FILE");
      throw err;
    }
    // Room first (so a salon at its limit never stores a byte), then again under the lock once the file is stored.
    const room = (tx: Tx) => tx.knowledgeUpload.count({ where: { tenantId: a.tenantId } });
    const full = () =>
      new ConflictException({
        code: "UPLOAD_LIMIT",
        message: `A salon can keep up to ${MAX_UPLOADS} documents. Remove one to add another.`,
        details: { limit: MAX_UPLOADS },
      });
    if ((await this.tx(a, room)) >= MAX_UPLOADS) throw full();
    const key = `${PRIVATE_PREFIX}tenants/${a.tenantId}/knowledge/${Date.now().toString(36)}-${randomBytes(8).toString("hex")}.${kind}`;
    await this.storage.upload({
      key,
      body: file,
      contentType: UPLOAD_TYPES[kind],
      contentLength: file.length,
      metadata: { tenant: a.tenantId },
    });
    let row: {
      id: string;
      fileName: string;
      kind: string;
      sizeBytes: number;
      status: string;
      error: string | null;
      chars: number;
      createdAt: Date;
      updatedAt: Date;
    };
    try {
      row = await this.tx(a, async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:kb-uploads`}, 0))`;
        if ((await room(tx)) >= MAX_UPLOADS) throw full();
        const r = await tx.knowledgeUpload.create({
          data: {
            tenantId: a.tenantId,
            fileName: name,
            kind,
            sizeBytes: file.length,
            storageKey: key,
          },
          select: {
            id: true,
            fileName: true,
            kind: true,
            sizeBytes: true,
            status: true,
            error: true,
            chars: true,
            createdAt: true,
            updatedAt: true,
          },
        });
        await this.audit.write(tx, {
          tenantId: a.tenantId,
          userId: a.userId,
          action: "knowledge.upload.create",
          entity: "knowledge_upload",
          entityId: r.id,
          ip: a.ip,
          diff: { fileName: name, kind, bytes: file.length },
        });
        return r;
      });
    } catch (err) {
      await this.storage.delete(key).catch(() => undefined); // nothing points at it
      throw err;
    }
    await this.queueExtract(a.tenantId, row.id);
    return { ...row, chunks: 0 };
  }

  private async queueExtract(tenantId: string, uploadId: string) {
    try {
      await this.extractQ?.queue.add(
        "knowledge.extract",
        { tenantId, uploadId },
        { jobId: `kbx-${uploadId}` },
      );
    } catch (err) {
      this.log.error(`knowledge.extract not queued for ${uploadId}: ${String(err)}`);
      await withTenant(this.prisma, tenantId, (tx) =>
        tx.knowledgeUpload.update({
          where: { id: uploadId },
          data: {
            status: "failed",
            error: "The document couldn't be read now. Remove it and upload it again.",
          },
        }),
      ).catch(() => undefined);
    }
  }

  /** The job: reads the stored file's text, checks the salon's total, and queues a knowledge sync. Never throws. */
  async runExtract({ tenantId, uploadId }: ExtractJob): Promise<void> {
    const set = (data: {
      status: "running" | "completed" | "failed";
      error?: string | null;
      text?: string | null;
      chars?: number;
    }) =>
      withTenant(this.prisma, tenantId, (tx) =>
        tx.knowledgeUpload.updateMany({ where: { tenantId, id: uploadId }, data }),
      );
    try {
      const row = await withTenant(this.prisma, tenantId, (tx) =>
        tx.knowledgeUpload.findFirst({
          where: { tenantId, id: uploadId },
          select: { kind: true, storageKey: true, status: true },
        }),
      );
      if (!row || row.status === "completed" || row.status === "failed") return;
      await set({ status: "running" });
      const bytes = row.storageKey.startsWith(`${PRIVATE_PREFIX}tenants/${tenantId}/`)
        ? await this.storage.read(row.storageKey)
        : null;
      if (!bytes) {
        await set({
          status: "failed",
          error: "The stored file is missing. Remove it and upload it again.",
        });
        return;
      }
      let text: string;
      try {
        text = await extractUploadText(row.kind as UploadKind, bytes);
      } catch (err) {
        if (!(err instanceof UploadTextError)) throw err;
        await set({ status: "failed", error: err.message, text: null, chars: 0 });
        return;
      }
      const done = await withTenant(this.prisma, tenantId, async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:kb-uploads`}, 0))`;
        const others = await tx.knowledgeUpload.aggregate({
          where: { tenantId, status: "completed", id: { not: uploadId } },
          _sum: { chars: true },
        });
        const used = others._sum.chars ?? 0;
        if (used + text.length > UPLOADS_TOTAL_MAX_CHARS) {
          await tx.knowledgeUpload.updateMany({
            where: { tenantId, id: uploadId },
            data: {
              status: "failed",
              text: null,
              chars: 0,
              error: `Your documents together can hold up to ${UPLOADS_TOTAL_MAX_CHARS.toLocaleString("en")} characters of text, and this one would go over. Remove a document to add it.`,
            },
          });
          return false;
        }
        return (
          (
            await tx.knowledgeUpload.updateMany({
              where: { tenantId, id: uploadId },
              data: { status: "completed", text, chars: text.length, error: null },
            })
          ).count > 0
        );
      });
      if (done) await this.sync.kick(tenantId);
    } catch (err) {
      this.log.error(`knowledge upload ${uploadId} of ${tenantId} not read: ${String(err)}`);
      await set({
        status: "failed",
        error: "The document couldn't be read. Remove it and try again.",
      }).catch(() => undefined);
    }
  }

  async removeUpload(a: TenantAuth, id: string) {
    const key = await this.tx(a, async (tx) => {
      await knowledgeLock(tx, a.tenantId);
      const u = await tx.knowledgeUpload.findFirst({
        where: { tenantId: a.tenantId, id },
        select: { id: true, fileName: true, storageKey: true },
      });
      if (!u) throw gone("Document");
      // Its knowledge documents go now (chunks and embeddings with them, ON DELETE CASCADE), not at the next sync.
      await tx.knowledgeDocument.deleteMany({
        where: { tenantId: a.tenantId, sourceUrl: `upload:${u.id}` },
      });
      await tx.knowledgeUpload.delete({ where: { id: u.id } });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "knowledge.upload.delete",
        entity: "knowledge_upload",
        entityId: u.id,
        ip: a.ip,
        diff: { fileName: u.fileName },
      });
      return u.storageKey;
    });
    // Only keys under this salon's private folder are ever deleted.
    if (key.startsWith(`${PRIVATE_PREFIX}tenants/${a.tenantId}/`))
      await this.storage
        .delete(key)
        .catch((err: unknown) =>
          this.log.error(`knowledge file ${key} not deleted: ${String(err)}`),
        );
    await this.sync.kick(a.tenantId);
  }

  /* ------------------------------------------------------------------ website */

  private websiteSelect = {
    id: true,
    url: true,
    siteUrl: true,
    status: true,
    error: true,
    pagesFound: true,
    limited: true,
    importedAt: true,
    createdAt: true,
    updatedAt: true,
  } as const;

  async getWebsite(a: TenantAuth) {
    return this.tx(a, async (tx) => {
      const w = await tx.websiteSource.findFirst({
        where: { tenantId: a.tenantId },
        select: this.websiteSelect,
      });
      const limits = { pages: MAX_PAGES, chars: WEBSITE_MAX_CHARS };
      if (!w) return { website: null, limits };
      const pages = await tx.websitePage.findMany({
        where: { tenantId: a.tenantId, websiteId: w.id },
        orderBy: { createdAt: "asc" },
        select: { id: true, url: true, title: true, text: true },
      });
      const chunks = await this.chunksByKey(
        tx,
        a.tenantId,
        pages.map((p) => `web:${p.id}`),
      );
      return {
        website: {
          ...w,
          pages: pages.map(({ text, ...p }) => ({
            ...p,
            chars: text.length,
            chunks: chunks.get(`web:${p.id}`) ?? 0,
          })),
        },
        limits,
      };
    });
  }

  /** Is an import of this website waiting or running now (and not lost to a stopped server)? */
  private busy(w: { status: string; updatedAt: Date }) {
    return (
      (w.status === "queued" || w.status === "running") &&
      Date.now() - w.updatedAt.getTime() < IMPORT_STALE_MS
    );
  }

  /** Saves the salon's website address and imports it (a new address replaces the old one and its pages). */
  async setWebsite(a: TenantAuth, input: string) {
    let url: URL;
    try {
      url = parseSiteUrl(input);
    } catch (err) {
      if (err instanceof WebFetchError) throw bad(err.message, "VALIDATION_ERROR", "url");
      throw err;
    }
    const w = await this.tx(a, async (tx) => {
      await knowledgeLock(tx, a.tenantId);
      const before = await tx.websiteSource.findFirst({
        where: { tenantId: a.tenantId },
        select: { id: true, url: true, status: true, updatedAt: true },
      });
      if (before && this.busy(before))
        throw new ConflictException({
          code: "IMPORT_RUNNING",
          message: "The website is being imported: wait for it to finish.",
        });
      let row;
      if (before && before.url !== url.href) {
        // Another website: the old one's pages and knowledge go.
        await tx.knowledgeDocument.deleteMany({
          where: { tenantId: a.tenantId, sourceUrl: { startsWith: "web:" } },
        });
        await tx.websitePage.deleteMany({ where: { tenantId: a.tenantId } });
      }
      if (before)
        row = await tx.websiteSource.update({
          where: { id: before.id },
          data: {
            url: url.href,
            status: "queued",
            error: null,
            ...(before.url !== url.href
              ? { siteUrl: null, pagesFound: 0, limited: null, importedAt: null }
              : {}),
          },
          select: this.websiteSelect,
        });
      else
        row = await tx.websiteSource.create({
          data: { tenantId: a.tenantId, url: url.href },
          select: this.websiteSelect,
        });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: before ? "knowledge.website.import" : "knowledge.website.create",
        entity: "website_source",
        entityId: row.id,
        ip: a.ip,
        diff: { url: url.href },
      });
      return row;
    });
    await this.queueImport(a.tenantId, w.id);
    return w;
  }

  /** Imports the saved website again (Refresh). */
  async refreshWebsite(a: TenantAuth) {
    const w = await this.tx(a, async (tx) => {
      const before = await tx.websiteSource.findFirst({
        where: { tenantId: a.tenantId },
        select: { id: true, url: true, status: true, updatedAt: true },
      });
      if (!before) throw gone("Website");
      if (this.busy(before))
        throw new ConflictException({
          code: "IMPORT_RUNNING",
          message: "The website is being imported: wait for it to finish.",
        });
      const row = await tx.websiteSource.update({
        where: { id: before.id },
        data: { status: "queued", error: null },
        select: this.websiteSelect,
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "knowledge.website.import",
        entity: "website_source",
        entityId: row.id,
        ip: a.ip,
        diff: { url: before.url },
      });
      return row;
    });
    await this.queueImport(a.tenantId, w.id);
    return w;
  }

  private async queueImport(tenantId: string, websiteId: string) {
    try {
      await this.websiteQ?.queue.add(
        "knowledge.website",
        { tenantId, websiteId },
        { jobId: `kbw-${websiteId}-${Date.now()}` },
      );
    } catch (err) {
      this.log.error(`knowledge.website not queued for ${websiteId}: ${String(err)}`);
      await withTenant(this.prisma, tenantId, (tx) =>
        tx.websiteSource.updateMany({
          where: { tenantId, id: websiteId },
          data: { status: "failed", error: "The import couldn't start. Try again in a minute." },
        }),
      ).catch(() => undefined);
    }
  }

  /** The job: imports the website, replaces its pages, and queues a knowledge sync. A failed import keeps the pages it had. Never throws. */
  async runImport({ tenantId, websiteId }: WebsiteJob): Promise<void> {
    const set = (data: Record<string, unknown>) =>
      withTenant(this.prisma, tenantId, (tx) =>
        tx.websiteSource.updateMany({ where: { tenantId, id: websiteId }, data }),
      );
    try {
      const w = await withTenant(this.prisma, tenantId, (tx) =>
        tx.websiteSource.findFirst({ where: { tenantId, id: websiteId }, select: { url: true } }),
      );
      if (!w) return;
      await set({ status: "running" });
      let result;
      try {
        result = await importWebsite(new URL(w.url), { policy: this.webPolicy });
      } catch (err) {
        const message =
          err instanceof WebFetchError ? err.message : "The website couldn't be imported";
        if (!(err instanceof WebFetchError))
          this.log.warn(`website import ${websiteId} of ${tenantId}: ${String(err)}`);
        await set({ status: "failed", error: message });
        return;
      }
      const saved = await withTenant(
        this.prisma,
        tenantId,
        async (tx) => {
          await knowledgeLock(tx, tenantId);
          // Still this salon's website at the same address (not removed or changed while it was imported)?
          const now = await tx.websiteSource.findFirst({
            where: { tenantId, id: websiteId },
            select: { url: true },
          });
          if (!now || now.url !== w.url) return false;
          await tx.websitePage.deleteMany({ where: { tenantId, websiteId } });
          await tx.websitePage.createMany({
            data: result.pages.map((p) => ({
              tenantId,
              websiteId,
              url: p.url.slice(0, 2000),
              title: p.title.slice(0, 300),
              text: p.text,
            })),
          });
          await tx.websiteSource.update({
            where: { id: websiteId },
            data: {
              status: "completed",
              error: null,
              siteUrl: result.siteUrl.slice(0, 2000),
              pagesFound: result.pages.length,
              limited: result.limited,
              importedAt: new Date(),
            },
          });
          return true;
        },
        { timeout: 30_000 },
      );
      // The old pages' knowledge documents are left to the sync, which drops them and adds the new ones (unchanged
      // text keeps its vectors), so the AI keeps knowing the site meanwhile.
      if (saved) await this.sync.kick(tenantId);
    } catch (err) {
      this.log.error(`website import ${websiteId} of ${tenantId} failed: ${String(err)}`);
      await set({
        status: "failed",
        error: "The website couldn't be imported. Try again later.",
      }).catch(() => undefined);
    }
  }

  async removeWebsite(a: TenantAuth) {
    await this.tx(a, async (tx) => {
      await knowledgeLock(tx, a.tenantId);
      const w = await tx.websiteSource.findFirst({
        where: { tenantId: a.tenantId },
        select: { id: true, url: true },
      });
      if (!w) throw gone("Website");
      await tx.knowledgeDocument.deleteMany({
        where: { tenantId: a.tenantId, sourceUrl: { startsWith: "web:" } },
      });
      await tx.websiteSource.delete({ where: { id: w.id } }); // its pages with it
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "knowledge.website.delete",
        entity: "website_source",
        entityId: w.id,
        ip: a.ip,
        diff: { url: w.url },
      });
    });
    await this.sync.kick(a.tenantId);
  }
}
