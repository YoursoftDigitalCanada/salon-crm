// Ported from the AI agent platform (apps/api/src/modules/auth/brute-force.service.ts), with per-key limits.
import { HttpException, HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import { metricsCounter } from "@salon/server-kit";
import type { Redis } from "ioredis";
import { REDIS } from "../infra/infra.module";
import { rateLimitId } from "./ip";

export interface Limit {
  max: number;
  windowS: number;
}

/**
 * Check and count in one step (QA finding 1): two calls (GET, then INCR) let N parallel requests all read "under the
 * limit" before any counted, so every one got through. Refuses without counting when the key is already at the limit
 * (a client that keeps retrying doesn't push its window out), else counts; either way the key ends with a TTL.
 * Returns {allowed 1/0, seconds left}. Sets the window only when the key has none (later hits don't stretch it; a key
 * that somehow lost its TTL gets one back, so nobody is locked out for good: review finding 7).
 */
const CONSUME = `local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n >= tonumber(ARGV[2]) then
  local t = redis.call('TTL', KEYS[1])
  if t < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]); t = tonumber(ARGV[1]) end
  return {0, t}
end
redis.call('INCR', KEYS[1])
local t = redis.call('TTL', KEYS[1])
if t < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]); t = tonumber(ARGV[1]) end
return {1, t}`;

/** Give one counted attempt back (it succeeded, or a later limit refused the request); never below 0. */
const RELEASE = `local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n > 0 then return redis.call('DECR', KEYS[1]) end
return 0`;

/** Rate limits that let requests through while Redis is down (cheap reads only; see SECURITY.md "Rate limits"). */
const failOpenCount = metricsCounter({ name: "rate_limit_fail_open_total", help: "Requests let through by a rate limit because Redis was unreachable, by limit", labelNames: ["scope"] });

export interface ConsumeOptions {
  /**
   * Redis down: let the request through (warn log and rate_limit_fail_open_total) instead of failing it. Only for cheap
   * reads (the booking page, reports, published reviews). Sign-in, codes, booking, sign-up and webhooks fail closed.
   */
  failOpen?: boolean;
}

@Injectable()
export class BruteForceService {
  private readonly log = new Logger("RateLimit");
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Refuse when the limit is reached, without counting. Not safe for check-then-count (use consume()). */
  async assertAllowed(scope: string, id: string, limit: Limit): Promise<void> {
    const n = Number((await this.redis.get(this.key(scope, id))) ?? 0);
    if (n >= limit.max) throw rateLimited(await this.redis.ttl(this.key(scope, id)));
  }

  /** Several limits for one request, all or none: each is consumed in turn; one refusing gives the earlier ones back. */
  async consumeAll(items: Array<{ scope: string; id: string; limit: Limit; opts?: ConsumeOptions }>): Promise<void> {
    const done: typeof items = [];
    try {
      for (const it of items) {
        await this.consume(it.scope, it.id, it.limit, it.opts);
        done.push(it);
      }
    } catch (err) {
      for (const it of done) await this.release(it.scope, it.id).catch(() => undefined);
      throw err;
    }
  }

  /** Give back one attempt counted by consume() (a correct password, or a request a later limit refused). */
  async release(scope: string, id: string): Promise<void> {
    await this.redis.eval(RELEASE, 1, this.key(scope, id));
  }

  /**
   * Count an attempt and refuse when the limit is reached, atomically (one Lua step), so parallel requests can't all
   * pass. For actions limited whether or not they succeed (sending mail), and for guesses counted before they are
   * checked (passwords, 2FA codes: release() gives a correct one back).
   */
  async consume(scope: string, id: string, limit: Limit, opts: ConsumeOptions = {}): Promise<void> {
    try {
      const [allowed, ttl] = (await this.redis.eval(CONSUME, 1, this.key(scope, id), limit.windowS, limit.max)) as [number, number];
      if (!allowed) throw rateLimited(Number(ttl));
    } catch (err) {
      if (!opts.failOpen || err instanceof HttpException) throw err;
      failOpenCount.inc({ scope });
      this.log.warn(`Rate limit ${scope} skipped: Redis unavailable (${(err as Error).message})`);
    }
  }

  async clear(scope: string, id: string): Promise<void> {
    await this.redis.del(this.key(scope, id));
  }

  /** IPv6 addresses (alone or as a "|" part) count per /64 network (rateLimitId). */
  private key(scope: string, id: string): string {
    return `bf:${scope}:${rateLimitId(id).toLowerCase()}`;
  }
}

function rateLimited(ttl: number): HttpException {
  return new HttpException(
    { code: "RATE_LIMITED", message: `Too many attempts. Try again in ${Math.max(1, Math.ceil(ttl / 60))} min.`, retryAfter: Math.max(1, ttl) },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

export const LIMITS = {
  login: { max: 5, windowS: 15 * 60 },
  loginIp: { max: 50, windowS: 15 * 60 },
  mfa: { max: 5, windowS: 15 * 60 },
  forgot: { max: 3, windowS: 60 * 60 },
  verifyResend: { max: 5, windowS: 60 * 60 },
  register: { max: 10, windowS: 60 * 60 },
  invite: { max: 50, windowS: 24 * 60 * 60 },
} satisfies Record<string, Limit>;
