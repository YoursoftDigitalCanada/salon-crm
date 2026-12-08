// Web push subscriptions (Phase 14; PLAN.md §5.9 push_subscriptions, §6 `/push/subscribe`). A subscription is what
// PushSubscription.toJSON() gives (MDN): endpoint, expirationTime, keys p256dh and auth. It belongs to a person, not a
// salon (one browser, one subscription, whichever salon is open), so pushes for every salon the person is in reach it.
// An endpoint already kept for someone else (the same browser signed in as another person) moves to the current
// person: the push service gives an endpoint to one browser profile, so the latest sign-in is who is in front of it.
import { Inject, Injectable } from "@nestjs/common";
import { Prisma, type PrismaClient } from "@salon/db";
import type { PushSubscribe } from "@salon/shared";
import { PRISMA } from "../../infra/infra.module";

@Injectable()
export class PushService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /** `sessionId`: the session subscribing; ending it on the server deletes this row (TokensService.forgetPush). */
  async subscribe(userId: string, s: PushSubscribe, userAgent: string | null, sessionId: string | null = null): Promise<{ id: string }> {
    const data = {
      userId,
      sessionId,
      keys: { p256dh: s.keys.p256dh, auth: s.keys.auth },
      userAgent: userAgent ? userAgent.slice(0, 400) : null,
      expiresAt: s.expirationTime ? new Date(s.expirationTime) : null,
    };
    // Two subscribes of one endpoint at once: the loser of the insert race updates the winner's row.
    for (let attempt = 0; ; attempt++) {
      try {
        const row = await this.prisma.pushSubscription.upsert({
          where: { endpoint: s.endpoint },
          create: { endpoint: s.endpoint, ...data },
          update: data,
          select: { id: true },
        });
        return row;
      } catch (err) {
        if (attempt === 0 && err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
        throw err;
      }
    }
  }

  /** This device stops: only the person's own subscription is removed (another's endpoint is left alone). */
  async unsubscribe(userId: string, endpoint: string): Promise<number> {
    const r = await this.prisma.pushSubscription.deleteMany({ where: { endpoint, userId } });
    return r.count;
  }

  async devices(userId: string): Promise<number> {
    return this.prisma.pushSubscription.count({ where: { userId } });
  }
}
