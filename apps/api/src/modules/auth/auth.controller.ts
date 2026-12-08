import { Body, Controller, Delete, Get, HttpCode, Inject, Logger, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { forgotSchema, loginSchema, mfaVerifySchema, refreshSchema, registerSchema, resetSchema, totpCodeSchema, verifyEmailSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Auth, type AuthContext, UserOnly } from "../../common/auth-context";
import { CaptchaService } from "../../common/captcha.service";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { AuthService } from "./auth.service";
import { assertAllowedOrigin, clearOauthNonceCookie, clearRefreshCookie, clientMeta, readOauthNonceCookie, readRefreshCookie, setOauthNonceCookie, setRefreshCookie } from "./cookies";
import { GoogleAuthService } from "./google.service";
import { TokensService } from "./tokens.service";

const codeBody = z.object({ code: totpCodeSchema });

@Controller("auth")
export class AuthController {
  private readonly log = new Logger("Auth");

  constructor(
    private readonly auth: AuthService,
    private readonly google: GoogleAuthService,
    private readonly tokens: TokensService,
    @Inject(ENV) private readonly env: Env,
    private readonly captcha: CaptchaService,
  ) {}

  /** The bot-check widget the signup page draws (review log #80): { provider, siteKey }, or null when it is off. */
  @Public()
  @Get("captcha")
  captchaConfig() {
    return { captcha: this.captcha.config() };
  }

  @Public()
  @Post("register")
  async register(@Body(new ZodPipe(registerSchema)) body: z.infer<typeof registerSchema>, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    // These routes set the session cookie, so a foreign page may not post to them (login CSRF; SECURITY.md).
    assertAllowedOrigin(req, this.env);
    // The per-address signup limit first, then the bot check (CAPTCHA_PROVIDER; skipped without a secret), so a flood
    // of bad tokens is capped before it reaches the provider (review finding 15).
    const meta = clientMeta(req);
    const r = await this.auth.register(body, meta, () => this.captcha.verify(body.captchaToken, meta.ip, "signup"));
    setRefreshCookie(reply, this.env, r.refreshToken);
    void reply.status(201);
    return r.session;
  }

  @Public()
  @Post("login")
  @HttpCode(200)
  async login(@Body(new ZodPipe(loginSchema)) body: z.infer<typeof loginSchema>, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    assertAllowedOrigin(req, this.env);
    const r = await this.auth.login(body.email, body.password, body.tenantId, clientMeta(req));
    if (r.kind === "mfa") return { mfaRequired: true, mfaToken: r.mfaToken };
    setRefreshCookie(reply, this.env, r.refreshToken);
    return r.session;
  }

  @Public()
  @Post("2fa/verify")
  @HttpCode(200)
  async verifyMfa(@Body(new ZodPipe(mfaVerifySchema)) body: z.infer<typeof mfaVerifySchema>, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    assertAllowedOrigin(req, this.env);
    const r = await this.auth.verifyMfa(body.mfaToken, body.code, clientMeta(req));
    setRefreshCookie(reply, this.env, r.refreshToken);
    return r.session;
  }

  @Public()
  @Post("refresh")
  @HttpCode(200)
  async refresh(@Body(new ZodPipe(refreshSchema)) body: z.infer<typeof refreshSchema>, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    assertAllowedOrigin(req, this.env);
    try {
      const r = await this.auth.refresh(readRefreshCookie(req), body.tenantId, clientMeta(req));
      setRefreshCookie(reply, this.env, r.refreshToken);
      return r.session;
    } catch (err) {
      // A dead session must not linger in the browser; a race keeps the (already rotated) cookie of the winner.
      if ((err as { getStatus?: () => number }).getStatus?.() === 401) clearRefreshCookie(reply, this.env);
      throw err;
    }
  }

  @Public()
  @Post("logout")
  @HttpCode(204)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    assertAllowedOrigin(req, this.env);
    await this.auth.logout(readRefreshCookie(req), req.ip);
    clearRefreshCookie(reply, this.env);
  }

  @Public()
  @Post("verify-email")
  @HttpCode(204)
  async verifyEmail(@Body(new ZodPipe(verifyEmailSchema)) body: z.infer<typeof verifyEmailSchema>, @Req() req: FastifyRequest) {
    await this.auth.verifyEmail(body.token, req.ip);
  }

  @UserOnly()
  @Post("verify-email/resend")
  @HttpCode(204)
  async resendVerification(@Auth() a: AuthContext) {
    await this.auth.resendVerification(a.userId);
  }

  @Public()
  @Post("forgot")
  @HttpCode(204)
  async forgot(@Body(new ZodPipe(forgotSchema)) body: z.infer<typeof forgotSchema>, @Req() req: FastifyRequest) {
    await this.auth.forgot(body.email, req.ip);
  }

  @Public()
  @Post("reset")
  @HttpCode(204)
  async reset(@Body(new ZodPipe(resetSchema)) body: z.infer<typeof resetSchema>, @Req() req: FastifyRequest) {
    await this.auth.reset(body.token, body.password, req.ip);
  }

  // ---- 2FA management (signed in)

  @UserOnly()
  @Post("2fa/setup")
  @HttpCode(200)
  setup2fa(@Auth() a: AuthContext) {
    return this.auth.setup2fa(a.userId);
  }

  @UserOnly()
  @Post("2fa/enable")
  @HttpCode(204)
  async enable2fa(@Auth() a: AuthContext, @Body(new ZodPipe(codeBody)) body: z.infer<typeof codeBody>) {
    await this.auth.enable2fa(a.userId, body.code, a.ip);
  }

  @UserOnly()
  @Post("2fa/disable")
  @HttpCode(204)
  async disable2fa(@Auth() a: AuthContext, @Body(new ZodPipe(codeBody)) body: z.infer<typeof codeBody>) {
    await this.auth.disable2fa(a.userId, body.code, a.ip);
  }

  // ---- device sessions

  @UserOnly()
  @Get("sessions")
  async sessions(@Auth() a: AuthContext) {
    const list = await this.tokens.listSessions(a.userId);
    return { data: list.map((s) => ({ ...s, current: s.id === a.sessionId })) };
  }

  @UserOnly()
  @Delete("sessions/:id")
  @HttpCode(204)
  async revokeSession(@Auth() a: AuthContext, @Param("id", new ParseUUIDPipe()) id: string) {
    const mine = (await this.tokens.listSessions(a.userId)).some((s) => s.id === id);
    if (!mine) throw new NotFoundException({ code: "NOT_FOUND", message: "Session not found" });
    await this.tokens.revokeFamily(id);
  }

  /** Sign out every other device. */
  @UserOnly()
  @Delete("sessions")
  async revokeOthers(@Auth() a: AuthContext) {
    return { revoked: await this.tokens.revokeAllForUser(a.userId, a.sessionId) };
  }

  // ---- Google

  @Public()
  @Get("google")
  async googleStart(@Query("returnTo") returnTo: string | undefined, @Res() reply: FastifyReply) {
    const { url, nonce } = await this.google.authorizeUrl(returnTo);
    setOauthNonceCookie(reply, this.env, nonce);
    return reply.redirect(url, 302);
  }

  @Public()
  @Get("google/callback")
  async googleCallback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    // The nonce is single-use: gone whatever happens next.
    const nonce = readOauthNonceCookie(req, this.env);
    clearOauthNonceCookie(reply, this.env);
    try {
      const r = await this.google.callback(code, state, req.ip, nonce);
      const login = await this.auth.externalLogin(r.userId, clientMeta(req), "google");
      if (login.kind === "mfa") {
        // 2FA on: no session yet. The login page asks for the code; the MFA token rides in the fragment (never sent to
        // a server, never in logs) and lives 5 minutes, as after a password.
        return reply.redirect(`${this.env.WEB_URL}/login?returnTo=${encodeURIComponent(r.returnTo)}#mfa=${encodeURIComponent(login.mfaToken)}`, 302);
      }
      setRefreshCookie(reply, this.env, login.refreshToken);
      // The web app finishes with POST /auth/refresh (the cookie is now set) to get its access token.
      return reply.redirect(`${this.env.WEB_URL}/auth/callback?returnTo=${encodeURIComponent(r.returnTo)}${r.created ? "&new=1" : ""}`, 302);
    } catch (err) {
      const code = (err as { getResponse?: () => { code?: string } }).getResponse?.().code;
      if (!code) this.log.error(`google callback failed: ${err instanceof Error ? err.stack : String(err)}`);
      return reply.redirect(`${this.env.WEB_URL}/login?error=${encodeURIComponent(code ?? "OAUTH_FAILED")}`, 302);
    }
  }
}
