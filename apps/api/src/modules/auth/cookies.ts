import { ForbiddenException } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Env } from "../../env";
import { REFRESH_TTL_MS } from "./tokens.service";

export const REFRESH_COOKIE = "rt";
/** Sent only to the auth routes that need it. */
export const REFRESH_COOKIE_PATH = "/api/v1/auth";

export function setRefreshCookie(reply: FastifyReply, env: Env, token: string): void {
  void reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: "strict",
    path: REFRESH_COOKIE_PATH,
    maxAge: Math.floor(REFRESH_TTL_MS / 1000),
  });
}

export function clearRefreshCookie(reply: FastifyReply, env: Env): void {
  void reply.clearCookie(REFRESH_COOKIE, { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: "strict", path: REFRESH_COOKIE_PATH });
}

export function readRefreshCookie(req: FastifyRequest): string | undefined {
  const v = req.cookies?.[REFRESH_COOKIE];
  return v && v.length <= 200 ? v : undefined;
}

/**
 * Google sign-in's browser binding (Phase 17 review finding 3, login CSRF over OAuth): a random nonce in a cookie set
 * when the browser starts at /auth/google; its hash is stored with the state, and the callback signs in only when the
 * same browser brings the same nonce back. Without it an attacker could start a sign-in with their own Google account
 * and send the victim the callback link, signing the victim into the attacker's account. httpOnly, SameSite=Lax (the
 * callback is a top-level redirect from Google), 10 minutes like the state. __Host- (Secure, Path=/, no Domain) on
 * https; a plain name in development over http, where browsers refuse __Host- cookies.
 */
export const OAUTH_NONCE_TTL_S = 10 * 60;
export function oauthNonceCookieName(env: Pick<Env, "COOKIE_SECURE">): string {
  return env.COOKIE_SECURE ? "__Host-oauth_nonce" : "oauth_nonce";
}
export function setOauthNonceCookie(reply: FastifyReply, env: Env, nonce: string): void {
  void reply.setCookie(oauthNonceCookieName(env), nonce, { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: "lax", path: "/", maxAge: OAUTH_NONCE_TTL_S });
}
export function clearOauthNonceCookie(reply: FastifyReply, env: Env): void {
  void reply.clearCookie(oauthNonceCookieName(env), { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: "lax", path: "/" });
}
export function readOauthNonceCookie(req: FastifyRequest, env: Env): string | undefined {
  const v = req.cookies?.[oauthNonceCookieName(env)];
  return v && v.length <= 200 ? v : undefined;
}

/** Cookie-authenticated endpoints: refuse browser requests from origins outside the allow-list (CSRF, on top of SameSite). */
export function assertAllowedOrigin(req: FastifyRequest, env: Env): void {
  const origin = req.headers.origin;
  if (origin && !env.CORS_ORIGINS.includes(origin)) {
    throw new ForbiddenException({ code: "BAD_ORIGIN", message: "Request origin not allowed" });
  }
}

export function clientMeta(req: FastifyRequest): { ip: string; userAgent?: string } {
  const ua = req.headers["user-agent"];
  return { ip: req.ip, userAgent: typeof ua === "string" ? ua : undefined };
}
