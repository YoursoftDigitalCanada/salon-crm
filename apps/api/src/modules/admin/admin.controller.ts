// Phase 16 (Dev B): the super-admin API (PLAN.md §6 Admin row: /admin/tenants (list, get, patch status/plan/trial/
// flags), /admin/tenants/:id/impersonate, /admin/metrics, CRUD /admin/plans, CRUD /admin/announcements, /admin/audit).
// Every route: signed in (global AuthGuard, no salon needed), a platform admin (PlatformAdminGuard: anyone else gets
// 404), rate-limited, audited (reads by AdminReadAuditInterceptor, changes by the services with before and after).
// Next to it, two routes for every signed-in user: the dashboard's announcement banner and the impersonation banner.
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards, UseInterceptors } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import {
  type AdminBillingStatusInput,
  type AdminPlanCreateInput,
  type AdminPlanUpdateInput,
  adminPlanCreateSchema,
  adminPlanUpdateSchema,
  type AdminChangePlanInput,
  type ExtendTrialInput,
  adminBillingStatusSchema,
  adminChangePlanSchema,
  extendTrialSchema,
  type AdminAnnouncementInput,
  type AdminAnnouncementPatch,
  type AdminAuditQuery,
  type AdminFlagsInput,
  type AdminImpersonateInput,
  type AdminMonthQuery,
  type AdminUsageQuery,
  type AdminTenantsQuery,
  adminAnnouncementPatchSchema,
  adminAnnouncementSchema,
  adminAuditQuerySchema,
  adminFlagsSchema,
  adminImpersonateSchema,
  adminMonthQuerySchema,
  adminUsageQuerySchema,
  adminTenantsQuerySchema,
} from "@salon/shared";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { Auth, type AuthContext, UserOnly } from "../../common/auth-context";
import { clientMeta } from "../auth/cookies";
import { type AdminPlanView, type BillingActor, BillingService, type PlanEditResult } from "../billing/billing.service";
import { AdminReadAuditInterceptor } from "./admin-read.interceptor";
import { PlatformAdminGuard } from "./admin.guard";
import { AnnouncementsService } from "./announcements.service";
import { AuditQueryService } from "./audit-query.service";
import { ImpersonationService } from "./impersonation.service";
import { MetricsService } from "./metrics.service";
import { AdminTenantsService } from "./tenants.service";
import { UsageService } from "./usage.service";

const uuid = new ParseUUIDPipe();
const actor = (a: AuthContext): BillingActor => ({ userId: a.userId, ip: a.ip });
/** What the panel shows of billing's plan view: no provider ids (price ids, plan ids) leave the API. */
function planExtras(v: AdminPlanView | undefined) {
  if (!v) return {};
  return {
    sort: v.sort,
    yearlyPriceSet: v.yearlyPriceSet,
    subscriptions: v.subscriptions,
    addOns: v.addOns,
    history: v.priceHistory.map((h) => ({ interval: h.interval, amount: h.amount, currency: h.currency, until: h.until })),
  };
}

function planResult(r: PlanEditResult) {
  const p = r.plan;
  return {
    plan: { id: p.id, code: p.code, name: p.name, priceMonthly: Number(p.priceMonthly), priceYearly: Number(p.priceYearly), currency: p.currency, limits: p.limits, features: p.features, isPublic: p.active, ...planExtras(p) },
    newPrices: r.newPrices.map((x) => ({ provider: x.provider, interval: x.interval, amount: x.amount })),
  };
}

const impersonationsQuery = z.object({ tenantId: z.string().uuid().optional(), live: z.enum(["1", "true"]).optional() });

// Public to the global AuthGuard only so that a missing or bad token gets the same 404 as everyone else (QA, Phase
// 16): PlatformAdminGuard requires a valid platform-admin session itself.
@Public()
@UseGuards(PlatformAdminGuard)
@UseInterceptors(AdminReadAuditInterceptor)
@Controller("admin")
export class AdminController {
  constructor(
    private readonly tenants: AdminTenantsService,
    private readonly impersonation: ImpersonationService,
    private readonly metrics: MetricsService,
    private readonly usage: UsageService,
    private readonly announcements: AnnouncementsService,
    private readonly audit: AuditQueryService,
    private readonly billing: BillingService,
  ) {}

  /** The panel's gate: answers only for platform admins (everyone else: 404). */
  @Get("me")
  me(@Auth() a: AuthContext) {
    return { userId: a.userId, platformAdmin: true };
  }

  // ---- salons

  @Get("tenants")
  list(@Query(new ZodPipe(adminTenantsQuerySchema)) q: AdminTenantsQuery) {
    return this.tenants.list(q);
  }

  @Get("tenants/:id")
  detail(@Param("id", uuid) id: string) {
    return this.tenants.detail(id);
  }

  @Patch("tenants/:id/flags")
  setFlags(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(adminFlagsSchema)) body: AdminFlagsInput) {
    return this.tenants.setFlags(a, id, body);
  }

  // ---- a salon's billing: Dev A's BillingService does the work and writes the audit row (before and after)

  @Get("tenants/:id/billing")
  async billingSummary(@Param("id", uuid) id: string) {
    await this.tenants.assertExists(id);
    return this.billing.summaryFor(id);
  }

  /** Suspend (no billing event lifts it) or lift a suspension. */
  @Patch("tenants/:id/status")
  async setStatus(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(adminBillingStatusSchema)) body: AdminBillingStatusInput) {
    await this.tenants.assertExists(id);
    return this.billing.setStatus(id, body, actor(a));
  }

  @Patch("tenants/:id/plan")
  async changePlan(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(adminChangePlanSchema)) body: AdminChangePlanInput) {
    await this.tenants.assertExists(id);
    return this.billing.changePlanAsAdmin(id, body, actor(a));
  }

  @Patch("tenants/:id/trial")
  async extendTrial(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(extendTrialSchema)) body: ExtendTrialInput) {
    await this.tenants.assertExists(id);
    return this.billing.extendTrial(id, body, actor(a));
  }

  @Get("flags")
  flags() {
    return this.tenants.flagsOverview();
  }

  // ---- plans (changes go through billing: BillingService.updatePlan / createPlan, Dev A; audited there)

  @Get("plans")
  async plans() {
    const [rows, views] = await Promise.all([this.tenants.plans(), this.billing.adminPlans()]);
    const byId = new Map(views.map((v) => [v.id, v]));
    return { data: rows.data.map((r) => ({ ...r, ...planExtras(byId.get(r.id)) })) };
  }

  @Patch("plans/:id")
  async updatePlan(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(adminPlanUpdateSchema)) body: AdminPlanUpdateInput) {
    const r = await this.billing.updatePlan(id, body, actor(a));
    return planResult(r);
  }

  @Post("plans")
  async createPlan(@Auth() a: AuthContext, @Body(new ZodPipe(adminPlanCreateSchema)) body: AdminPlanCreateInput) {
    const r = await this.billing.createPlan(body, actor(a));
    return planResult(r);
  }

  // ---- impersonation

  @Post("tenants/:id/impersonate")
  impersonate(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(adminImpersonateSchema)) body: AdminImpersonateInput, @Req() req: FastifyRequest) {
    return this.impersonation.start(a, id, body, clientMeta(req));
  }

  @Get("impersonations")
  async impersonations(@Query(new ZodPipe(impersonationsQuery)) q: z.infer<typeof impersonationsQuery>) {
    return { data: await this.impersonation.list({ tenantId: q.tenantId, live: q.live !== undefined }) };
  }

  @Post("impersonations/:id/stop")
  @HttpCode(200)
  stopImpersonation(@Auth() a: AuthContext, @Param("id", uuid) id: string) {
    return this.impersonation.stopByAdmin(a, id);
  }

  // ---- numbers

  @Get("metrics")
  monthMetrics(@Query(new ZodPipe(adminMonthQuerySchema)) q: AdminMonthQuery) {
    return this.metrics.month(q.month);
  }

  @Get("usage")
  monthUsage(@Query(new ZodPipe(adminUsageQuerySchema)) q: AdminUsageQuery) {
    return this.usage.month(q.month, new Date(), { cursor: q.cursor, limit: q.limit });
  }

  // ---- announcements

  @Get("announcements")
  listAnnouncements() {
    return this.announcements.list();
  }

  @Post("announcements")
  createAnnouncement(@Auth() a: AuthContext, @Body(new ZodPipe(adminAnnouncementSchema)) body: AdminAnnouncementInput) {
    return this.announcements.create(a, body);
  }

  @Patch("announcements/:id")
  updateAnnouncement(@Auth() a: AuthContext, @Param("id", uuid) id: string, @Body(new ZodPipe(adminAnnouncementPatchSchema)) body: AdminAnnouncementPatch) {
    return this.announcements.update(a, id, body);
  }

  @Delete("announcements/:id")
  @HttpCode(204)
  async deleteAnnouncement(@Auth() a: AuthContext, @Param("id", uuid) id: string) {
    await this.announcements.remove(a, id);
  }

  // ---- audit

  @Get("audit")
  searchAudit(@Query(new ZodPipe(adminAuditQuerySchema)) q: AdminAuditQuery) {
    return this.audit.search(q);
  }
}

/** The dashboard's banner of global announcements (every signed-in user, salon or not). */
@UserOnly()
@Controller("announcements")
export class AnnouncementsController {
  constructor(private readonly announcements: AnnouncementsService) {}

  @Get()
  list(@Auth() a: AuthContext) {
    return this.announcements.forUser(a.userId);
  }

  @Post(":id/dismiss")
  @HttpCode(204)
  async dismiss(@Auth() a: AuthContext, @Param("id", uuid) id: string) {
    await this.announcements.dismiss(a.userId, id);
  }
}

/** The impersonation banner: who is really acting, until when, and the way out. */
@UserOnly()
@Controller("impersonation")
export class ImpersonationController {
  constructor(private readonly impersonation: ImpersonationService) {}

  @Get()
  async current(@Auth() a: AuthContext) {
    return { impersonation: await this.impersonation.current(a) };
  }

  @Post("stop")
  @HttpCode(204)
  async stop(@Auth() a: AuthContext) {
    await this.impersonation.stopSelf(a);
  }
}
