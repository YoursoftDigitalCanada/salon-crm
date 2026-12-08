import { randomBytes, randomUUID } from "node:crypto";
import { ConflictException, Inject, Injectable } from "@nestjs/common";
import { PG, pgErrorCode, type PrismaClient, tenantBySlug, type Tx, withTenant } from "@salon/db";
import { type BUSINESS_TYPES, countryForZone, DEFAULT_LEAD_STAGES, defaultCurrency, defaultTax, isReservedSlug, PRESETS } from "@salon/shared";
import { PRISMA } from "../../infra/infra.module";

export interface NewTenant {
  ownerUserId: string;
  businessName: string;
  businessType: (typeof BUSINESS_TYPES)[number];
  slug?: string;
  /** Left out: read from the time zone (India → IN, else CA). */
  country?: string;
  currency?: string;
  timezone: string;
  locale: string;
  phone?: string;
}

export const TRIAL_DAYS = 14;

/** ASCII slug from a business name; names in other scripts fall back to "salon". */
export function slugify(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return s.length >= 3 ? s : s ? `${s}-salon` : "salon";
}

@Injectable()
export class TenantSetupService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /** A free slug: the requested one (409 if taken) or the name's slug with -2, -3… or a random suffix. */
  async pickSlug(requested: string | undefined, businessName: string): Promise<string> {
    if (requested) {
      // Our own host names (app., api., www. …) are never a salon's subdomain.
      if (isReservedSlug(requested)) throw new ConflictException({ code: "SLUG_TAKEN", message: "That booking link is taken", fields: { slug: ["That booking link is taken"] } });
      if (await tenantBySlug(this.prisma, requested)) throw new ConflictException({ code: "SLUG_TAKEN", message: "That booking link is taken", fields: { slug: ["That booking link is taken"] } });
      return requested;
    }
    const base = slugify(businessName);
    for (let i = 1; i <= 20; i++) {
      const candidate = i === 1 ? base : `${base.slice(0, 44)}-${i}`;
      if (!isReservedSlug(candidate) && !(await tenantBySlug(this.prisma, candidate))) return candidate;
    }
    return `${base.slice(0, 40)}-${randomBytes(3).toString("hex")}`;
  }

  /**
   * Create the salon and its owner membership in one transaction, seeded from the business-type preset:
   * default branch, opening hours (Mon–Sat 10:00–20:00), booking + receipt settings, default tax, starter services, lead stages.
   * Runs as app_user: the tenant row passes RLS because it is created inside its own tenant context.
   */
  async create(input: NewTenant, extra?: (tx: Tx, tenantId: string) => Promise<void>): Promise<{ id: string; slug: string; name: string }> {
    let slug = await this.pickSlug(input.slug, input.businessName);
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = randomUUID();
      try {
        await withTenant(this.prisma, id, (tx) => this.seed(tx, id, slug, input, extra), { userId: input.ownerUserId, timeout: 30_000 });
        return { id, slug, name: input.businessName };
      } catch (err) {
        // Lost a race for the slug: only retry when we picked it ourselves.
        if (pgErrorCode(err) === PG.uniqueViolation && !input.slug && String((err as Error).message).includes("slug")) {
          slug = `${slugify(input.businessName).slice(0, 40)}-${randomBytes(3).toString("hex")}`;
          continue;
        }
        if (pgErrorCode(err) === PG.uniqueViolation && String((err as Error).message).includes("slug")) {
          throw new ConflictException({ code: "SLUG_TAKEN", message: "That booking link is taken", fields: { slug: ["That booking link is taken"] } });
        }
        throw err;
      }
    }
    throw new ConflictException({ code: "SLUG_TAKEN", message: "Could not reserve a booking link, try again" });
  }

  private async seed(tx: Tx, id: string, slug: string, input: NewTenant, extra?: (tx: Tx, tenantId: string) => Promise<void>): Promise<void> {
    const preset = PRESETS[input.businessType];
    const country = input.country ?? countryForZone(input.timezone);
    // Phase 16 review (item 24): one free trial per owner account. The first salon claims it; a further one starts
    // without a trial, read-only until a plan is bought (billing stays open), as a salon whose trial ended.
    const now = new Date();
    const claimed = await tx.$queryRaw<{ id: string }[]>`
      UPDATE users SET trial_used_at = ${now}, updated_at = now() WHERE id = ${input.ownerUserId}::uuid AND trial_used_at IS NULL RETURNING id`;
    const trial = claimed.length > 0;
    await tx.tenant.create({
      data: {
        id,
        slug,
        name: input.businessName,
        businessType: input.businessType,
        status: trial ? "trial" : "read_only",
        trialEndsAt: trial ? new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000) : now,
        country,
        currency: input.currency ?? defaultCurrency(country),
        timezone: input.timezone,
        locale: input.locale,
        enabledModules: preset.modules,
      },
    });
    await tx.membership.create({ data: { tenantId: id, userId: input.ownerUserId, role: "owner" } });
    if (!trial) await tx.tenantBilling.create({ data: { tenantId: id, restrictedSince: now, restrictedReason: "trial_ended" } });
    const branch = await tx.branch.create({
      data: { tenantId: id, name: input.businessName, timezone: input.timezone, phone: input.phone ?? null, isDefault: true },
    });
    await tx.businessHour.createMany({
      data: Array.from({ length: 7 }, (_, weekday) => ({
        tenantId: id,
        branchId: branch.id,
        weekday,
        isClosed: weekday === 0,
        openTime: weekday === 0 ? null : "10:00",
        closeTime: weekday === 0 ? null : "20:00",
      })),
    });
    await tx.bookingSettings.create({ data: { tenantId: id } });
    await tx.tenantSettings.create({ data: { tenantId: id, legalName: input.businessName } });
    const tax = defaultTax(country);
    const taxRate = tax ? await tx.taxRate.create({ data: { tenantId: id, name: tax.name, rate: tax.rate, isInclusive: tax.inclusive, isDefault: true } }) : null;
    const cats = new Map<string, string>();
    for (const [i, s] of preset.services.entries()) {
      let categoryId = cats.get(s.category);
      if (!categoryId) {
        categoryId = (await tx.serviceCategory.create({ data: { tenantId: id, name: s.category, sort: cats.size } })).id;
        cats.set(s.category, categoryId);
      }
      await tx.service.create({
        data: { tenantId: id, categoryId, name: s.name, durationMin: s.durationMin, bufferAfterMin: s.bufferAfterMin ?? 0, price: "0", taxRateId: taxRate?.id ?? null, sort: i },
      });
    }
    // PLAN.md §2F (Phase 14): New → Contacted → Interested → Booked (won) → Lost.
    await tx.leadStage.createMany({ data: DEFAULT_LEAD_STAGES.map(({ name, kind }, sort) => ({ tenantId: id, name, kind, sort })) });
    if (extra) await extra(tx, id);
  }
}
