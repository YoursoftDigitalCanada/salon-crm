// OTP pattern ported from the AI agent platform (apps/api/src/modules/external-number/verification.service.ts):
// a 6-digit code from randomInt, kept only as an HMAC, 10 minutes, 5 tries, compared in constant time.
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
} from "@nestjs/common";
import { OTP_LENGTH, OTP_MAX_ATTEMPTS, OTP_TTL_MIN } from "@salon/shared";
import type { Redis } from "ioredis";
import { BruteForceService } from "../../common/brute-force.service";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import { SmsService } from "../sms/sms.service";

/** A verified phone stays verified this long, so picking another time after "slot taken" needs no second code. */
const VERIFIED_S = 30 * 60;
/**
 * SMS pumping protection (PLAN.md §G "OTP SMS capped per phone and IP"): a phone gets at most 3 codes per salon in
 * 10 minutes and 6 an hour across all salons; an address asks for at most 10 an hour; a salon sends at most 300 a day.
 */
export const OTP_LIMITS = {
  phoneSalon: { max: 3, windowS: 600 },
  phone: { max: 6, windowS: 3600 },
  ip: { max: 10, windowS: 3600 },
  salon: { max: 300, windowS: 86_400 },
};

const field = (name: string, message: string, code = "VALIDATION_ERROR") =>
  new BadRequestException({ code, message, fields: { [name]: [message] } });

@Injectable()
export class VerificationService {
  private readonly log = new Logger("PublicVerification");

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly bf: BruteForceService,
    private readonly sms: SmsService,
  ) {}

  private hash(tenantId: string, phone: string, code: string) {
    return createHmac("sha256", this.env.REFRESH_TOKEN_PEPPER)
      .update(`otp:${tenantId}:${phone}:${code}`)
      .digest("hex");
  }
  private key = (tenantId: string, phone: string) => `otp:${tenantId}:${phone}`;
  private okKey = (tenantId: string, phone: string) => `otp-ok:${tenantId}:${phone}`;

  /**
   * Cloudflare Turnstile: the widget's token, checked with Cloudflare. Skipped when no secret is set (MOCKED until a
   * Turnstile site exists); a set secret and a missing or rejected token is 403 CAPTCHA_FAILED.
   */
  async human(token: string | undefined, ip: string): Promise<void> {
    if (!this.env.TURNSTILE_SECRET) return;
    const refuse = () =>
      new ForbiddenException({
        code: "CAPTCHA_FAILED",
        message: "Please confirm you're not a robot and try again",
      });
    if (!token) throw refuse();
    let ok = false;
    try {
      const r = await fetch(this.env.TURNSTILE_VERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          secret: this.env.TURNSTILE_SECRET,
          response: token,
          remoteip: ip,
        }),
        signal: AbortSignal.timeout(8_000),
      });
      ok = r.ok && ((await r.json()) as { success?: boolean }).success === true;
    } catch (err) {
      this.log.warn(`turnstile check failed: ${String(err)}`);
    }
    if (!ok) throw refuse();
  }

  /** Text a code. A new code replaces the last one. */
  async send(
    tenantId: string,
    salonName: string,
    phone: string,
    ip: string,
  ): Promise<{ sent: true; expiresInS: number }> {
    await this.bf.assertAllowed("otp-phone-salon", `${tenantId}:${phone}`, OTP_LIMITS.phoneSalon);
    await this.bf.assertAllowed("otp-phone", phone, OTP_LIMITS.phone);
    await this.bf.assertAllowed("otp-ip", ip, OTP_LIMITS.ip);
    await this.bf.assertAllowed("otp-salon", tenantId, OTP_LIMITS.salon);
    await this.bf.hit("otp-phone-salon", `${tenantId}:${phone}`, OTP_LIMITS.phoneSalon);
    await this.bf.hit("otp-phone", phone, OTP_LIMITS.phone);
    await this.bf.hit("otp-ip", ip, OTP_LIMITS.ip);
    await this.bf.hit("otp-salon", tenantId, OTP_LIMITS.salon);
    const code = String(randomInt(10 ** (OTP_LENGTH - 1), 10 ** OTP_LENGTH));
    const key = this.key(tenantId, phone);
    await this.redis
      .multi()
      .del(key)
      .hset(key, { h: this.hash(tenantId, phone, code), n: "0" })
      .expire(key, OTP_TTL_MIN * 60)
      .exec();
    await this.sms.send({
      to: phone,
      kind: "booking_otp",
      tenantId,
      text: `${code} is your code to book at ${salonName}. It expires in ${OTP_TTL_MIN} minutes.`,
    });
    return { sent: true, expiresInS: OTP_TTL_MIN * 60 };
  }

  /** Has this phone shown a code lately (for this salon)? */
  async verified(tenantId: string, phone: string): Promise<boolean> {
    return (await this.redis.exists(this.okKey(tenantId, phone))) === 1;
  }

  /** Check a code: right, the phone counts as verified for a while; wrong, a try is used up. */
  async check(tenantId: string, phone: string, code: string | undefined): Promise<void> {
    if (await this.verified(tenantId, phone)) return;
    if (!code) throw field("otpCode", "Enter the code we texted you", "OTP_REQUIRED");
    const key = this.key(tenantId, phone);
    const stored = await this.redis.hget(key, "h");
    if (!stored) throw field("otpCode", "That code has expired. Ask for a new one.", "OTP_EXPIRED");
    // Count the try first: parallel guesses can't get past the limit.
    const tries = await this.redis.hincrby(key, "n", 1);
    if (tries > OTP_MAX_ATTEMPTS) {
      await this.redis.del(key);
      throw field("otpCode", "Too many wrong codes. Ask for a new one.", "OTP_EXPIRED");
    }
    const a = Buffer.from(this.hash(tenantId, phone, code), "hex");
    const b = Buffer.from(stored, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b))
      throw field("otpCode", "That code isn't right", "OTP_WRONG");
    await this.redis
      .multi()
      .del(key)
      .set(this.okKey(tenantId, phone), "1", "EX", VERIFIED_S)
      .exec();
  }
}
