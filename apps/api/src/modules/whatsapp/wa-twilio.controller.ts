import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Res } from "@nestjs/common";
import { parseTwilioWhatsApp } from "@salon/channels";
import { Public, ZodPipe } from "@salon/server-kit";
import { type WaTwilioConnectInput, waTwilioConnectSchema, type WaTwilioContentInput, waTwilioContentSchema, waTwilioTestSchema } from "@salon/shared";
import type { FastifyReply } from "fastify";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import { NotifyService } from "../messaging/notify.service";
import { WaInboundService } from "./wa-inbound.service";
import { WaTwilioService } from "./wa-twilio.service";

/** Settings → Channels → WhatsApp → Twilio (Phase 18E). Whoever manages settings. */
@RequirePerm("settings.manage")
@Controller("whatsapp/twilio")
export class WaTwilioController {
  constructor(
    private readonly twilio: WaTwilioService,
    private readonly notify: NotifyService,
  ) {}

  @Get()
  view(@Auth() a: AuthContext) {
    return this.twilio.view(a as TenantAuth);
  }

  @NoImpersonation()
  @Put()
  connect(@Auth() a: AuthContext, @Body(new ZodPipe(waTwilioConnectSchema)) d: WaTwilioConnectInput) {
    return this.twilio.connect(a as TenantAuth, d);
  }

  @NoImpersonation()
  @Delete()
  disconnect(@Auth() a: AuthContext) {
    return this.twilio.disconnect(a as TenantAuth);
  }

  @NoImpersonation()
  @Put("content")
  content(@Auth() a: AuthContext, @Body(new ZodPipe(waTwilioContentSchema)) d: WaTwilioContentInput) {
    return this.twilio.saveContent(a as TenantAuth, d);
  }

  /** One WhatsApp message to a number the owner types (10 per salon an hour: rate-limit.guard.ts). */
  @NoImpersonation()
  @Post("test")
  @HttpCode(200)
  test(@Auth() a: AuthContext, @Body(new ZodPipe(waTwilioTestSchema)) d: { to: string }) {
    return this.notify.testWhatsApp(a as TenantAuth, d.to);
  }
}

/**
 * Twilio's calls for the salon's WhatsApp sender (Phase 18E): incoming messages and our messages' status callbacks, at
 * POST /api/v1/hooks/whatsapp-twilio/:tenantId. Public: let in by the X-Twilio-Signature of this salon's auth token over
 * this exact URL only. Answered with an empty TwiML reply (any answer goes out as its own message).
 */
@Public()
@Controller("hooks/whatsapp-twilio")
export class WaTwilioHooksController {
  constructor(
    private readonly twilio: WaTwilioService,
    private readonly inbound: WaInboundService,
  ) {}

  @Post(":tenantId")
  async hook(@Param("tenantId") tenantId: string, @Body() body: Record<string, string | undefined> | undefined, @Res() reply: FastifyReply, @Headers("x-twilio-signature") signature?: string) {
    const params = body && typeof body === "object" ? body : {};
    const accountSid = await this.twilio.verify(tenantId, params, signature);
    const e = parseTwilioWhatsApp(params);
    if (e) await this.inbound.twilio(tenantId, e, accountSid);
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  }
}
