// Phase 16 (Dev B): the super-admin's salons (PLAN.md §2A "tenant list/search", §6 Admin row "/admin/tenants (list,
// get, patch status/plan/trial/flags)"). Read across salons through the platform connection; a salon's own data
// (its feature flags) is changed through the application's path (withTenant as app_user), audited in the same
// transaction with the before and after.
import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { Prisma, type PrismaClient, withTenant } from "@salon/db";
import { type AdminFlagsInput, type AdminTenantsQuery, FEATURE_FLAGS, featureOn, supportLabel } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { AuthContext } from "../../common/auth-context";
import { PRISMA } from "../../infra/infra.module";
import { notFound } from "./admin.guard";
import { ImpersonationService } from "./impersonation.service";
import { UsageService } from "./usage.service";
import { PlatformDb } from "./platform-db";

const badCursor = () => new BadRequestException({ code: "VALIDATION_ERROR", message: "This page link isn't valid", fields: { cursor: ["This page link isn't valid"] } });
const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(c: string): { at: Date; id: string } {
  const [iso, id] = Buffer.from(c, "base64url").toString().split("|");
  const at = new Date(iso ?? "");
  if (!id || !/^[0-9a-f-]{36}$/.test(id) || Number.isNaN(at.getTime())) throw badCursor();
  return { at, id };
}
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  trial_ends_at: Date | null;
  created_at: Date;
  country: string;
  currency: string;
  plan_code: string | null;
  plan_name: string | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  owner_phone: string | null;
  members: number;
}

export interface AdminTenantItem {
  id: string;
  name: string;
  slug: string;
  status: string;
  plan: { code: string; name: string } | null;
  trialEndsAt: string | null;
  createdAt: string;
  country: string;
  currency: string;
  owner: { id: string; name: string; email: string; phone: string | null } | null;
  members: number;
}

const item = (r: TenantRow): AdminTenantItem => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  status: r.status,
  plan: r.plan_code ? { code: r.plan_code, name: r.plan_name ?? r.plan_code } : null,
  trialEndsAt: r.trial_ends_at?.toISOString() ?? null,
  createdAt: r.created_at.toISOString(),
  country: r.country,
  currency: r.currency,
  owner: r.owner_id ? { id: r.owner_id, name: r.owner_name ?? "", email: r.owner_email ?? "", phone: r.owner_phone } : null,
  members: Number(r.members),
});

@Injectable()
export class AdminTenantsService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly platform: PlatformDb,
    private readonly audit: AuditService,
    private readonly impersonations: ImpersonationService,
    private readonly usage: UsageService,
  ) {}

  /** Newest first. q: part of the salon's name or slug, or its owner's email, or (4+ digits) its owner's phone. */
  async list(q: AdminTenantsQuery): Promise<{ data: AdminTenantItem[]; next: string | null }> {
    const conds: Prisma.Sql[] = [Prisma.sql`t.deleted_at IS NULL`];
    if (q.status) conds.push(Prisma.sql`t.status = ${q.status}::"TenantStatus"`);
    if (q.q) {
      const like = `%${escapeLike(q.q)}%`;
      const digits = q.q.replace(/\D/g, "");
      const phone = digits.length >= 4 ? Prisma.sql`OR regexp_replace(coalesce(ou.phone, ''), '\\D', '', 'g') LIKE ${`%${digits}%`}` : Prisma.empty;
      conds.push(Prisma.sql`(t.name ILIKE ${like} OR t.slug::text ILIKE ${like} OR EXISTS (
        SELECT 1 FROM memberships om JOIN users ou ON ou.id = om.user_id
         WHERE om.tenant_id = t.id AND om.role = 'owner' AND (ou.email::text ILIKE ${like} ${phone})))`);
    }
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      conds.push(Prisma.sql`(t.created_at, t.id) < (${c.at}, ${c.id}::uuid)`);
    }
    const rows = await this.platform.db.$queryRaw<TenantRow[]>`
      SELECT t.id, t.name, t.slug::text AS slug, t.status::text AS status, t.trial_ends_at, t.created_at, t.country, t.currency,
             p.code AS plan_code, p.name AS plan_name,
             o.user_id AS owner_id, u.name AS owner_name, u.email::text AS owner_email, u.phone AS owner_phone,
             (SELECT count(*) FROM memberships m2 WHERE m2.tenant_id = t.id AND m2.status = 'active')::int AS members
        FROM tenants t
        LEFT JOIN plans p ON p.id = t.plan_id
        LEFT JOIN LATERAL (
          SELECT m.user_id FROM memberships m WHERE m.tenant_id = t.id AND m.role = 'owner' AND m.status = 'active'
           ORDER BY m.created_at LIMIT 1) o ON true
        LEFT JOIN users u ON u.id = o.user_id
       WHERE ${Prisma.join(conds, " AND ")}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT ${q.limit + 1}`;
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return { data: page.map(item), next: more && last ? encodeCursor(last.created_at, last.id) : null };
  }

  /** One salon: owner, plan and subscription, status, trial end, this month's usage, members, flags, recent audit. */
  async detail(tenantId: string, now = new Date()) {
    const db = this.platform.db;
    const [row] = await db.$queryRaw<TenantRow[]>`
      SELECT t.id, t.name, t.slug::text AS slug, t.status::text AS status, t.trial_ends_at, t.created_at, t.country, t.currency,
             p.code AS plan_code, p.name AS plan_name,
             o.user_id AS owner_id, u.name AS owner_name, u.email::text AS owner_email, u.phone AS owner_phone,
             (SELECT count(*) FROM memberships m2 WHERE m2.tenant_id = t.id AND m2.status = 'active')::int AS members
        FROM tenants t
        LEFT JOIN plans p ON p.id = t.plan_id
        LEFT JOIN LATERAL (
          SELECT m.user_id FROM memberships m WHERE m.tenant_id = t.id AND m.role = 'owner' AND m.status = 'active'
           ORDER BY m.created_at LIMIT 1) o ON true
        LEFT JOIN users u ON u.id = o.user_id
       WHERE t.id = ${tenantId}::uuid AND t.deleted_at IS NULL`;
    if (!row) throw notFound();
    const t = await db.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true, locale: true, businessType: true, featureFlags: true, enabledModules: true, planId: true } });
    const members = await db.membership.findMany({
      where: { tenantId },
      orderBy: [{ role: "asc" }, { createdAt: "asc" }],
      select: { id: true, role: true, status: true, createdAt: true, user: { select: { id: true, name: true, email: true, phone: true, lastLoginAt: true, isPlatformAdmin: true, deletedAt: true } } },
    });
    const subscription = await db.subscription.findFirst({
      where: { tenantId },
      orderBy: { createdAt: "desc" },
      select: { provider: true, status: true, interval: true, quantity: true, currentPeriodStart: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, createdAt: true },
    });
    const audit = await db.auditLog.findMany({
      where: { OR: [{ tenantId }, { tenantId: null, entity: "tenant", entityId: tenantId }] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 20,
      select: { id: true, action: true, entity: true, entityId: true, userId: true, impersonatorId: true, diff: true, createdAt: true },
    });
    const names = await this.userNames([...audit.flatMap((x) => [x.userId, x.impersonatorId])]);
    return {
      ...item(row),
      timezone: t.timezone,
      locale: t.locale,
      businessType: t.businessType,
      modules: t.enabledModules,
      flags: FEATURE_FLAGS.map((f) => ({ key: f.key, label: f.label, description: f.description, enabled: featureOn(t.featureFlags, f.key) })),
      subscription: subscription
        ? {
            provider: subscription.provider,
            status: subscription.status,
            interval: subscription.interval,
            quantity: subscription.quantity,
            currentPeriodStart: subscription.currentPeriodStart?.toISOString() ?? null,
            currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            startedAt: subscription.createdAt.toISOString(),
          }
        : null,
      usage: await this.usage.forTenant(tenantId, now),
      members: members.map((m) => ({
        membershipId: m.id,
        role: m.role,
        status: m.status,
        joinedAt: m.createdAt.toISOString(),
        user: { id: m.user.id, name: m.user.name, email: m.user.email, phone: m.user.phone, lastLoginAt: m.user.lastLoginAt?.toISOString() ?? null, isPlatformAdmin: m.user.isPlatformAdmin, deleted: m.user.deletedAt !== null },
      })),
      impersonations: (await this.impersonations.list({ tenantId })).slice(0, 10),
      recentAudit: audit.map((x) => ({
        id: x.id,
        action: x.action,
        entity: x.entity,
        entityId: x.entityId,
        user: x.userId ? { id: x.userId, name: names.get(x.userId) ?? "" } : null,
        impersonator: x.impersonatorId ? { id: x.impersonatorId, name: names.get(x.impersonatorId) ?? "" } : null,
        actor: x.impersonatorId ? supportLabel(x.userId ? (names.get(x.userId) ?? "") : "") : x.userId ? (names.get(x.userId) ?? null) : null,
        diff: x.diff,
        at: x.createdAt.toISOString(),
      })),
    };
  }

  /** 404 for an unknown or deleted salon (before handing it to billing). */
  async assertExists(tenantId: string): Promise<void> {
    if (!(await this.platform.db.tenant.count({ where: { id: tenantId, deletedAt: null } }))) throw notFound();
  }

  /** PATCH /admin/tenants/:id/flags: set or clear catalogue flags; the salon's audit trail gets the before and after. */
  async setFlags(admin: AuthContext, tenantId: string, input: AdminFlagsInput) {
    const exists = await this.platform.db.tenant.count({ where: { id: tenantId, deletedAt: null } });
    if (!exists) throw notFound();
    return withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        // Row lock: two admins toggling at once never lose each other's change.
        await tx.$queryRaw`SELECT 1 FROM tenants WHERE id = ${tenantId}::uuid FOR UPDATE`;
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { featureFlags: true } });
        const before = flagsObject(t.featureFlags);
        const after: Record<string, boolean> = { ...before };
        for (const [k, on] of Object.entries(input.flags)) {
          if (on) after[k] = true;
          else delete after[k];
        }
        await tx.tenant.update({ where: { id: tenantId }, data: { featureFlags: after } });
        await this.audit.write(tx, {
          tenantId,
          userId: admin.userId,
          impersonatorId: null,
          action: "admin.tenant.flags_changed",
          entity: "tenant",
          entityId: tenantId,
          diff: { before, after },
          ip: admin.ip,
        });
        return { flags: FEATURE_FLAGS.map((f) => ({ key: f.key, label: f.label, description: f.description, enabled: featureOn(after, f.key) })) };
      },
      { userId: admin.userId },
    );
  }

  /** GET /admin/flags: the catalogue, and which salons have each flag on. */
  async flagsOverview() {
    const rows = await this.platform.db.$queryRaw<Array<{ key: string; id: string; name: string; slug: string }>>`
      SELECT f.key, t.id, t.name, t.slug::text AS slug
        FROM tenants t CROSS JOIN LATERAL jsonb_object_keys(t.feature_flags) AS f(key)
       WHERE t.deleted_at IS NULL AND t.feature_flags -> f.key = 'true'::jsonb
       ORDER BY t.name`;
    return {
      data: FEATURE_FLAGS.map((f) => ({ key: f.key, label: f.label, description: f.description, tenants: rows.filter((r) => r.key === f.key).map(({ id, name, slug }) => ({ id, name, slug })) })),
    };
  }

  /**
   * GET /admin/plans: every plan (public or not) with its prices and how many salons are on it. Read-only here:
   * changing a salon's plan goes through billing (BillingService.changePlanAsAdmin); editing a plan's prices is left
   * to billing too (its provider prices must follow) — to be confirmed with Dev A.
   */
  async plans() {
    const rows = await this.platform.db.$queryRaw<
      Array<{ id: string; code: string; name: string; price_monthly: Prisma.Decimal; price_yearly: Prisma.Decimal; currency: string; limits: unknown; features: unknown; is_public: boolean; sort: number; salons: number; paying: number }>
    >`
      SELECT p.id, p.code, p.name, p.price_monthly, p.price_yearly, p.currency, p.limits, p.features, p.is_public, p.sort,
             (SELECT count(*) FROM tenants t WHERE t.plan_id = p.id AND t.deleted_at IS NULL)::int AS salons,
             (SELECT count(*) FROM subscriptions s WHERE s.plan_id = p.id AND s.status IN ('active', 'past_due'))::int AS paying
        FROM plans p ORDER BY p.sort, p.code`;
    return {
      data: rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        priceMonthly: Number(r.price_monthly),
        priceYearly: Number(r.price_yearly),
        currency: r.currency,
        limits: r.limits,
        features: r.features,
        isPublic: r.is_public,
        salons: r.salons,
        paying: r.paying,
      })),
    };
  }

  private async userNames(ids: Array<string | null>): Promise<Map<string, string>> {
    const want = [...new Set(ids.filter((x): x is string => !!x))];
    if (!want.length) return new Map();
    const users = await this.platform.db.user.findMany({ where: { id: { in: want } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }
}

/** Only `true` keys of the catalogue survive (anything else in the column is dropped on the next change). */
function flagsObject(v: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const f of FEATURE_FLAGS) if (featureOn(v, f.key)) out[f.key] = true;
  return out;
}
