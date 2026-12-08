import { createHash, timingSafeEqual } from "node:crypto";
import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { PrismaClient } from "@salon/db";
import type { Redis } from "ioredis";
import { AuditService } from "../../common/audit.service";
import { randomToken } from "../../common/crypto";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";

interface GoogleProfile {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

const STATE_TTL_S = 10 * 60;
const nonceHash = (nonce: string) => createHash("sha256").update(`oauth-nonce:${nonce}`).digest("hex");

/**
 * "Sign in with Google": authorization-code flow with PKCE and a one-time state.
 * Endpoints come from env so tests run against a local fake. MOCKED until a Google OAuth client is set up.
 */
@Injectable()
export class GoogleAuthService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly audit: AuditService,
  ) {}

  get redirectUri(): string {
    return `${this.env.API_PUBLIC_URL}/api/v1/auth/google/callback`;
  }

  private assertConfigured(): { id: string; secret: string } {
    if (!this.env.GOOGLE_CLIENT_ID || !this.env.GOOGLE_CLIENT_SECRET) {
      throw new ServiceUnavailableException({ code: "OAUTH_NOT_CONFIGURED", message: "Google sign-in is not set up yet" });
    }
    return { id: this.env.GOOGLE_CLIENT_ID, secret: this.env.GOOGLE_CLIENT_SECRET };
  }

  /**
   * Where to send the browser, and the nonce to put in its cookie (cookies.ts setOauthNonceCookie): only its hash is
   * kept with the state, and the callback needs the cookie back (login CSRF; review finding 3).
   */
  async authorizeUrl(returnTo: string | undefined): Promise<{ url: string; nonce: string }> {
    const client = this.assertConfigured();
    const state = randomToken(24);
    const verifier = randomToken(48);
    const nonce = randomToken(32);
    const safeReturn = returnTo && /^\/[A-Za-z0-9/_?=&%.-]*$/.test(returnTo) && !returnTo.startsWith("//") ? returnTo : "/";
    await this.redis.set(`oauth:google:${state}`, JSON.stringify({ verifier, returnTo: safeReturn, nonceHash: nonceHash(nonce) }), "EX", STATE_TTL_S);
    const q = new URLSearchParams({
      client_id: client.id,
      redirect_uri: this.redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    return { url: `${this.env.GOOGLE_AUTH_URL}?${q.toString()}`, nonce };
  }

  /** Exchange the code and find, link or create the user. Returns the user id and where to send the browser. */
  async callback(code: string | undefined, state: string | undefined, ip: string, nonce: string | undefined): Promise<{ userId: string; returnTo: string; created: boolean }> {
    const client = this.assertConfigured();
    if (!code || !state) throw new BadRequestException({ code: "OAUTH_FAILED", message: "Google sign-in was cancelled" });
    const raw = await this.redis.getdel(`oauth:google:${state}`);
    if (!raw) throw new BadRequestException({ code: "OAUTH_STATE", message: "Sign-in link expired, try again" });
    const { verifier, returnTo, nonceHash: expected } = JSON.parse(raw) as { verifier: string; returnTo: string; nonceHash?: string };
    // The browser that started this sign-in must be the one finishing it (before the code is spent at Google).
    const got = nonce ? Buffer.from(nonceHash(nonce), "hex") : Buffer.alloc(0);
    const want = Buffer.from(expected ?? "", "hex");
    if (!want.length || got.length !== want.length || !timingSafeEqual(got, want))
      throw new BadRequestException({ code: "OAUTH_STATE", message: "Sign-in link expired, try again" });

    const tokenRes = await fetch(this.env.GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: client.id, client_secret: client.secret, redirect_uri: this.redirectUri, grant_type: "authorization_code", code_verifier: verifier }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!tokenRes.ok) throw new BadRequestException({ code: "OAUTH_FAILED", message: "Google did not accept the sign-in" });
    const { access_token } = (await tokenRes.json()) as { access_token?: string };
    if (!access_token) throw new BadRequestException({ code: "OAUTH_FAILED", message: "Google did not accept the sign-in" });
    const infoRes = await fetch(this.env.GOOGLE_USERINFO_URL, { headers: { Authorization: `Bearer ${access_token}` }, signal: AbortSignal.timeout(10_000) });
    if (!infoRes.ok) throw new BadRequestException({ code: "OAUTH_FAILED", message: "Could not read your Google profile" });
    const p = (await infoRes.json()) as GoogleProfile;
    if (!p.sub) throw new BadRequestException({ code: "OAUTH_FAILED", message: "Could not read your Google profile" });

    const linked = await this.prisma.oauthAccount.findUnique({ where: { provider_providerUserId: { provider: "google", providerUserId: p.sub } }, include: { user: true } });
    if (linked && !linked.user.deletedAt) return { userId: linked.userId, returnTo, created: false };

    // Link by email only when Google has verified it; otherwise anyone could claim an existing account.
    if (!p.email || p.email_verified !== true) {
      throw new BadRequestException({ code: "OAUTH_EMAIL_UNVERIFIED", message: "Your Google email is not verified" });
    }
    const email = p.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing?.deletedAt) throw new BadRequestException({ code: "ACCOUNT_CLOSED", message: "This account was closed" });
    const user =
      existing ??
      (await this.prisma.user.create({ data: { email, name: (p.name ?? email.split("@")[0] ?? "User").slice(0, 100), avatarUrl: p.picture ?? null, emailVerifiedAt: new Date() } }));
    if (existing && !existing.emailVerifiedAt) await this.prisma.user.update({ where: { id: existing.id }, data: { emailVerifiedAt: new Date() } });
    await this.prisma.oauthAccount.create({ data: { userId: user.id, provider: "google", providerUserId: p.sub } });
    await this.audit.record({ tenantId: null, userId: user.id, action: existing ? "auth.oauth_linked" : "auth.register", entity: "user", entityId: user.id, diff: { provider: "google" }, ip });
    return { userId: user.id, returnTo, created: !existing };
  }
}
