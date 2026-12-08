import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { type PrismaClient, tenantByInvitation, type Tx, withTenant } from "@salon/db";
import { effectivePermissions, grantable, isPermission, type PermissionOverrides, type Role, ROLE_RANK } from "@salon/shared";
import { AuditService } from "../../common/audit.service";
import type { TenantAuth } from "../../common/auth-context";
import { BruteForceService, LIMITS } from "../../common/brute-force.service";
import { hashPassword, randomToken, sha256Hex } from "../../common/crypto";
import { MembershipCache } from "../../common/membership-cache";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { MailService } from "../mail/mail.service";
import { mails } from "../mail/templates";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const notFound = (what: string) => new NotFoundException({ code: "NOT_FOUND", message: `${what} not found` });

/** May `actor` act on a member holding `target`? Owners: anyone. Others: only strictly lower roles. */
export function canManage(actor: Role, target: Role): boolean {
  return actor === "owner" || ROLE_RANK[target] < ROLE_RANK[actor];
}

@Injectable()
export class TeamService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(ENV) private readonly env: Env,
    private readonly audit: AuditService,
    private readonly cache: MembershipCache,
    private readonly mail: MailService,
    private readonly bf: BruteForceService,
    private readonly realtime: RealtimeService,
  ) {}

  private tx<T>(a: TenantAuth, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.prisma, a.tenantId, fn, { userId: a.userId });
  }

  async list(a: TenantAuth) {
    const rows = await this.tx(a, (tx) =>
      tx.membership.findMany({ where: { tenantId: a.tenantId }, include: { user: { select: { id: true, name: true, email: true, avatarUrl: true, lastLoginAt: true, totpSecretEnc: true } } }, orderBy: { createdAt: "asc" } }),
    );
    return rows.map((m) => ({
      id: m.id,
      userId: m.userId,
      name: m.user.name,
      email: m.user.email,
      avatarUrl: m.user.avatarUrl,
      role: m.role,
      status: m.status,
      staffId: m.staffId,
      permissions: m.permissions,
      effectivePermissions: effectivePermissions(m.role, m.permissions as PermissionOverrides),
      twoFactor: m.user.totpSecretEnc !== null,
      lastLoginAt: m.user.lastLoginAt,
      joinedAt: m.createdAt,
      isYou: m.userId === a.userId,
    }));
  }

  async update(a: TenantAuth, id: string, body: { role?: Role; status?: "active" | "disabled"; permissions?: { grant: string[]; revoke: string[] } }) {
    const result = await this.tx(a, async (tx) => {
      const m = await tx.membership.findUnique({ where: { id } });
      if (!m || m.tenantId !== a.tenantId) throw notFound("Member");
      if (m.userId === a.userId) throw new BadRequestException({ code: "CANNOT_EDIT_SELF", message: "You can't change your own role or access" });
      if (!canManage(a.role, m.role)) throw new ForbiddenException({ code: "FORBIDDEN", message: "You can't manage this member" });
      const newRole = body.role ?? m.role;
      if (body.role && !canManage(a.role, body.role)) {
        throw new ForbiddenException({ code: "FORBIDDEN", message: "You can't give that role" });
      }
      const losesOwner = m.role === "owner" && (newRole !== "owner" || body.status === "disabled");
      if (losesOwner) await this.assertNotLastOwner(tx, a.tenantId, m.id);

      let permissions = m.permissions as PermissionOverrides;
      if (body.permissions) {
        const allowed = new Set<string>(grantable(newRole));
        const grant = [...new Set(body.permissions.grant)];
        const revoke = [...new Set(body.permissions.revoke)];
        const unknown = [...grant, ...revoke].filter((p) => !isPermission(p));
        if (unknown.length) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "Unknown permissions", fields: { permissions: unknown.map((p) => `Unknown permission ${p}`) } });
        const tooMuch = grant.filter((p) => !allowed.has(p) || !a.perms.includes(p as never));
        if (tooMuch.length) throw new ForbiddenException({ code: "FORBIDDEN", message: `You can't grant: ${tooMuch.join(", ")}` });
        permissions = { grant, revoke };
      }
      const updated = await tx.membership.update({
        where: { id },
        data: { role: newRole, status: body.status ?? m.status, permissions: permissions as object },
      });
      await this.audit.write(tx, {
        tenantId: a.tenantId,
        userId: a.userId,
        action: "member.updated",
        entity: "membership",
        entityId: id,
        diff: { before: { role: m.role, status: m.status, permissions: m.permissions as object }, after: { role: updated.role, status: updated.status, permissions: permissions as object } },
        ip: a.ip,
      });
      return updated;
    });
    await this.cache.invalidate(a.tenantId, result.userId);
    if (result.status !== "active") this.realtime.removeFromTenant(a.tenantId, result.userId);
    else this.realtime.toUser(result.userId, "membership.changed", { tenantId: a.tenantId });
    this.realtime.toTenant(a.tenantId, "team.changed");
    return (await this.list(a)).find((m) => m.id === id);
  }

  async remove(a: TenantAuth, id: string): Promise<void> {
    const userId = await this.tx(a, async (tx) => {
      const m = await tx.membership.findUnique({ where: { id } });
      if (!m || m.tenantId !== a.tenantId) throw notFound("Member");
      if (m.userId === a.userId) throw new BadRequestException({ code: "CANNOT_EDIT_SELF", message: "You can't remove yourself" });
      if (!canManage(a.role, m.role)) throw new ForbiddenException({ code: "FORBIDDEN", message: "You can't manage this member" });
      if (m.role === "owner") await this.assertNotLastOwner(tx, a.tenantId, m.id);
      await tx.membership.delete({ where: { id } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "member.removed", entity: "membership", entityId: id, diff: { userId: m.userId, role: m.role }, ip: a.ip });
      return m.userId;
    });
    await this.cache.invalidate(a.tenantId, userId);
    this.realtime.removeFromTenant(a.tenantId, userId);
    this.realtime.toTenant(a.tenantId, "team.changed");
  }

  private async assertNotLastOwner(tx: Tx, tenantId: string, exceptMembershipId: string): Promise<void> {
    // Lock ALL the salon's owner rows, the one being changed too, in one order (by id), so two simultaneous demotions
    // can't both pass. Locking only the others let two owners demoting each other lock each other's row first and
    // deadlock (Postgres then aborted one: a 500 instead of LAST_OWNER). Now the second waits, re-reads the first's
    // change and is refused.
    const owners = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM memberships WHERE tenant_id = ${tenantId}::uuid AND role = 'owner' AND status = 'active' ORDER BY id FOR UPDATE`;
    if (owners.filter((o) => o.id !== exceptMembershipId).length === 0) throw new ConflictException({ code: "LAST_OWNER", message: "A salon needs at least one active owner" });
  }

  // ---------------------------------------------------------------- invitations

  async listInvitations(a: TenantAuth) {
    const rows = await this.tx(a, (tx) => tx.invitation.findMany({ where: { tenantId: a.tenantId, acceptedAt: null }, orderBy: { createdAt: "desc" } }));
    return rows.map((i) => ({ id: i.id, email: i.email, role: i.role, expiresAt: i.expiresAt, expired: i.expiresAt.getTime() < Date.now(), createdAt: i.createdAt }));
  }

  /** Create (or re-send, with a fresh link) an invitation. */
  async invite(a: TenantAuth, email: string, role: Role) {
    if (!canManage(a.role, role)) throw new ForbiddenException({ code: "FORBIDDEN", message: "You can't invite someone with that role" });
    await this.bf.consume("invite", a.tenantId, LIMITS.invite);
    const token = randomToken();
    const { invitation, salon, inviter } = await this.tx(a, async (tx) => {
      const existingUser = await tx.user.findUnique({ where: { email }, select: { id: true } });
      if (existingUser && (await tx.membership.findUnique({ where: { tenantId_userId: { tenantId: a.tenantId, userId: existingUser.id } } }))) {
        throw new ConflictException({ code: "ALREADY_MEMBER", message: "This person is already in your team", fields: { email: ["Already a team member"] } });
      }
      const open = await tx.invitation.findFirst({ where: { tenantId: a.tenantId, email, acceptedAt: null } });
      const data = { role, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + INVITE_TTL_MS), invitedBy: a.userId };
      const invitation = open
        ? await tx.invitation.update({ where: { id: open.id }, data })
        : await tx.invitation.create({ data: { tenantId: a.tenantId, email, ...data } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: open ? "invitation.resent" : "invitation.created", entity: "invitation", entityId: invitation.id, diff: { email, role }, ip: a.ip });
      const salon = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { name: true } });
      const inviter = await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { name: true } });
      return { invitation, salon, inviter };
    });
    this.mail.sendInBackground(mails.invitation(this.env.APP_NAME, email, salon.name, inviter.name, role, `${this.env.WEB_URL}/invite?token=${encodeURIComponent(token)}`));
    return { id: invitation.id, email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt };
  }

  async revokeInvitation(a: TenantAuth, id: string): Promise<void> {
    await this.tx(a, async (tx) => {
      const inv = await tx.invitation.findUnique({ where: { id } });
      if (!inv || inv.tenantId !== a.tenantId || inv.acceptedAt) throw notFound("Invitation");
      await tx.invitation.delete({ where: { id } });
      await this.audit.write(tx, { tenantId: a.tenantId, userId: a.userId, action: "invitation.revoked", entity: "invitation", entityId: id, diff: { email: inv.email }, ip: a.ip });
    });
  }

  /** What the invite link shows before accepting. */
  async describeInvitation(token: string) {
    const hash = sha256Hex(token);
    const tenantId = await tenantByInvitation(this.prisma, hash);
    if (!tenantId) throw new NotFoundException({ code: "INVITE_INVALID", message: "This invitation is invalid or has expired" });
    return withTenant(this.prisma, tenantId, async (tx) => {
      const inv = await tx.invitation.findUniqueOrThrow({ where: { tokenHash: hash } });
      const salon = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true, logoUrl: true } });
      const inviter = inv.invitedBy ? await tx.user.findUnique({ where: { id: inv.invitedBy }, select: { name: true } }) : null;
      const account = await tx.user.findUnique({ where: { email: inv.email }, select: { id: true } });
      return { tenantId, salonName: salon.name, logoUrl: salon.logoUrl, email: inv.email, role: inv.role, invitedBy: inviter?.name ?? null, accountExists: account !== null, expiresAt: inv.expiresAt };
    });
  }

  /**
   * Accept: a signed-in user whose email matches joins the salon; a new person creates an account (the invite email
   * proves the address). An existing account must sign in first. Returns the user and salon to start a session in.
   */
  async accept(token: string, signedInUserId: string | null, body: { name?: string; password?: string }, ip: string): Promise<{ userId: string; tenantId: string; newUser: boolean }> {
    const hash = sha256Hex(token);
    const tenantId = await tenantByInvitation(this.prisma, hash);
    if (!tenantId) throw new NotFoundException({ code: "INVITE_INVALID", message: "This invitation is invalid or has expired" });

    let userId = signedInUserId;
    let newUser = false;
    const inv = await withTenant(this.prisma, tenantId, (tx) => tx.invitation.findUniqueOrThrow({ where: { tokenHash: hash } }));
    if (userId) {
      const me = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
      if (me.email.toLowerCase() !== inv.email.toLowerCase()) {
        throw new ForbiddenException({ code: "INVITE_EMAIL_MISMATCH", message: `This invitation is for ${inv.email}. Sign in with that email.` });
      }
    } else {
      const existing = await this.prisma.user.findUnique({ where: { email: inv.email }, select: { id: true } });
      if (existing) throw new ConflictException({ code: "LOGIN_REQUIRED", message: "You already have an account. Sign in to accept." });
      if (!body.name || !body.password) {
        throw new BadRequestException({
          code: "VALIDATION_ERROR",
          message: "Name and password are required",
          fields: { ...(body.name ? {} : { name: ["Required"] }), ...(body.password ? {} : { password: ["Required"] }) },
        });
      }
      const created = await this.prisma.user.create({ data: { email: inv.email, name: body.name, passwordHash: await hashPassword(body.password), emailVerifiedAt: new Date() } });
      userId = created.id;
      newUser = true;
    }
    const uid = userId;
    await withTenant(
      this.prisma,
      tenantId,
      async (tx) => {
        // Only one acceptance wins, even with parallel clicks.
        const n = await tx.invitation.updateMany({ where: { id: inv.id, acceptedAt: null, expiresAt: { gt: new Date() } }, data: { acceptedAt: new Date() } });
        if (n.count !== 1) throw new NotFoundException({ code: "INVITE_INVALID", message: "This invitation is invalid or has expired" });
        const existing = await tx.membership.findUnique({ where: { tenantId_userId: { tenantId, userId: uid } } });
        if (!existing) await tx.membership.create({ data: { tenantId, userId: uid, role: inv.role } });
        await this.audit.write(tx, { tenantId, userId: uid, action: "invitation.accepted", entity: "invitation", entityId: inv.id, diff: { role: inv.role, newUser }, ip });
      },
      { userId: uid },
    ).catch(async (err: unknown) => {
      if (newUser) await this.prisma.user.delete({ where: { id: uid } }).catch(() => undefined);
      throw err;
    });
    await this.cache.invalidate(tenantId, uid);
    return { userId: uid, tenantId, newUser };
  }
}
