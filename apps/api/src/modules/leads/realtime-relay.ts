// The worker has no Socket.IO: what it changes (a Lead Ads lead saved, a Page whose token stopped working) is
// published on Redis (REALTIME_RELAY_CHANNEL under QUEUE_PREFIX) after its transaction commits, and every API process
// emits it to the salon's room. Each process has its own sockets (the Socket.IO Redis adapter fans a room out to all
// of them), so only the process that gets a message emits it; each process subscribes, and Redis pub/sub delivers a
// message to every subscriber: the Socket.IO adapter's own fan-out is not used here, so there are no doubles.
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { REALTIME_RELAY_CHANNEL, RELAYED_EVENTS, type RelayMessage } from "@salon/shared";
import type { Redis } from "ioredis";
import { RealtimeService } from "../../common/realtime.service";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";

const ALLOWED = new Set<string>(RELAYED_EVENTS);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

@Injectable()
export class RealtimeRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("RealtimeRelay");
  private sub?: Redis;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly realtime: RealtimeService,
  ) {}

  get channel() {
    return `${this.env.QUEUE_PREFIX}:${REALTIME_RELAY_CHANNEL}`;
  }

  async onModuleInit() {
    this.sub = this.redis.duplicate();
    this.sub.on("error", (err: Error) => this.log.warn(`redis: ${err.message}`));
    this.sub.on("message", (_channel: string, raw: string) => this.deliver(raw));
    await this.sub.subscribe(this.channel);
  }

  async onModuleDestroy() {
    await this.sub?.quit().catch(() => undefined);
  }

  /** One relayed message: only known events, for a salon id, with a small payload. */
  deliver(raw: string): boolean {
    let m: RelayMessage;
    try {
      m = JSON.parse(raw) as RelayMessage;
    } catch {
      return false;
    }
    if (!m || typeof m.tenantId !== "string" || !UUID.test(m.tenantId) || !ALLOWED.has(m.event)) return false;
    const payload = m.payload && typeof m.payload === "object" && JSON.stringify(m.payload).length <= 2000 ? m.payload : {};
    this.realtime.toTenant(m.tenantId, m.event, payload);
    return true;
  }
}
