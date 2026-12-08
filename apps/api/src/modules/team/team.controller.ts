import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Req, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { acceptInviteSchema, inviteSchema, PERMISSIONS, ROLE_PERMISSIONS, tokenSchema, updateMemberSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { Auth, type AuthContext, MaybeAuth, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { AuthService } from "../auth/auth.service";
import { assertAllowedOrigin, clientMeta, setRefreshCookie } from "../auth/cookies";
import { TokensService } from "../auth/tokens.service";
import { TeamService } from "./team.service";

const tokenPipe = new ZodPipe(tokenSchema);

@Controller()
export class TeamController {
  constructor(
    private readonly team: TeamService,
    private readonly auth: AuthService,
    private readonly tokens: TokensService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @RequirePerm("team.manage")
  @Get("members")
  async members(@Auth() a: AuthContext) {
    return { data: await this.team.list(a as TenantAuth) };
  }

  @RequirePerm("team.manage")
  @NoImpersonation()
  @Patch("members/:id")
  update(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Body(new ZodPipe(updateMemberSchema)) body: z.infer<typeof updateMemberSchema>) {
    return this.team.update(a as TenantAuth, id, body);
  }

  @RequirePerm("team.manage")
  @NoImpersonation()
  @Delete("members/:id")
  @HttpCode(204)
  async remove(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    await this.team.remove(a as TenantAuth, id);
  }

  @RequirePerm("team.manage")
  @Get("invitations")
  async invitations(@Auth() a: AuthContext) {
    return { data: await this.team.listInvitations(a as TenantAuth) };
  }

  @RequirePerm("team.manage")
  @NoImpersonation()
  @Post("invitations")
  invite(@Auth() a: AuthContext, @Body(new ZodPipe(inviteSchema)) body: z.infer<typeof inviteSchema>) {
    return this.team.invite(a as TenantAuth, body.email, body.role);
  }

  @RequirePerm("team.manage")
  @NoImpersonation()
  @Delete("invitations/:id")
  @HttpCode(204)
  async revoke(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    await this.team.revokeInvitation(a as TenantAuth, id);
  }

  @Public()
  @Get("invitations/:token")
  describe(@Param("token", tokenPipe) token: string) {
    return this.team.describeInvitation(token);
  }

  /** Signed in (Bearer) → join with this account. Not signed in → create the account from name + password. */
  @Public()
  @Post("invitations/:token/accept")
  @HttpCode(200)
  async accept(
    @Param("token", tokenPipe) token: string,
    @MaybeAuth() a: AuthContext | null,
    @Body(new ZodPipe(acceptInviteSchema)) body: z.infer<typeof acceptInviteSchema>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    // Sets the session cookie: same Origin check as sign-in (login CSRF; SECURITY.md).
    assertAllowedOrigin(req, this.env);
    const r = await this.team.accept(token, a?.userId ?? null, body, req.ip);
    if (a) return this.auth.buildSession(r.userId, a.sessionId, r.tenantId);
    const { familyId, token: refresh } = await this.tokens.startSession(r.userId, clientMeta(req));
    setRefreshCookie(reply, this.env, refresh);
    return this.auth.buildSession(r.userId, familyId, r.tenantId);
  }

  /** The permission catalogue and role defaults, for the roles screen. Any member may read it. */
  @Get("roles/permissions")
  roles() {
    return { permissions: PERMISSIONS, roles: ROLE_PERMISSIONS };
  }
}
