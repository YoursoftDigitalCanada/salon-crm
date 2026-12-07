import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient, type Tx, withTenant } from "@salon/db";
import { ONBOARDING_DONE, ONBOARDING_STEPS, type OnboardingPatch, PRESETS } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { MembershipCache } from "../../common/membership-cache";
import { RealtimeService } from "../../common/realtime.service";
import { PRISMA } from "../../infra/infra.module";

const DEFAULT_CATEGORY = "Services";

/**
 * The setup wizard after sign-up (PLAN.md §2A, §6 `GET/PATCH /onboarding`): business details, opening hours,
 * services and prices, team (invites go through /invitations), branding. Each step saves on its own and can be revisited;
 * `tenants.onboarding_step` counts the finished steps.
 */
@Injectable()
export class OnboardingService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
    private readonly cache: MembershipCache,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  async state(a: TenantAuth) {
    return this.tx(a, (tx) => this.read(tx, a.tenantId));
  }

  private async defaultBranch(tx: Tx, tenantId: string) {
    const b =
      (await tx.branch.findFirst({ where: { tenantId, isDefault: true, deletedAt: null } })) ??
      (await tx.branch.findFirst({ where: { tenantId, deletedAt: null }, orderBy: { createdAt: "asc" } }));
    if (!b) throw new NotFoundException({ code: "NOT_FOUND", message: "This salon has no branch" });
    return b;
  }

  private async read(tx: Tx, tenantId: string) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const branch = await this.defaultBranch(tx, tenantId);
    const hours = await tx.businessHour.findMany({ where: { branchId: branch.id }, orderBy: { weekday: "asc" } });
    const services = await tx.service.findMany({
      where: { tenantId, deletedAt: null },
      include: { category: { select: { name: true } } },
      orderBy: [{ sort: "asc" }, { createdAt: "asc" }],
    });
    return {
      step: Math.min(t.onboardingStep, ONBOARDING_DONE),
      done: t.onboardingStep >= ONBOARDING_DONE,
      steps: ONBOARDING_STEPS,
      business: {
        name: t.name,
        slug: t.slug,
        businessType: t.businessType,
        phone: branch.phone,
        address: branch.address,
        city: branch.city,
        country: t.country,
        currency: t.currency,
        timezone: t.timezone,
        locale: t.locale,
      },
      hours: Array.from({ length: 7 }, (_, weekday) => {
        const h = hours.find((x) => x.weekday === weekday);
        return {
          weekday,
          isClosed: h?.isClosed ?? true,
          openTime: h?.openTime ?? null,
          closeTime: h?.closeTime ?? null,
          breakStart: h?.breakStart ?? null,
          breakEnd: h?.breakEnd ?? null,
        };
      }),
      services: services.map((s) => ({ id: s.id, name: s.name, category: s.category?.name ?? null, durationMin: s.durationMin, price: s.price.toFixed(2) })),
      branding: { brandColor: t.brandColor },
    };
  }

  async patch(a: TenantAuth, body: OnboardingPatch) {
    let modulesChanged = false;
    const state = await this.tx(a, async (tx) => {
      const tenantId = a.tenantId;
      const before = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
      switch (body.step) {
        case "business": {
          const d = body.data;
          const typeChanged = d.businessType !== before.businessType;
          await tx.tenant.update({
            where: { id: tenantId },
            data: {
              name: d.name,
              businessType: d.businessType,
              country: d.country,
              currency: d.currency,
              timezone: d.timezone,
              locale: d.locale,
              ...(typeChanged ? { enabledModules: PRESETS[d.businessType].modules } : {}),
            },
          });
          modulesChanged = typeChanged;
          const branch = await this.defaultBranch(tx, tenantId);
          await tx.branch.update({
            where: { id: branch.id },
            data: {
              phone: d.phone ?? null,
              address: d.address ?? null,
              city: d.city ?? null,
              timezone: d.timezone,
              // The first branch is named after the salon until someone renames it.
              ...(branch.name === before.name ? { name: d.name } : {}),
            },
          });
          break;
        }
        case "hours": {
          const branch = await this.defaultBranch(tx, tenantId);
          for (const d of body.data.days) {
            const row = d.isClosed
              ? { isClosed: true, openTime: null, closeTime: null, breakStart: null, breakEnd: null }
              : { isClosed: false, openTime: d.openTime ?? null, closeTime: d.closeTime ?? null, breakStart: d.breakStart ?? null, breakEnd: d.breakEnd ?? null };
            await tx.businessHour.upsert({
              where: { branchId_weekday: { branchId: branch.id, weekday: d.weekday } },
              create: { tenantId, branchId: branch.id, weekday: d.weekday, ...row },
              update: row,
            });
          }
          break;
        }
        case "services":
          await this.saveServices(tx, tenantId, body.data.services);
          break;
        case "team":
          break;
        case "branding":
          await tx.tenant.update({ where: { id: tenantId }, data: { brandColor: body.data.brandColor?.toLowerCase() ?? null } });
          break;
      }
      const finished = ONBOARDING_STEPS.indexOf(body.step) + 1;
      if (finished > before.onboardingStep) await tx.tenant.update({ where: { id: tenantId }, data: { onboardingStep: finished } });
      await this.audit.write(tx, { tenantId, userId: a.userId, action: `onboarding.${body.step}`, entity: "tenant", entityId: tenantId, ip: a.ip });
      return this.read(tx, tenantId);
    });
    if (modulesChanged) await this.cache.invalidate(a.tenantId);
    this.realtime.toTenant(a.tenantId, "tenant.updated", { step: body.step });
    return state;
  }

  /** The list is the full set: ids not sent are removed (soft delete), entries without id are created. */
  private async saveServices(tx: Tx, tenantId: string, list: { id?: string; name: string; category?: string; durationMin: number; price: string }[]) {
    const existing = await tx.service.findMany({ where: { tenantId, deletedAt: null }, select: { id: true } });
    const known = new Set(existing.map((s) => s.id));
    const unknown = list.filter((s) => s.id && !known.has(s.id));
    if (unknown.length) throw new NotFoundException({ code: "NOT_FOUND", message: "Service not found", fields: { services: ["One of these services no longer exists; reload and try again"] } });

    const keep = new Set(list.flatMap((s) => (s.id ? [s.id] : [])));
    const gone = existing.filter((s) => !keep.has(s.id)).map((s) => s.id);
    if (gone.length) await tx.service.updateMany({ where: { tenantId, id: { in: gone } }, data: { deletedAt: new Date() } });

    const categories = new Map((await tx.serviceCategory.findMany({ where: { tenantId, deletedAt: null } })).map((c) => [c.name.toLowerCase(), c.id]));
    const categoryId = async (name: string | undefined): Promise<string> => {
      const label = name?.trim() || DEFAULT_CATEGORY;
      const hit = categories.get(label.toLowerCase());
      if (hit) return hit;
      const created = await tx.serviceCategory.create({ data: { tenantId, name: label, sort: categories.size } });
      categories.set(label.toLowerCase(), created.id);
      return created.id;
    };
    const tax = await tx.taxRate.findFirst({ where: { tenantId, isDefault: true, deletedAt: null } });

    for (const [sort, s] of list.entries()) {
      const data = { name: s.name, durationMin: s.durationMin, price: new Prisma.Decimal(s.price), sort, categoryId: await categoryId(s.category) };
      if (s.id) await tx.service.update({ where: { id: s.id }, data });
      else await tx.service.create({ data: { tenantId, ...data, taxRateId: tax?.id ?? null } });
    }
  }
}
