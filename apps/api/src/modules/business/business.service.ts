import { randomBytes } from "node:crypto";
import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { type PrismaClient, type Tx, withTenant } from "@salon/db";
import type { BusinessUpdate } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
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
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Where the salon is booked online (PLAN.md §2D "Embeddable widget", §7): its booking page, the widget script and the
   * booking site itself, from BOOKING_URL, so the dashboard never has to guess the host it is deployed with.
   */
  private links(slug: string) {
    const site = this.env.BOOKING_URL.replace(/\/+$/, "");
    return { site, page: `${site}/b/${encodeURIComponent(slug)}`, widget: `${site}/widget.js` };
  }

  private async mainBranch(tx: Tx, tenantId: string) {
    const b =
      (await tx.branch.findFirst({ where: { tenantId, isDefault: true, deletedAt: null } })) ??
      (await tx.branch.findFirst({ where: { tenantId, deletedAt: null }, orderBy: { createdAt: "asc" } }));
    if (!b) throw new NotFoundException({ code: "NOT_FOUND", message: "This salon has no branch" });
    return b;
  }

  private async read(tx: Tx, tenantId: string) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const b = await this.mainBranch(tx, tenantId);
    return {
      name: t.name,
      slug: t.slug,
      businessType: t.businessType,
      phone: b.phone,
      address: b.address,
      city: b.city,
      country: t.country,
      currency: t.currency,
      timezone: t.timezone,
      locale: t.locale,
      logoUrl: t.logoUrl,
      brandColor: t.brandColor,
    };
  }

  /** Settings → Business. Readable by the whole salon (the name, logo and colour are on every screen). */
  async get(a: TenantAuth) {
    const b = await withTenant(this.prisma, a.tenantId, (tx) => this.read(tx, a.tenantId), { userId: a.userId });
    return { ...b, booking: this.links(b.slug) };
  }

  /**
   * Same rules as the wizard's business step (OnboardingService): phone, address and city live on the main branch, the
   * main branch follows the salon's time zone, and keeps the salon's name until someone renames it. Unlike the wizard,
   * a new business type here does not reset the enabled modules: Settings → Modules owns those.
   */
  async update(a: TenantAuth, d: BusinessUpdate) {
    const out = await withTenant(
      this.prisma,
      a.tenantId,
      async (tx) => {
        const tenantId = a.tenantId;
        const before = await this.read(tx, tenantId);
        const { phone, address, city, brandColor, ...t } = d;
        await tx.tenant.update({ where: { id: tenantId }, data: { ...t, ...(brandColor !== undefined ? { brandColor: brandColor?.toLowerCase() ?? null } : {}) } });
        const b = await this.mainBranch(tx, tenantId);
        const branch = {
          ...(phone !== undefined ? { phone } : {}),
          ...(address !== undefined ? { address } : {}),
          ...(city !== undefined ? { city } : {}),
          ...(t.timezone ? { timezone: t.timezone } : {}),
          ...(t.name && b.name === before.name ? { name: t.name } : {}),
        };
        if (Object.keys(branch).length) await tx.branch.update({ where: { id: b.id }, data: branch });
        const after = await this.read(tx, tenantId);
        const diff = Object.fromEntries(
          (Object.keys(after) as (keyof typeof after)[]).filter((k) => after[k] !== before[k]).map((k) => [k, { from: before[k], to: after[k] }]),
        );
        await this.audit.write(tx, { tenantId, userId: a.userId, action: "business.update", entity: "tenant", entityId: tenantId, ip: a.ip, diff });
        return after;
      },
      { userId: a.userId },
    );
    this.realtime.toTenant(a.tenantId, "tenant.updated", { area: "business" });
    return { ...out, booking: this.links(out.slug) };
  }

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
