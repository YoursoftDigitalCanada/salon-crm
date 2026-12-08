import { ForbiddenException, Inject, Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { type PrismaClient, tenantByHost } from "@salon/db";
import type { Env } from "../env";
import { ENV, PRISMA } from "../infra/infra.module";

export type CaptchaProvider = "turnstile" | "hcaptcha";
/** Which form a token was made for (the widget's `action`; review finding 6): a token from one can't be spent on another. */
export type CaptchaAction = "booking" | "otp" | "signup";

/** What a browser needs to draw the widget; null when the check is off. */
export interface CaptchaConfig {
  provider: CaptchaProvider;
  siteKey: string | null;
}

/**
 * The bot check on the public booking page and on signup (PLAN.md §2 security, review log #80). CAPTCHA_PROVIDER picks
 * Turnstile (default), hCaptcha or none. Both providers verify the same way: POST form-encoded secret + response +
 * remoteip to the siteverify URL and read `success` (Turnstile: developers.cloudflare.com/turnstile; hCaptcha:
 * docs.hcaptcha.com, which also takes the expected `sitekey` so a token from another site is refused). Without the
 * chosen provider's secret the check is skipped (dev, tests; MOCKED until a site exists); with a secret, a missing or
 * rejected token, or the provider not answering, is 403 CAPTCHA_FAILED. Production refuses to start without the secret
 * and site key unless CAPTCHA_PROVIDER=none (env.ts).
 *
 * Phase 17 review (finding 6): a token is also refused when it was solved on a page that isn't ours (the provider's
 * `hostname`: the dashboard's or booking site's host, a subdomain of either, or a salon's verified custom domain), or
 * for another form (Turnstile's `action`: booking, otp or signup, set per widget; hCaptcha has no action outside its
 * Enterprise plan, so only the hostname is checked there).
 */
@Injectable()
export class CaptchaService implements OnModuleInit {
  private readonly log = new Logger("Captcha");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
  ) {}

  /** CAPTCHA_PROVIDER=none in production: allowed (env.ts), but said loudly at every start. */
  onModuleInit(): void {
    if (this.env.NODE_ENV === "production" && this.env.CAPTCHA_PROVIDER === "none")
      this.log.warn("CAPTCHA_PROVIDER=none in production: no bot check on sign-up, booking codes or online booking (only the per-address limits). Set turnstile or hcaptcha (GO_LIVE.md row 9).");
  }

  private settings(): { provider: CaptchaProvider; secret: string; siteKey?: string; url: string } | null {
    const e = this.env;
    if (e.CAPTCHA_PROVIDER === "hcaptcha" && e.HCAPTCHA_SECRET) return { provider: "hcaptcha", secret: e.HCAPTCHA_SECRET, siteKey: e.HCAPTCHA_SITE_KEY, url: e.HCAPTCHA_VERIFY_URL };
    if (e.CAPTCHA_PROVIDER === "turnstile" && e.TURNSTILE_SECRET) return { provider: "turnstile", secret: e.TURNSTILE_SECRET, siteKey: e.TURNSTILE_SITE_KEY, url: e.TURNSTILE_VERIFY_URL };
    return null;
  }

  config(): CaptchaConfig | null {
    const s = this.settings();
    return s ? { provider: s.provider, siteKey: s.siteKey ?? null } : null;
  }

  async verify(token: string | undefined, ip: string, action: CaptchaAction): Promise<void> {
    const s = this.settings();
    if (!s) return;
    const refuse = () => new ForbiddenException({ code: "CAPTCHA_FAILED", message: "Please confirm you're not a robot and try again" });
    if (!token) throw refuse();
    type Answer = { success?: boolean; hostname?: string; action?: string };
    let answer = null as Answer | null;
    try {
      const body = new URLSearchParams({ secret: s.secret, response: token, remoteip: ip });
      if (s.provider === "hcaptcha" && s.siteKey) body.set("sitekey", s.siteKey);
      const r = await fetch(s.url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(8_000),
      });
      if (r.ok) answer = (await r.json()) as Answer;
    } catch (err) {
      this.log.warn(`${s.provider} check failed: ${String(err)}`);
    }
    if (answer?.success !== true) throw refuse();
    if (s.provider === "turnstile" && answer.action !== action) {
      this.log.warn(`turnstile token for action ${String(answer.action)} used for ${action}`);
      throw refuse();
    }
    if (!(await this.ourHost(answer.hostname))) {
      this.log.warn(`${s.provider} token solved on ${String(answer.hostname)}`);
      throw refuse();
    }
  }

  /**
   * Ours: DOMAIN (the shared parent of the dashboard and booking hosts, app.yourcrm.com and book.yourcrm.com →
   * yourcrm.com) or any subdomain of it (salon subdomains), else the two hosts themselves and their subdomains when they
   * share no parent (localhost), or a salon's verified custom domain.
   */
  private async ourHost(raw: string | undefined): Promise<boolean> {
    const host = raw?.trim().toLowerCase().replace(/\.$/, "");
    if (!host) return false;
    for (const base of platformDomains(this.env)) if (host === base || host.endsWith(`.${base}`)) return true;
    return Boolean(await tenantByHost(this.prisma, host));
  }
}

/**
 * Suffixes under which unrelated people hold names (two-label public suffixes and shared hosting), so a common parent of
 * WEB_URL and BOOKING_URL there is not ours (QA review: app.one.co.uk and book.two.co.uk must not allow all of co.uk).
 * Only for the fallback: set DOMAIN in production.
 */
const SHARED_SUFFIXES = new Set(["vercel.app", "netlify.app", "herokuapp.com", "pages.dev", "workers.dev", "github.io", "onrender.com", "fly.dev", "azurewebsites.net", "cloudfront.net", "appspot.com", "web.app", "firebaseapp.com"]);
const GENERIC_SLD = new Set(["co", "com", "net", "org", "gov", "ac", "edu", "ltd", "plc", "nic", "gen", "res"]);

function isPublicSuffix(labels: string[]): boolean {
  if (labels.length < 2) return true;
  const name = labels.join(".");
  if (SHARED_SUFFIXES.has(name)) return true;
  // co.uk, com.au, org.in …: a generic second level under a two-letter country code.
  return labels.length === 2 && labels[1]!.length === 2 && GENERIC_SLD.has(labels[0]!);
}

/**
 * The platform's domains for the bot check's hostname: DOMAIN when set (QA review); else the common parent of WEB_URL's
 * and BOOKING_URL's hosts when that is a registrable name (never a bare public suffix), else the two hosts themselves.
 */
export function platformDomains(env: Pick<Env, "WEB_URL" | "BOOKING_URL"> & { DOMAIN?: string }): string[] {
  if (env.DOMAIN) return [env.DOMAIN.toLowerCase().replace(/\.$/, "")];
  const web = new URL(env.WEB_URL).hostname.toLowerCase().split(".");
  const booking = new URL(env.BOOKING_URL).hostname.toLowerCase().split(".");
  const common: string[] = [];
  while (web.length > common.length && booking.length > common.length && web[web.length - 1 - common.length] === booking[booking.length - 1 - common.length])
    common.unshift(web[web.length - 1 - common.length]!);
  if (common.length >= 2 && !isPublicSuffix(common)) return [common.join(".")];
  return [...new Set([web.join("."), booking.join(".")])];
}
