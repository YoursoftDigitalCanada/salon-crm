// Ported from the AI agent platform (apps/api/src/modules/auth/brute-force.service.ts), with per-key limits.
import { HttpException, HttpStatus, Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { REDIS } from "../infra/infra.module";

export interface Limit {
  max: number;
  windowS: number;
}

@Injectable()
export class BruteForceService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async assertAllowed(scope: string, id: string, limit: Limit): Promise<void> {
    const n = Number((await this.redis.get(this.key(scope, id))) ?? 0);
    if (n >= limit.max) {
      const ttl = await this.redis.ttl(this.key(scope, id));
      throw new HttpException(
        { code: "RATE_LIMITED", message: `Too many attempts. Try again in ${Math.max(1, Math.ceil(ttl / 60))} min.`, retryAfter: Math.max(1, ttl) },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async hit(scope: string, id: string, limit: Limit): Promise<number> {
    const key = this.key(scope, id);
    const n = await this.redis.incr(key);
    if (n === 1) await this.redis.expire(key, limit.windowS);
    return n;
  }

  /** Count a hit and refuse when over the limit (for actions limited whether or not they succeed, e.g. sending mail). */
  async consume(scope: string, id: string, limit: Limit): Promise<void> {
    await this.assertAllowed(scope, id, limit);
    await this.hit(scope, id, limit);
  }

  async clear(scope: string, id: string): Promise<void> {
    await this.redis.del(this.key(scope, id));
  }

  private key(scope: string, id: string): string {
    return `bf:${scope}:${id.toLowerCase()}`;
  }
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
