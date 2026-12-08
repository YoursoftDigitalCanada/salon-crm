import { Body, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Post, Req } from "@nestjs/common";
import { type PrismaClient, withTenant } from "@salon/db";
import { ZodPipe } from "@salon/server-kit";
import { type PushSubscribe, pushSubscribeSchema, type PushUnsubscribe, pushUnsubscribeSchema } from "@salon/shared";
import type { FastifyRequest } from "fastify";
import { AuditService } from "../../common/audit.service";
import { Auth, type AuthContext, type TenantAuth, UserOnly } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV, PRISMA } from "../../infra/infra.module";
import { NotifyUserService } from "./notify-user.service";
import { PushService } from "./push.service";

/** Web push on this device (Settings → Notifications → "Notifications on this device"). Per person, any salon. */
@Controller("push")
export class PushController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    private readonly push: PushService,
    private readonly notifier: NotifyUserService,
    private readonly audit: AuditService,
  ) {}

  /** The application server key for PushManager.subscribe() (RFC 8292 §3.2: the uncompressed P-256 key, base64url). */
  @UserOnly()
  @Get("key")
  key() {
    // All three or none: a key handed out without the private key and contact to send with would subscribe for nothing.
    const publicKey = this.env.VAPID_PUBLIC_KEY;
    if (!publicKey || !this.env.VAPID_PRIVATE_KEY || !this.env.VAPID_SUBJECT) throw new NotFoundException({ code: "PUSH_OFF", message: "Push notifications aren't set up on this server" });
    return { publicKey };
  }

  @UserOnly()
  @Post("subscribe")
  @HttpCode(200)
  async subscribe(@Auth() a: AuthContext, @Body(new ZodPipe(pushSubscribeSchema)) body: PushSubscribe, @Req() req: FastifyRequest) {
    const ua = req.headers["user-agent"];
    const r = await this.push.subscribe(a.userId, body, typeof ua === "string" ? ua : null, a.sessionId);
    // Audited without the keys or the endpoint's token: which device (row id) and the push service's host only.
    await this.audit.record({ tenantId: a.tenantId ?? null, userId: a.userId, action: "push.subscribe", entity: "push_subscription", entityId: r.id, diff: { host: new URL(body.endpoint).hostname }, ip: a.ip });
    return { id: r.id, devices: await this.push.devices(a.userId) };
  }

  @UserOnly()
  @Delete("subscribe")
  @HttpCode(204)
  async unsubscribe(@Auth() a: AuthContext, @Body(new ZodPipe(pushUnsubscribeSchema)) body: PushUnsubscribe) {
    const removed = await this.push.unsubscribe(a.userId, body.endpoint);
    if (removed) await this.audit.record({ tenantId: a.tenantId ?? null, userId: a.userId, action: "push.unsubscribe", entity: "push_subscription", diff: { host: hostOf(body.endpoint) }, ip: a.ip });
  }

  /** "Send a test": a bell notification to myself in this salon, which pushes to my devices like any other. */
  @Post("test")
  @HttpCode(204)
  async test(@Auth() auth: AuthContext) {
    const a = auth as TenantAuth;
    await withTenant(
      this.prisma,
      a.tenantId,
      (tx) => this.notifier.notify(tx, { tenantId: a.tenantId, userIds: [a.userId], type: "push_test", title: "Test notification", body: "Notifications are working", link: "/settings/notifications" }),
      { userId: a.userId },
    );
  }
}

const hostOf = (u: string): string | null => {
  try {
    return new URL(u).hostname;
  } catch {
    return null;
  }
};
