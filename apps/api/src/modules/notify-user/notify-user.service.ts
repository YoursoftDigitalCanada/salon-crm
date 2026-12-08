// The notifier (Phase 14; PLAN.md §2K "Notifications bell (in-app) + web push", §5.9 in_app_notifications, §6 realtime
// `notification.new`): the one way anything tells a team member something. Called inside the caller's own transaction,
// it writes one bell row per active member of the salon; once that transaction commits, each person's open tabs hear
// `notifications.changed` and their devices get a push (the worker's push.send). "Once it commits" is Postgres's own
// guarantee: a NOTIFY sent inside a transaction is delivered only when it commits, and never when it rolls back
// (PostgreSQL docs, NOTIFY). Every API process listens; one of them (a Redis claim per notice) does the fan-out.
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { PrismaClient, Tx } from "@salon/db";
import { PUSH_QUEUE, type PushJob, type Role, safeLink as sharedSafeLink } from "@salon/shared";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { Client } from "pg";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, PRISMA, REDIS } from "../../infra/infra.module";
import { connectionFromUrl } from "../../infra/queues";

export const NOTICE_CHANNEL = "user_notice";
/** pg_notify payloads must stay under 8000 bytes: this many user ids (37 bytes each) per message. */
const USERS_PER_NOTICE = 150;

export interface UserNotice {
  tenantId: string;
  /** Who to tell. Duplicates are dropped; anyone who isn't an active member of the salon is skipped. */
  userIds: string[];
  /** The kind: low_stock, review_unhappy, staff_late, chat_message… */
  type: string;
  title: string;
  body?: string | null;
  /** An in-app path ("/inventory/<id>"); anything else is kept as null. */
  link?: string | null;
  /**
   * false: the bell only, no push. For a batch that pushes one summary instead (low stock: one "N items are low" per
   * person per run, through `pushSummary`, rather than a push per item).
   */
  push?: boolean;
}

/** What travels from the transaction to the listeners (after commit). */
interface CommittedNotice {
  id: string;
  tenantId: string;
  userIds: string[];
  type: string;
  link: string | null;
  /** Refresh the people's bells (rows were written). */
  bell: boolean;
  /** Queue a push. */
  push: boolean;
  /** A low-stock summary push: how many items are low. */
  lowStockCount?: number;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** An in-app path or null (shared with the push payload: one "/", no backslash, no control characters). */
export const safeLink = sharedSafeLink;

@Injectable()
export class NotifyUserService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("NotifyUser");
  private listener?: Client;
  private push?: Queue<PushJob>;
  private closing = false;
  /** Resolves once LISTEN is in place (tests wait for it before acting). */
  ready: Promise<void> = Promise.resolve();

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleInit() {
    this.push = new Queue<PushJob>(PUSH_QUEUE, {
      connection: connectionFromUrl(this.env.REDIS_URL),
      prefix: this.env.QUEUE_PREFIX,
      defaultJobOptions: { attempts: 3, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: 1000, removeOnFail: 1000 },
    });
    this.push.on("error", (err) => {
      if (!(this.closing && /Connection is closed/.test(err.message))) this.log.warn(`push queue: ${String(err)}`);
    });
    this.ready = this.listen();
  }

  async onModuleDestroy() {
    this.closing = true;
    await this.listener?.end().catch(() => undefined);
    if (this.push) {
      await this.push.waitUntilReady().catch(() => undefined);
      await this.push.close().catch(() => undefined);
    }
  }

  /**
   * Tell these people something, inside the caller's transaction (`tx` from withTenant). One row per active member;
   * the realtime event and the push follow when the transaction commits, and never if it rolls back.
   */
  async notify(tx: Tx, n: UserNotice): Promise<{ userIds: string[] }> {
    const wanted = [...new Set(n.userIds)];
    if (!wanted.length) return { userIds: [] };
    const active = await tx.membership.findMany({
      where: { tenantId: n.tenantId, userId: { in: wanted }, status: "active" },
      select: { userId: true },
    });
    const userIds = wanted.filter((u) => active.some((m) => m.userId === u));
    if (!userIds.length) return { userIds: [] };
    const type = cut(n.type, 40);
    const link = safeLink(n.link);
    await tx.inAppNotification.createMany({
      data: userIds.map((userId) => ({
        tenantId: n.tenantId,
        userId,
        type,
        title: cut(n.title, 200),
        body: n.body ? cut(n.body, 1000) : null,
        link,
      })),
    });
    await this.commitNotices(tx, { tenantId: n.tenantId, userIds, type, link, bell: true, push: n.push !== false });
    return { userIds };
  }

  /**
   * One push per active person summing up a batch whose bell rows were written with `push: false` (low stock: "N
   * items are low"), after commit like any notice. No bell rows here.
   */
  async pushSummary(tx: Tx, n: { tenantId: string; userIds: string[]; type: string; link: string | null; lowStockCount: number }): Promise<{ userIds: string[] }> {
    const wanted = [...new Set(n.userIds)];
    if (!wanted.length || n.lowStockCount < 1) return { userIds: [] };
    const active = await tx.membership.findMany({ where: { tenantId: n.tenantId, userId: { in: wanted }, status: "active" }, select: { userId: true } });
    const userIds = wanted.filter((u) => active.some((m) => m.userId === u));
    if (!userIds.length) return { userIds: [] };
    await this.commitNotices(tx, { tenantId: n.tenantId, userIds, type: cut(n.type, 40), link: safeLink(n.link), bell: false, push: true, lowStockCount: n.lowStockCount });
    return { userIds };
  }

  /** pg_notify is delivered only when the transaction commits (PostgreSQL NOTIFY docs), so a rollback sends nothing. */
  private async commitNotices(tx: Tx, n: Omit<CommittedNotice, "id">): Promise<void> {
    for (let i = 0; i < n.userIds.length; i += USERS_PER_NOTICE) {
      const notice: CommittedNotice = { ...n, id: randomUUID(), userIds: n.userIds.slice(i, i + USERS_PER_NOTICE) };
      await tx.$executeRaw`SELECT pg_notify(${NOTICE_CHANNEL}, ${JSON.stringify(notice)})`;
    }
  }

  /** The active members of a salon with these roles (owners and managers, for "tell the heads" notices). */
  async membersWithRoles(tx: Tx, tenantId: string, roles: Role[]): Promise<string[]> {
    const rows = await tx.membership.findMany({ where: { tenantId, status: "active", role: { in: roles } }, select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  /** After commit: each person's tabs refetch the bell; their devices get a push. Done once across API processes. */
  async fanOut(n: CommittedNotice): Promise<void> {
    // If Redis can't answer, this process goes ahead (a notice told twice beats one never told); it is logged.
    const claimed = await this.redis.set(`${this.env.QUEUE_PREFIX}:notice:${n.id}`, "1", "EX", 600, "NX").catch((err: unknown) => {
      this.log.warn(`notice ${n.id}: Redis claim failed, fanning out anyway: ${String(err)}`);
      return "OK" as const;
    });
    if (claimed !== "OK") return;
    if (n.bell !== false) for (const u of n.userIds) this.realtime.toUser(u, "notifications.changed", { type: n.type });
    if (n.push === false) return;
    try {
      await this.push?.add(
        "send",
        { kind: "send", tenantId: n.tenantId, userIds: n.userIds, type: n.type, link: n.link, ...(n.lowStockCount ? { lowStockCount: n.lowStockCount } : {}) },
        { jobId: `send-${n.id}` },
      );
    } catch (err) {
      this.log.warn(`push not queued: ${String(err)}`);
    }
  }

  /** One connection listening for committed notices; if it drops it is opened again. */
  private async listen(): Promise<void> {
    if (this.closing) return;
    const c = new Client({ connectionString: this.env.DATABASE_URL, application_name: "salon-api-notices" });
    c.on("notification", (m) => {
      if (m.channel !== NOTICE_CHANNEL || !m.payload) return;
      let n: CommittedNotice;
      try {
        n = JSON.parse(m.payload) as CommittedNotice;
      } catch {
        return;
      }
      void this.fanOut(n).catch((err: unknown) => this.log.warn(`fan-out: ${String(err)}`));
    });
    c.on("error", (err) => {
      this.log.warn(`listener: ${String(err)}`);
      this.listener = undefined;
      if (!this.closing) setTimeout(() => void this.listen(), 5000).unref();
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${NOTICE_CHANNEL}`);
      if (this.closing) await c.end();
      else this.listener = c;
    } catch (err) {
      this.log.warn(`listener not started: ${String(err)}`);
      if (!this.closing) setTimeout(() => void this.listen(), 5000).unref();
    }
  }

  /** The push queue (tests read what was queued). */
  get pushQueue(): Queue<PushJob> | undefined {
    return this.push;
  }
}
