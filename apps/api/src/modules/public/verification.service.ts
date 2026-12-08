// OTP pattern ported from the AI agent platform (apps/api/src/modules/external-number/verification.service.ts):
// a 6-digit code from randomInt, kept only as an HMAC, 10 minutes, 5 tries, compared in constant time.
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import {
  BadRequestException,
  Inject,
  Injectable,
} from "@nestjs/common";
import { OTP_LENGTH, OTP_MAX_ATTEMPTS, OTP_TTL_MIN } from "@salon/shared";
import type { Redis } from "ioredis";
import { BruteForceService } from "../../common/brute-force.service";
import { type CaptchaAction, CaptchaService } from "../../common/captcha.service";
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
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly bf: BruteForceService,
    private readonly sms: SmsService,
    private readonly captcha: CaptchaService,
  ) {}

  private hash(tenantId: string, phone: string, code: string) {
    return createHmac("sha256", this.env.REFRESH_TOKEN_PEPPER)
      .update(`otp:${tenantId}:${phone}:${code}`)
      .digest("hex");
  }
  private key = (tenantId: string, phone: string) => `otp:${tenantId}:${phone}`;
  private okKey = (tenantId: string, phone: string) => `otp-ok:${tenantId}:${phone}`;

  /** The bot check (CaptchaService: Turnstile, hCaptcha or none, from CAPTCHA_PROVIDER); 403 CAPTCHA_FAILED. */
  async human(token: string | undefined, ip: string, action: CaptchaAction): Promise<void> {
    await this.captcha.verify(token, ip, action);
  }

  /**
   * The per-address code limit, counted before the bot check (review finding 15): a flood of requests with bad tokens is
   * capped here instead of each reaching the bot-check provider. send() checks the phone and salon caps after.
   */
  async countCodeRequest(ip: string): Promise<void> {
    await this.bf.consume("otp-ip", ip, OTP_LIMITS.ip);
  }

  /** The widget the booking page draws (null when the check is off). */
  captchaConfig() {
    return this.captcha.config();
  }

  /** Text a code. A new code replaces the last one. The per-address cap is counted first (countCodeRequest). */
  async send(
    tenantId: string,
    salonName: string,
    phone: string,
  ): Promise<{ sent: true; expiresInS: number }> {
    // The phone and salon caps, checked and counted atomically, all or none (QA finding 1: parallel sends can't pass).
    await this.bf.consumeAll([
      { scope: "otp-phone-salon", id: `${tenantId}:${phone}`, limit: OTP_LIMITS.phoneSalon },
      { scope: "otp-phone", id: phone, limit: OTP_LIMITS.phone },
      { scope: "otp-salon", id: tenantId, limit: OTP_LIMITS.salon },
    ]);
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

  /**
   * Check a code: right, the phone counts as verified for a while (a booking and a waitlist join can follow the same
   * code); wrong, a try is used up. QA review: within that while the same code must still be sent (its hash is kept),
   * so a verified phone doesn't book with any code at all ("000000"); wrong ones there count toward the same cap.
   */
  async check(tenantId: string, phone: string, code: string | undefined): Promise<void> {
    if (!code) throw field("otpCode", "Enter the code we texted you", "OTP_REQUIRED");
    const ok = this.okKey(tenantId, phone);
    const verified = await this.redis.hget(ok, "h");
    if (verified) {
      if (this.same(this.hash(tenantId, phone, code), verified)) return;
      if ((await this.redis.hincrby(ok, "n", 1)) >= OTP_MAX_ATTEMPTS) await this.redis.del(ok);
      throw field("otpCode", "That code isn't right", "OTP_WRONG");
    }
    const key = this.key(tenantId, phone);
    const stored = await this.redis.hget(key, "h");
    if (!stored) throw field("otpCode", "That code has expired. Ask for a new one.", "OTP_EXPIRED");
    // Count the try first: parallel guesses can't get past the limit.
    const tries = await this.redis.hincrby(key, "n", 1);
    if (tries > OTP_MAX_ATTEMPTS) {
      await this.redis.del(key);
      throw field("otpCode", "Too many wrong codes. Ask for a new one.", "OTP_EXPIRED");
    }
    if (!this.same(this.hash(tenantId, phone, code), stored)) throw field("otpCode", "That code isn't right", "OTP_WRONG");
    await this.redis
      .multi()
      .del(key)
      .del(ok)
      .hset(ok, { h: stored, n: "0" })
      .expire(ok, VERIFIED_S)
      .exec();
  }

  private same(hexA: string, hexB: string): boolean {
    const a = Buffer.from(hexA, "hex");
    const b = Buffer.from(hexB, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
