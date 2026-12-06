import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { REDIS } from "../infra/infra.module";

/** Access tokens live 15 min; a revoked session is remembered that long so its access tokens stop at once. */
export const ACCESS_TTL_S = 15 * 60;

@Injectable()
export class RevokedSessions {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async revoke(...familyIds: string[]): Promise<void> {
    if (!familyIds.length) return;
    const multi = this.redis.multi();
    for (const id of familyIds) multi.set(`rev:fam:${id}`, "1", "EX", ACCESS_TTL_S + 60);
    await multi.exec();
  }

  async isRevoked(familyId: string): Promise<boolean> {
    return (await this.redis.exists(`rev:fam:${familyId}`)) === 1;
  }
}
