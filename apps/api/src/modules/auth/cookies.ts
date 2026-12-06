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
