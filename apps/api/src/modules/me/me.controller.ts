import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Patch,
  Post,
} from "@nestjs/common";
import { myTenants, type PrismaClient, withUser } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import {
  businessTypeSchema,
  countrySchema,
  currencySchema,
  DEFAULT_TIME_ZONE,
  localeSchema,
  slugSchema,
  switchTenantSchema,
  timeZoneSchema,
  updateMeSchema,
} from "@salon/shared";
import { z } from "zod";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, UserOnly } from "../../common/auth-context";
import { hashPassword, verifyPassword } from "../../common/crypto";
import { PRISMA } from "../../infra/infra.module";
import { AuthService } from "../auth/auth.service";
import { TokensService } from "../auth/tokens.service";
import { TenantSetupService } from "../tenants/tenant-setup.service";

const createTenantSchema = z.object({
  businessName: z.string().trim().min(1).max(120),
  businessType: businessTypeSchema.default("salon"),
  slug: slugSchema.optional(),
  country: countrySchema.optional(),
  currency: currencySchema.optional(),
  timezone: timeZoneSchema.default(DEFAULT_TIME_ZONE),
  locale: localeSchema.default("en"),
});

@Controller()
export class MeController {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly auth: AuthService,
    private readonly tokens: TokensService,
    private readonly setup: TenantSetupService,
    private readonly audit: AuditService,
  ) {}

  /** Who am I, where am I, and which salons can I switch to. */
  @UserOnly()
  @Get("me")
  async me(@Auth() a: AuthContext) {
    const {
      accessToken: _t,
      expiresIn: _e,
      ...rest
    } = await this.auth.buildSession(a.userId, a.sessionId, a.tenantId ?? undefined);
    return rest;
  }

  @UserOnly()
  @Patch("me")
  async update(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(updateMeSchema)) body: z.infer<typeof updateMeSchema>,
  ) {
    const data: { name?: string; phone?: string | null; locale?: string; passwordHash?: string } =
      {};
    if (body.name !== undefined) data.name = body.name;
    if (body.phone !== undefined) data.phone = body.phone;
    if (body.locale !== undefined) data.locale = body.locale;
    if (body.newPassword) {
      const user = await this.prisma.user.findUniqueOrThrow({ where: { id: a.userId } });
      // Google-only accounts have no password yet: they may set one without a current password.
      if (
        user.passwordHash &&
        !(await verifyPassword(user.passwordHash, body.currentPassword ?? ""))
      ) {
        throw new BadRequestException({
          code: "INVALID_PASSWORD",
          message: "Current password is incorrect",
          fields: { currentPassword: ["Current password is incorrect"] },
        });
      }
      data.passwordHash = await hashPassword(body.newPassword);
    }
    await this.prisma.user.update({ where: { id: a.userId }, data });
    if (data.passwordHash) {
      await this.tokens.revokeAllForUser(a.userId, a.sessionId);
      await this.audit.record({
        tenantId: null,
        userId: a.userId,
        action: "auth.password_changed",
        entity: "user",
        entityId: a.userId,
        ip: a.ip,
      });
    }
    return this.me(a);
  }

  @UserOnly()
  @Get("me/tenants")
  async tenants(@Auth() a: AuthContext) {
    const list = await withUser(this.prisma, a.userId, (tx) => myTenants(tx));
    return {
      data: list.map((t) => ({
        id: t.tenant_id,
        name: t.name,
        slug: t.slug,
        status: t.status,
        role: t.role,
        memberStatus: t.member_status,
        logoUrl: t.logo_url,
        current: t.tenant_id === a.tenantId,
      })),
    };
  }

  /** New access token for another salon the user belongs to (the refresh cookie and session stay the same). */
  @UserOnly()
  @Post("me/switch-tenant")
  @HttpCode(200)
  async switchTenant(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(switchTenantSchema)) body: z.infer<typeof switchTenantSchema>,
  ) {
    const session = await this.auth.buildSession(a.userId, a.sessionId, body.tenantId);
    if (session.tenant?.id !== body.tenantId) {
      throw new ForbiddenException({
        code: "NO_ACCESS",
        message: "You don't have access to that salon",
      });
    }
    await this.audit.record({
      tenantId: body.tenantId,
      userId: a.userId,
      action: "tenant.switched",
      entity: "tenant",
      entityId: body.tenantId,
      ip: a.ip,
    });
    return session;
  }

  /** Create another salon (multi-location owners, or a Google sign-up with no salon yet). Returns a session in it. */
  @UserOnly()
  @Post("tenants")
  async createTenant(
    @Auth() a: AuthContext,
    @Body(new ZodPipe(createTenantSchema)) body: z.infer<typeof createTenantSchema>,
  ) {
    const owned = (await withUser(this.prisma, a.userId, (tx) => myTenants(tx))).filter(
      (t) => t.role === "owner",
    ).length;
    if (owned >= 20)
      throw new ForbiddenException({
        code: "TENANT_LIMIT",
        message: "Contact support to add more salons",
      });
    const t = await this.setup.create({ ownerUserId: a.userId, ...body }, (tx, tenantId) =>
      tx.auditLog
        .createMany({
          data: [
            {
              tenantId,
              userId: a.userId,
              action: "tenant.created",
              entity: "tenant",
              entityId: tenantId,
              ip: a.ip,
            },
          ],
        })
        .then(() => undefined),
    );
    return this.auth.buildSession(a.userId, a.sessionId, t.id);
  }
}
