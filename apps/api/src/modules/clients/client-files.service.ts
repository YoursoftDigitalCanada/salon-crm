import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type Prisma, type PrismaClient, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { PRIVATE_PREFIX, STORAGE, type StorageProvider } from "../storage/storage.provider";
import { ClientsService } from "./clients.service";
import { CLIENT_FILE_MAX_BYTES, extOf, FILE_TYPES, type FileKind, sniffFile } from "./files";

const bad = (message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { file: [message] } });
const gone = () => new NotFoundException({ code: "NOT_FOUND", message: "File not found" });
const HOUR = 3_600_000;
export type SignedRoute = "client-files" | "consent-signatures";

/**
 * Client photos and documents. They are private: stored under PRIVATE_PREFIX (never publicly served), listed only to
 * people who may see the client, and opened through short-lived signed links so an <img> can show them without a token.
 */
@Injectable()
export class ClientFilesService {
  private readonly key: Buffer;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    @Inject(ENV) private readonly env: Env,
    private readonly clients: ClientsService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {
    // Its own key, derived from the access-token secret, so a file link can never pass as a token or the other way round.
    this.key = createHmac("sha256", env.JWT_ACCESS_SECRET).update("client-file-links").digest();
  }

  /** The route is signed too, so a link to one kind of private file can't open another kind. */
  private sign(route: SignedRoute, tenantId: string, id: string, exp: number) {
    return createHmac("sha256", this.key).update(`${route}.${tenantId}.${id}.${exp}`).digest("base64url");
  }

  /** A link valid for one to two hours; it stays the same within an hour, so the browser can cache the picture. */
  link(tenantId: string, id: string, route: SignedRoute = "client-files", now = Date.now()) {
    const exp = (Math.floor(now / HOUR) + 2) * HOUR;
    return `${this.env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/${route}/${id}?t=${tenantId}&e=${exp}&s=${this.sign(route, tenantId, id, exp)}`;
  }

  /** The salon a signed link belongs to, or null for any bad, expired or tampered link. */
  verify(route: SignedRoute, id: string, q: { t?: string; e?: string; s?: string }): string | null {
    const exp = Number(q.e);
    if (!q.t || !q.s || !Number.isFinite(exp) || exp < Date.now() || !/^[0-9a-f-]{36}$/.test(q.t)) return null;
    const want = Buffer.from(this.sign(route, q.t, id, exp));
    const got = Buffer.from(q.s);
    return want.length === got.length && timingSafeEqual(want, got) ? q.t : null;
  }

  private out(f: Prisma.ClientFileGetPayload<object>, tenantId: string) {
    const ext = extOf(f.url);
    return { id: f.id, kind: f.kind, contentType: ext ? FILE_TYPES[ext] : null, url: this.link(tenantId, f.id), appointmentId: f.appointmentId, createdAt: f.createdAt };
  }

  list(a: TenantAuth, clientId: string) {
    return withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.clients.visible(tx, a, clientId);
        const rows = await tx.clientFile.findMany({ where: { tenantId: a.tenantId, clientId, deletedAt: null }, orderBy: { createdAt: "desc" } });
        return { data: rows.map((f) => this.out(f, a.tenantId)) };
      },
      { userId: a.userId },
    );
  }

  async upload(a: TenantAuth, clientId: string, kind: FileKind, file: Buffer | null) {
    // Check the client first, so a forbidden or unknown client never stores a byte.
    await withTenant(this.prisma, a.tenantId, (tx) => this.clients.visible(tx, a, clientId), { userId: a.userId });
    if (!file || file.length === 0) throw bad("Choose a file to upload");
    if (file.length > CLIENT_FILE_MAX_BYTES) throw bad("A file can be at most 10 MB");
    const ext = sniffFile(file);
    if (!ext) throw bad("Use a PNG, JPG, WebP or PDF file");
    if (kind.startsWith("photo_") && ext === "pdf") throw bad("Before and after photos must be images");

    const key = `${PRIVATE_PREFIX}tenants/${a.tenantId}/clients/${clientId}/${Date.now().toString(36)}-${randomBytes(8).toString("hex")}.${ext}`;
    await this.storage.upload({ key, body: file, contentType: FILE_TYPES[ext], contentLength: file.length, metadata: { tenant: a.tenantId, client: clientId } });
    try {
      const row = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          await this.clients.visible(tx, a, clientId); // still there after the upload
          const f = await tx.clientFile.create({ data: { tenantId: a.tenantId, clientId, url: key, kind } });
          await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "client.file.create", entity: "client_file", entityId: f.id, ip: a.ip, diff: { clientId, kind, bytes: file.length, type: ext } });
          return f;
        },
        { userId: a.userId },
      );
      this.realtime.toTenant(a.tenantId, "clients.changed", { id: clientId });
      return this.out(row, a.tenantId);
    } catch (err) {
      await this.storage.delete(key).catch(() => undefined); // nothing points at it
      throw err;
    }
  }

  /** Removed for good: a client asking for their photos to go expects the picture itself to go. */
  async remove(a: TenantAuth, clientId: string, fileId: string) {
    const key = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        await this.clients.visible(tx, a, clientId);
        const f = await tx.clientFile.findFirst({ where: { tenantId: a.tenantId, clientId, id: fileId, deletedAt: null } });
        if (!f) throw gone();
        await tx.clientFile.update({ where: { id: f.id }, data: { deletedAt: new Date() } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "client.file.delete", entity: "client_file", entityId: f.id, ip: a.ip, diff: { clientId, kind: f.kind } });
        return f.url;
      },
      { userId: a.userId },
    );
    // Only keys under this salon's private folder are ever deleted.
    if (key.startsWith(`${PRIVATE_PREFIX}tenants/${a.tenantId}/`)) await this.storage.delete(key).catch(() => undefined);
    this.realtime.toTenant(a.tenantId, "clients.changed", { id: clientId });
  }

  /** The bytes behind a signed link; any bad, expired or foreign link is a plain 404. */
  async open(fileId: string, q: { t?: string; e?: string; s?: string }): Promise<{ body: Buffer; type: string } | null> {
    const t = this.verify("client-files", fileId, q);
    if (!t) return null;
    const f = await withTenant(this.prisma, t, (tx) => tx.clientFile.findFirst({ where: { tenantId: t, id: fileId, deletedAt: null, client: { deletedAt: null } } }));
    const ext = f ? extOf(f.url) : null;
    if (!f || !ext) return null;
    const body = await this.storage.read(f.url);
    return body ? { body, type: FILE_TYPES[ext] } : null;
  }
}
