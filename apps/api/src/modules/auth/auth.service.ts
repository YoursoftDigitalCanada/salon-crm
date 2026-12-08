import { BadRequestException, ConflictException, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { myTenants, PG, pgErrorCode, type PrismaClient, withTenant, withUser } from "@salon/db";
import { effectivePermissions, ONBOARDING_DONE, type PermissionOverrides, type RegisterInput } from "@salon/shared";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import { BruteForceService, LIMITS } from "../../common/brute-force.service";
import { decrypt, encrypt, hashPassword, verifyPassword } from "../../common/crypto";
import { MembershipCache } from "../../common/membership-cache";
import { ACCESS_TTL_S } from "../../common/sessions";
import { newTotpSecret, otpauthUrl, verifyTotp } from "../../common/totp";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { MailService } from "../mail/mail.service";
import { mails } from "../mail/templates";
import { TenantSetupService } from "../tenants/tenant-setup.service";
import { TokensService } from "./tokens.service";

export interface ClientMeta {
  ip: string;
  userAgent?: string;
}

export interface SessionPayload {
  accessToken: string;
  expiresIn: number;
  user: { id: string; email: string; name: string; phone: string | null; locale: string; emailVerified: boolean; totpEnabled: boolean; avatarUrl: string | null; isPlatformAdmin: boolean };
  tenant: {
    id: string;
    name: string;
    slug: string;
    status: string;
    role: string;
    permissions: string[];
    modules: string[];
    businessType: string;
    country: string;
    currency: string;
    timezone: string;
    locale: string;
    brandColor: string | null;
    logoUrl: string | null;
    trialEndsAt: string | null;
    /** The setup wizard is finished (PLAN.md §2A). */
    onboarded: boolean;
  } | null;
  tenants: { id: string; name: string; slug: string; status: string; role: string; logoUrl: string | null }[];
  /** Phase 16: present while a platform admin acts as this user (the dashboard shows who is really acting). */
  impersonation?: { sessionId: string; by: { id: string; name: string; email: string }; expiresAt: string };
}

export type LoginResult = { kind: "session"; session: SessionPayload; refreshToken: string } | { kind: "mfa"; mfaToken: string };

const invalidLogin = () => new UnauthorizedException({ code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" });

@Injectable()
export class AuthService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: Env,
    private readonly tokens: TokensService,
    private readonly tenants: TenantSetupService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly bf: BruteForceService,
    private readonly memberships: MembershipCache,
  ) {}

  // ---------------------------------------------------------------- register / login

  /** `human`: the bot check, run after the per-address limit is counted and before anything else (SECURITY.md). */
  async register(input: RegisterInput, meta: ClientMeta, human?: () => Promise<void>): Promise<{ session: SessionPayload; refreshToken: string }> {
    await this.bf.consume("register", meta.ip, LIMITS.register);
    await human?.();
    if (await this.prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) {
      throw new ConflictException({ code: "EMAIL_TAKEN", message: "An account with this email already exists", fields: { email: ["An account with this email already exists"] } });
    }
    const passwordHash = await hashPassword(input.password);
    let user;
    try {
      user = await this.prisma.user.create({ data: { email: input.email, name: input.name, phone: input.phone ?? null, locale: input.locale, passwordHash } });
    } catch (err) {
      if (pgErrorCode(err) === PG.uniqueViolation) {
        throw new ConflictException({ code: "EMAIL_TAKEN", message: "An account with this email already exists", fields: { email: ["An account with this email already exists"] } });
      }
      throw err;
    }
    let tenant;
    try {
      tenant = await this.tenants.create({
        ownerUserId: user.id,
        businessName: input.businessName,
        businessType: input.businessType,
        slug: input.slug,
        country: input.country,
        currency: input.currency,
        timezone: input.timezone,
        locale: input.locale,
        phone: input.phone,
      }, (tx, tenantId) =>
        tx.auditLog.createMany({ data: [{ tenantId, userId: user.id, action: "tenant.created", entity: "tenant", entityId: tenantId, ip: meta.ip }] }).then(() => undefined),
      );
    } catch (err) {
      // Don't leave an account without its salon behind when the salon could not be created.
      await this.prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
      throw err;
    }
    await this.audit.record({ tenantId: null, userId: user.id, action: "auth.register", entity: "user", entityId: user.id, ip: meta.ip });
    await this.sendVerification(user.id, user.email, user.name);
    const { familyId, token } = await this.tokens.startSession(user.id, meta);
    return { session: await this.buildSession(user.id, familyId, tenant.id), refreshToken: token };
  }

  async login(email: string, password: string, preferredTenant: string | undefined, meta: ClientMeta): Promise<LoginResult> {
    // Every attempt is counted before the password is checked, in one atomic step (QA finding 1: N parallel guesses
    // check at most `max` passwords); a correct one clears the account's counter and gives the address's back.
    await this.bf.consumeAll([
      { scope: "login", id: `${email}|${meta.ip}`, limit: LIMITS.login },
      { scope: "login-ip", id: meta.ip, limit: LIMITS.loginIp },
    ]);
    const user = await this.prisma.user.findUnique({ where: { email } });
    const ok = await verifyPassword(user && !user.deletedAt ? user.passwordHash : null, password);
    if (!user || !ok) {
      if (user) await this.audit.record({ tenantId: null, userId: user.id, action: "auth.login_failed", entity: "user", entityId: user.id, ip: meta.ip });
      throw invalidLogin();
    }
    await this.bf.clear("login", `${email}|${meta.ip}`);
    await this.bf.release("login-ip", meta.ip);
    if (user.totpSecretEnc) {
      return { kind: "mfa", mfaToken: await this.tokens.signMfa(user.id, preferredTenant ?? null) };
    }
    return { kind: "session", ...(await this.finishLogin(user.id, preferredTenant, meta, "password")) };
  }

  async verifyMfa(mfaToken: string, code: string, meta: ClientMeta): Promise<{ session: SessionPayload; refreshToken: string }> {
    const claims = await this.tokens.verifyMfa(mfaToken);
    if (!claims) throw new UnauthorizedException({ code: "MFA_EXPIRED", message: "Sign in again" });
    // Counted before the code is checked (atomic; QA finding 1); a correct code clears it, as before.
    await this.bf.consume("mfa", claims.sub, LIMITS.mfa);
    const user = await this.prisma.user.findUnique({ where: { id: claims.sub } });
    if (!user?.totpSecretEnc || user.deletedAt) {
      await this.bf.release("mfa", claims.sub);
      throw new UnauthorizedException({ code: "MFA_EXPIRED", message: "Sign in again" });
    }
    if (!(await this.checkTotp(user.id, decrypt(this.env.ENCRYPTION_KEY, user.totpSecretEnc), code))) {
      throw new UnauthorizedException({ code: "INVALID_CODE", message: "That code is not valid", fields: { code: ["That code is not valid"] } });
    }
    await this.bf.clear("mfa", claims.sub);
    return this.finishLogin(user.id, claims.tid ?? undefined, meta, "totp");
  }

  /**
   * Sign-in by another proof than the password (Google). Phase 16 review fix: 2FA applies to every way in, so a user
   * with TOTP on gets the same second step as a password login (an MFA token, then POST /auth/mfa/verify).
   */
  async externalLogin(userId: string, meta: ClientMeta, method: string): Promise<LoginResult> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { totpSecretEnc: true } });
    if (user?.totpSecretEnc) return { kind: "mfa", mfaToken: await this.tokens.signMfa(userId, null) };
    return { kind: "session", ...(await this.finishLogin(userId, undefined, meta, method)) };
  }

  async finishLogin(userId: string, preferredTenant: string | undefined, meta: ClientMeta, method: string) {
    await this.prisma.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
    const { familyId, token } = await this.tokens.startSession(userId, meta);
    const session = await this.buildSession(userId, familyId, preferredTenant);
    await this.audit.record({ tenantId: null, userId, action: "auth.login", entity: "user", entityId: userId, diff: { method }, ip: meta.ip });
    return { session, refreshToken: token };
  }

  async refresh(refreshToken: string | undefined, preferredTenant: string | undefined, meta: ClientMeta) {
    if (!refreshToken) throw new UnauthorizedException({ code: "SESSION_EXPIRED", message: "Sign in again" });
    const r = await this.tokens.rotate(refreshToken, meta);
    if (!r.ok) {
      if (r.reason === "race") throw new ConflictException({ code: "REFRESH_RACE", message: "Session was refreshed in another tab; retry" });
      throw new UnauthorizedException({ code: r.reason === "reused" ? "SESSION_REVOKED" : "SESSION_EXPIRED", message: "Sign in again" });
    }
    const user = await this.prisma.user.findUnique({ where: { id: r.userId }, select: { deletedAt: true } });
    if (!user || user.deletedAt) {
      await this.tokens.revokeFamily(r.familyId);
      throw new UnauthorizedException({ code: "SESSION_EXPIRED", message: "Sign in again" });
    }
    return { session: await this.buildSession(r.userId, r.familyId, preferredTenant), refreshToken: r.token };
  }

  async logout(refreshToken: string | undefined, ip: string): Promise<void> {
    if (!refreshToken) return;
    const fam = await this.tokens.familyOf(refreshToken);
    if (!fam) return;
    await this.tokens.revokeFamily(fam.familyId);
    await this.audit.record({ tenantId: null, userId: fam.userId, action: "auth.logout", entity: "user", entityId: fam.userId, ip });
  }

  // ---------------------------------------------------------------- session payload

  /** Access token + who/where: the preferred salon if the user may use it, else their first active one, else none. */
  async buildSession(userId: string, familyId: string, preferredTenant?: string, imp?: { impersonatorId: string; expiresInS: number }): Promise<SessionPayload> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const list = await withUser(this.prisma, userId, (tx) => myTenants(tx));
    const active = list.filter((t) => t.member_status === "active" && !["cancelled"].includes(t.status));
    const chosen = active.find((t) => t.tenant_id === preferredTenant) ?? active[0] ?? null;
    let tenant: SessionPayload["tenant"] = null;
    if (chosen) {
      const m = await this.memberships.get(chosen.tenant_id, userId);
      if (m) {
        const t = await withTenant(this.prisma, chosen.tenant_id, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: chosen.tenant_id } }), { userId });
        tenant = {
          id: chosen.tenant_id,
          name: chosen.name,
          slug: chosen.slug,
          status: chosen.status,
          role: m.role,
          permissions: m.perms,
          modules: m.modules,
          businessType: t.businessType,
          country: t.country,
          currency: t.currency,
          timezone: t.timezone,
          locale: t.locale,
          brandColor: t.brandColor,
          logoUrl: t.logoUrl,
          trialEndsAt: t.trialEndsAt?.toISOString() ?? null,
          onboarded: t.onboardingStep >= ONBOARDING_DONE,
        };
      }
    }
    return {
      accessToken: await this.tokens.signAccess(userId, familyId, tenant?.id ?? null, imp),
      expiresIn: imp ? Math.max(1, Math.min(ACCESS_TTL_S, Math.floor(imp.expiresInS))) : ACCESS_TTL_S,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
        locale: user.locale,
        emailVerified: user.emailVerifiedAt !== null,
        totpEnabled: user.totpSecretEnc !== null,
        avatarUrl: user.avatarUrl,
        isPlatformAdmin: user.isPlatformAdmin,
      },
      tenant,
      tenants: active.map((t) => ({ id: t.tenant_id, name: t.name, slug: t.slug, status: t.status, role: t.role, logoUrl: t.logo_url })),
    };
  }

  /** Effective permissions without the cache, for responses right after a change. */
  static perms(role: Parameters<typeof effectivePermissions>[0], overrides: unknown): string[] {
    return effectivePermissions(role, overrides as PermissionOverrides);
  }

  // ---------------------------------------------------------------- email verification + password reset

  async sendVerification(userId: string, email: string, name: string): Promise<void> {
    const token = await this.tokens.issueAuthToken(userId, "verify_email");
    const link = `${this.env.WEB_URL}/verify-email?token=${encodeURIComponent(token)}`;
    this.mail.sendInBackground(mails.verifyEmail(this.env.APP_NAME, email, name, link));
  }

  async resendVerification(userId: string): Promise<void> {
    await this.bf.consume("verify-resend", userId, LIMITS.verifyResend);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.emailVerifiedAt) return;
    await this.sendVerification(user.id, user.email, user.name);
  }

  async verifyEmail(token: string, ip: string): Promise<void> {
    const userId = await this.tokens.consumeAuthToken(token, "verify_email");
    if (!userId) throw new BadRequestException({ code: "INVALID_TOKEN", message: "This link is invalid or has expired" });
    await this.prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
    await this.audit.record({ tenantId: null, userId, action: "auth.email_verified", entity: "user", entityId: userId, ip });
  }

  /** Always succeeds (no account enumeration); mail goes out only for real, active accounts. */
  async forgot(email: string, ip: string): Promise<void> {
    await this.bf.consume("forgot-ip", ip, { max: 20, windowS: 3600 });
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || user.deletedAt) return;
    try {
      await this.bf.consume("forgot", email, LIMITS.forgot);
    } catch {
      return; // over the per-email limit: silently drop, the response stays the same
    }
    const token = await this.tokens.issueAuthToken(user.id, "reset_password");
    this.mail.sendInBackground(mails.resetPassword(this.env.APP_NAME, user.email, `${this.env.WEB_URL}/reset-password?token=${encodeURIComponent(token)}`));
  }

  async reset(token: string, password: string, ip: string): Promise<void> {
    const userId = await this.tokens.consumeAuthToken(token, "reset_password");
    if (!userId) throw new BadRequestException({ code: "INVALID_TOKEN", message: "This link is invalid or has expired" });
    // Reaching the inbox proves the email too.
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password), emailVerifiedAt: new Date() } });
    await this.tokens.revokeAllForUser(userId);
    await this.audit.record({ tenantId: null, userId, action: "auth.password_reset", entity: "user", entityId: userId, ip });
  }

  // ---------------------------------------------------------------- 2FA (TOTP)

  async setup2fa(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.totpSecretEnc) throw new ConflictException({ code: "MFA_ALREADY_ON", message: "Two-factor sign-in is already on" });
    const secret = newTotpSecret();
    await this.redis.set(`mfa:pending:${userId}`, encrypt(this.env.ENCRYPTION_KEY, secret), "EX", 10 * 60);
    return { secret, otpauthUrl: otpauthUrl(this.env.APP_NAME, user.email, secret) };
  }

  async enable2fa(userId: string, code: string, ip: string): Promise<void> {
    const sealed = await this.redis.get(`mfa:pending:${userId}`);
    if (!sealed) throw new BadRequestException({ code: "MFA_SETUP_EXPIRED", message: "Start the setup again" });
    await this.bf.consume("mfa", userId, LIMITS.mfa);
    if (!(await this.checkTotp(userId, decrypt(this.env.ENCRYPTION_KEY, sealed), code))) {
      throw new BadRequestException({ code: "INVALID_CODE", message: "That code is not valid", fields: { code: ["That code is not valid"] } });
    }
    await this.bf.release("mfa", userId); // a correct code isn't a wrong guess (as before: only wrong ones counted)
    await this.prisma.user.update({ where: { id: userId }, data: { totpSecretEnc: sealed } });
    await this.redis.del(`mfa:pending:${userId}`);
    await this.audit.record({ tenantId: null, userId, action: "auth.2fa_enabled", entity: "user", entityId: userId, ip });
  }

  async disable2fa(userId: string, code: string, ip: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.totpSecretEnc) return;
    await this.bf.consume("mfa", userId, LIMITS.mfa);
    if (!(await this.checkTotp(userId, decrypt(this.env.ENCRYPTION_KEY, user.totpSecretEnc), code))) {
      throw new BadRequestException({ code: "INVALID_CODE", message: "That code is not valid", fields: { code: ["That code is not valid"] } });
    }
    await this.bf.release("mfa", userId);
    await this.prisma.user.update({ where: { id: userId }, data: { totpSecretEnc: null } });
    await this.audit.record({ tenantId: null, userId, action: "auth.2fa_disabled", entity: "user", entityId: userId, ip });
  }

  /** Valid code and not a replay of an already-used time step. */
  private async checkTotp(userId: string, secret: string, code: string): Promise<boolean> {
    const step = verifyTotp(secret, code);
    if (step === null) return false;
    const fresh = await this.redis.set(`mfa:used:${userId}:${step}`, "1", "EX", 120, "NX");
    return fresh === "OK";
  }
}
