import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { REDIS } from "../infra/infra.module";

const TTL_SECONDS = 24 * 60 * 60;
const PENDING = "pending";

/**
 * `Idempotency-Key` on POST (PLAN.md §7): the same key from the same person in the same salon gives the first answer
 * again for 24 hours instead of doing the work twice (a double tap, a retry after a dropped connection).
 * A key reused with a different body is refused, and a retry while the first request is still running is told so.
 * Only successful answers are kept: after an error the client can retry with the same key.
 */
@Injectable()
export class IdempotencyService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async run<T>(
    scope: { tenantId: string; userId: string; route: string },
    key: string | undefined,
    body: unknown,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (key === undefined) return fn();
    if (!/^[\x21-\x7e]{1,200}$/.test(key))
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "Idempotency-Key must be 1–200 visible ASCII characters",
      });
    const k = `idem:${scope.tenantId}:${scope.userId}:${scope.route}:${key}`;
    const hash = createHash("sha256")
      .update(JSON.stringify(body ?? null))
      .digest("hex");
    const claimed = await this.redis.set(
      k,
      JSON.stringify({ state: PENDING, hash }),
      "EX",
      TTL_SECONDS,
      "NX",
    );
    if (!claimed) {
      const prev = JSON.parse((await this.redis.get(k)) ?? "null") as {
        state: string;
        hash: string;
        result?: T;
      } | null;
      if (prev && prev.hash !== hash)
        throw new ConflictException({
          code: "IDEMPOTENCY_KEY_REUSED",
          message: "This Idempotency-Key was already used for a different request",
        });
      if (prev?.state === PENDING)
        throw new ConflictException({
          code: "IDEMPOTENCY_IN_PROGRESS",
          message: "The same request is still being processed",
        });
      if (prev) return prev.result as T;
      return this.run(scope, key, body, fn); // expired between the two calls
    }
    try {
      const result = await fn();
      await this.redis.set(k, JSON.stringify({ state: "done", hash, result }), "EX", TTL_SECONDS);
      return result;
    } catch (err) {
      await this.redis.del(k);
      throw err;
    }
  }
}
