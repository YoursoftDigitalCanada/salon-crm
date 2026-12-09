import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Inject, NotFoundException, Param, Post, Put, Query, Req, Res } from "@nestjs/common";
import { parseTelegramUpdate, parseViberCallback } from "@salon/channels";
import { Public, ZodPipe } from "@salon/server-kit";
import { channelConnectSchema, channelTestSchema, type ChannelConnectInput, type EmailSenderInput, emailSenderSchema, OWN_CHANNELS, type OwnChannel } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import { InboxService } from "../messaging/inbox.service";
import { NotifyService } from "../messaging/notify.service";
import { TeamTelegramService } from "../messaging/team-telegram.service";
import { ChannelsService } from "./channels.service";
import { EmailSenderService } from "./email-sender.service";
import { FAKE_BOX, type FakeCall } from "./fake";

const channelOf = (c: string): OwnChannel => {
  if (!(OWN_CHANNELS as readonly string[]).includes(c)) throw new NotFoundException({ code: "NOT_FOUND", message: "No such channel" });
  return c as OwnChannel;
};

/** Settings → Channels (PLAN.md §2I). Owners and whoever manages settings. */
@Controller("channels")
export class ChannelsController {
  constructor(
    private readonly channels: ChannelsService,
    private readonly notify: NotifyService,
    private readonly emailSender: EmailSenderService,
  ) {}

  /* The salon's own email sender (Phase 18B). Static paths: they win over :channel. */

  @RequirePerm("settings.manage")
  @Get("email")
  emailView(@Auth() a: AuthContext) {
    return this.emailSender.view(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Put("email")
  emailConnect(@Auth() a: AuthContext, @Body(new ZodPipe(emailSenderSchema)) d: EmailSenderInput) {
    return this.emailSender.connect(a as TenantAuth, d);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Delete("email")
  emailDisconnect(@Auth() a: AuthContext) {
    return this.emailSender.disconnect(a as TenantAuth);
  }

  /** One email through the salon's sender to the signed-in user's own address. */
  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Post("email/test")
  @HttpCode(200)
  emailTest(@Auth() a: AuthContext) {
    return this.emailSender.test(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Get()
  list(@Auth() a: AuthContext) {
    return this.channels.list(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Put(":channel")
  connect(@Auth() a: AuthContext, @Param("channel") c: string, @Body(new ZodPipe(channelConnectSchema)) d: ChannelConnectInput) {
    if (channelOf(c) !== d.channel) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "The channel doesn't match the address" });
    return this.channels.connect(a as TenantAuth, d);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Delete(":channel")
  disconnect(@Auth() a: AuthContext, @Param("channel") c: string) {
    return this.channels.disconnect(a as TenantAuth, channelOf(c));
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Post("sms/test")
  @HttpCode(200)
  test(@Auth() a: AuthContext, @Body(new ZodPipe(channelTestSchema)) d: { to: string }) {
    return this.notify.testText(a as TenantAuth, d.to);
  }
}

/** Calls from Telegram, Viber and Twilio. Public: they are let in by their secret or signature only; what clients send goes to the Inbox. */
@Public()
@Controller("hooks")
export class ChannelHooksController {
  constructor(
    private readonly channels: ChannelsService,
    private readonly inbox: InboxService,
    private readonly teamTelegram: TeamTelegramService,
  ) {}

  @Post("telegram/:tenantId")
  @HttpCode(200)
  async telegram(@Param("tenantId") tenantId: string, @Body() body: unknown, @Headers("x-telegram-bot-api-secret-token") secret?: string) {
    if (!(await this.channels.telegramHook(tenantId, secret))) return { ok: true };
    const m = parseTelegramUpdate(body);
    // A team member linking their own chat (Phase 17, acceptance #8): never a client's message.
    if (m && (await this.teamTelegram.onMessage(tenantId, m))) return { ok: true };
    if (m) await this.inbox.receive(tenantId, "telegram", { externalId: m.chatId, name: m.from.name, text: m.text, providerId: `tg:${m.updateId}` });
    return { ok: true };
  }

  @Post("viber/:tenantId")
  @HttpCode(200)
  async viber(@Param("tenantId") tenantId: string, @Body() body: unknown, @Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers("x-viber-content-signature") signature?: string) {
    await this.channels.viberHook(tenantId, req.rawBody, signature);
    const m = parseViberCallback(body);
    if (m) await this.inbox.receive(tenantId, "viber", { externalId: m.userId, name: m.name, text: m.text, providerId: `vb:${m.token}` });
    return { ok: true };
  }

  /** Twilio's incoming text: answered with an empty TwiML reply (Twilio itself answers STOP and START). */
  @Post("sms/:tenantId")
  async sms(@Param("tenantId") tenantId: string, @Body() body: Record<string, string | undefined> | undefined, @Res() reply: FastifyReply, @Headers("x-twilio-signature") signature?: string) {
    const params = body && typeof body === "object" ? body : {};
    await this.channels.smsHook(tenantId, params, signature);
    // Status callbacks and anything that isn't a text from a number are acknowledged and dropped.
    if (typeof params.From === "string" && /^\+[1-9]\d{6,14}$/.test(params.From) && typeof params.Body === "string" && params.MessageSid)
      await this.inbox.receive(tenantId, "sms", { externalId: params.From, name: null, text: params.Body, providerId: `tw:${params.MessageSid}` });
    return reply.code(200).header("content-type", "text/xml; charset=utf-8").send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  }
}

/** Dev/test outbox of the stand-in providers. Answers only with CHANNELS_MODE=fake outside production. */
@Public()
@Controller("dev/channels")
export class DevChannelsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get()
  async list(@Query("provider") provider?: string, @Query("account") account?: string) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const all = (await this.redis.lrange(FAKE_BOX, 0, 499)).map((r) => JSON.parse(r) as FakeCall);
    return { data: all.filter((c) => (!provider || c.provider === provider) && (!account || c.account === account)) };
  }
}
