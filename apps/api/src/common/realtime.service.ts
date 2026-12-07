import type { Server as HttpServer } from "node:http";
import { Inject, Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { createAdapter } from "@socket.io/redis-adapter";
import type { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";
import type { Env } from "../env";
import { ENV, REDIS } from "../infra/infra.module";
import type { AccessClaims } from "./auth.guard";
import { MembershipCache } from "./membership-cache";
import { RevokedSessions } from "./sessions";

export interface SocketIdentity {
  userId: string;
  sessionId: string;
  tenantId: string | null;
}

/** Rooms (PLAN.md §6 realtime): one per salon, one per user, one per device session (to cut it off on sign-out). */
export const rooms = {
  tenant: (id: string) => `tenant:${id}`,
  user: (id: string) => `user:${id}`,
  session: (id: string) => `session:${id}`,
};

/**
 * Socket.IO on the API's own HTTP server, with the Redis adapter so every API replica reaches every socket.
 * Clients connect with `auth: { token: <access token> }`; the same checks as the HTTP guard apply
 * (valid signature, session not revoked, active membership in a non-suspended salon).
 */
@Injectable()
export class RealtimeService implements OnApplicationShutdown {
  private readonly log = new Logger("Realtime");
  private io: Server | null = null;
  private clients: Redis[] = [];

  constructor(
    private readonly jwt: JwtService,
    private readonly memberships: MembershipCache,
    private readonly revoked: RevokedSessions,
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  attach(server: HttpServer): void {
    if (this.io) return;
    const pub = this.redis.duplicate();
    const sub = this.redis.duplicate();
    for (const c of [pub, sub]) c.on("error", (err: Error) => this.log.warn(`redis adapter: ${err.message}`));
    this.clients = [pub, sub];
    this.io = new Server(server, {
      path: "/socket.io",
      serveClient: false,
      cors: { origin: this.env.CORS_ORIGINS, credentials: true },
      adapter: createAdapter(pub, sub),
      // Small payloads only: events tell the client what changed, it refetches through the API.
      maxHttpBufferSize: 64 * 1024,
    });
    this.io.use((socket, next) => {
      this.identify(socket)
        .then((who) => {
          socket.data.who = who;
          next();
        })
        .catch((err: Error) => next(err));
    });
    this.io.on("connection", (socket) => {
      const who = socket.data.who as SocketIdentity;
      void socket.join([rooms.user(who.userId), rooms.session(who.sessionId), ...(who.tenantId ? [rooms.tenant(who.tenantId)] : [])]);
      socket.emit("ready", { tenantId: who.tenantId });
    });
  }

  private async identify(socket: Socket): Promise<SocketIdentity> {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    const fail = (code: string, message: string) => Object.assign(new Error(message), { data: { code } });
    if (typeof token !== "string" || !token) throw fail("UNAUTHENTICATED", "Sign in first");
    let claims: AccessClaims;
    try {
      claims = await this.jwt.verifyAsync<AccessClaims>(token, { secret: this.env.JWT_ACCESS_SECRET, algorithms: ["HS256"] });
    } catch {
      throw fail("SESSION_EXPIRED", "Your session has expired");
    }
    if (claims.typ !== "access" || typeof claims.sub !== "string" || typeof claims.sid !== "string") throw fail("SESSION_EXPIRED", "Your session has expired");
    if (await this.revoked.isRevoked(claims.sid)) throw fail("SESSION_EXPIRED", "Your session has expired");
    if (!claims.tid) return { userId: claims.sub, sessionId: claims.sid, tenantId: null };
    const m = await this.memberships.get(claims.tid, claims.sub);
    if (!m || m.tenantDeleted || m.status !== "active") throw fail("NO_ACCESS", "You no longer have access to this salon");
    if (m.tenantStatus === "suspended" || m.tenantStatus === "cancelled") throw fail("TENANT_SUSPENDED", "This salon's account is suspended");
    return { userId: claims.sub, sessionId: claims.sid, tenantId: claims.tid };
  }

  /** Tell everyone signed in to a salon that something changed. */
  toTenant(tenantId: string, event: string, payload: Record<string, unknown> = {}): void {
    this.io?.to(rooms.tenant(tenantId)).emit(event, payload);
  }

  toUser(userId: string, event: string, payload: Record<string, unknown> = {}): void {
    this.io?.to(rooms.user(userId)).emit(event, payload);
  }

  /** A signed-out / revoked device session loses its live connection immediately. */
  endSession(sessionId: string): void {
    if (!this.io) return;
    this.io.to(rooms.session(sessionId)).emit("session.ended", {});
    this.io.in(rooms.session(sessionId)).disconnectSockets(true);
  }

  /** A removed or disabled member stops getting that salon's events at once. */
  removeFromTenant(tenantId: string, userId: string): void {
    if (!this.io) return;
    this.io.to(rooms.user(userId)).emit("membership.changed", { tenantId });
    this.io.in(rooms.user(userId)).socketsLeave(rooms.tenant(tenantId));
  }

  async onApplicationShutdown(): Promise<void> {
    const io = this.io;
    this.io = null;
    if (io) {
      io.disconnectSockets(true);
      // Server.close() would also close the HTTP server, which Nest has already closed: only close the engine.
      io.engine.close();
    }
    // Let the adapter finish subscribing first: cutting a connection mid-subscribe rejects inside the adapter.
    await Promise.all(this.clients.map((c) => settle(c)));
    await Promise.all(this.clients.map((c) => c.quit().catch(() => c.disconnect())));
    this.clients = [];
    this.log.debug("closed");
  }
}

function settle(c: Redis): Promise<void> {
  if (c.status === "ready" || c.status === "end") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 2000);
    c.once("ready", done);
    c.once("end", done);
  });
}
