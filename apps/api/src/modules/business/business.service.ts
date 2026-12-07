import { randomBytes } from "node:crypto";
import { BadRequestException, Inject, Injectable, Logger } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";
import { IMAGE_TYPES, LOGO_MAX_BYTES, sniffImage } from "../storage/image";
import { STORAGE, type StorageProvider } from "../storage/storage.provider";

const bad = (message: string) => new BadRequestException({ code: "VALIDATION_ERROR", message, fields: { logo: [message] } });

/**
 * The salon's logo (PLAN.md §6 Setup "logo upload"). Rules from Pronto's `app/api/business/logo/route.ts`: one file in the
 * "logo" field, at most 2 MB, a new name per upload, and the previous file removed only after the new one is saved
 * (best effort: a failed cleanup never fails the request).
 */
@Injectable()
export class BusinessService {
  private readonly log = new Logger(BusinessService.name);

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(STORAGE) private readonly storage: StorageProvider,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeService,
  ) {}

  async setLogo(a: TenantAuth, file: { buffer: Buffer } | null): Promise<{ logoUrl: string }> {
    if (!file || file.buffer.length === 0) throw bad("Choose an image to upload");
    if (file.buffer.length > LOGO_MAX_BYTES) throw bad("The logo can be at most 2 MB");
    const ext = sniffImage(file.buffer);
    if (!ext) throw bad("Use a PNG, JPG or WebP image");

    const key = `tenants/${a.tenantId}/logo-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}.${ext}`;
    await this.storage.upload({ key, body: file.buffer, contentType: IMAGE_TYPES[ext], contentLength: file.buffer.length, metadata: { tenant: a.tenantId } });
    const logoUrl = this.storage.publicUrl(key);

    let previous: string | null = null;
    try {
      previous = await withTenant(
        this.prisma,
        a.tenantId,
        async (tx) => {
          // Uploads queue per salon, so each one sees the file the previous one saved and removes exactly that.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:logo`}, 0))`;
        const before = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { logoUrl: true } });
          await tx.tenant.update({ where: { id: a.tenantId }, data: { logoUrl } });
          await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "business.logo.set", entity: "tenant", entityId: a.tenantId, ip: a.ip, diff: { logoUrl: { from: before.logoUrl, to: logoUrl } } });
          return before.logoUrl;
        },
        { userId: a.userId },
      );
    } catch (err) {
      await this.forget(key); // nothing points at it
      throw err;
    }
    await this.forgetUrl(a.tenantId, previous);
    this.realtime.toTenant(a.tenantId, "tenant.updated", { area: "logo" });
    return { logoUrl };
  }

  async removeLogo(a: TenantAuth): Promise<void> {
    const previous = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        // Uploads queue per salon, so each one sees the file the previous one saved and removes exactly that.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:logo`}, 0))`;
        const before = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { logoUrl: true } });
        if (before.logoUrl === null) return null;
        await tx.tenant.update({ where: { id: a.tenantId }, data: { logoUrl: null } });
        await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "business.logo.remove", entity: "tenant", entityId: a.tenantId, ip: a.ip, diff: { logoUrl: { from: before.logoUrl, to: null } } });
        return before.logoUrl;
      },
      { userId: a.userId },
    );
    if (previous === null) return;
    await this.forgetUrl(a.tenantId, previous);
    this.realtime.toTenant(a.tenantId, "tenant.updated", { area: "logo" });
  }

  /** Only files we stored, under this salon's folder (a URL saved by hand or from elsewhere is left alone). */
  private async forgetUrl(tenantId: string, url: string | null) {
    const key = url ? this.storage.keyFromUrl(url) : null;
    if (key?.startsWith(`tenants/${tenantId}/`)) await this.forget(key);
  }

  private async forget(key: string) {
    try {
      await this.storage.delete(key);
    } catch (err) {
      this.log.warn(`could not remove ${key}: ${(err as Error).message}`);
    }
  }
}
