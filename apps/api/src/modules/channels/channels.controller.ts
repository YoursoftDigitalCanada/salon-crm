import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Inject, NotFoundException, Param, Post, Put, Query, Req } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { channelConnectSchema, channelTestSchema, type ChannelConnectInput, OWN_CHANNELS, type OwnChannel } from "@salon/shared";
import type { FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import { NotifyService } from "../messaging/notify.service";
import { ChannelsService } from "./channels.service";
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
  ) {}

  @RequirePerm("settings.manage")
  @Get()
  list(@Auth() a: AuthContext) {
    return this.channels.list(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Put(":channel")
  connect(@Auth() a: AuthContext, @Param("channel") c: string, @Body(new ZodPipe(channelConnectSchema)) d: ChannelConnectInput) {
    if (channelOf(c) !== d.channel) throw new BadRequestException({ code: "VALIDATION_ERROR", message: "The channel doesn't match the address" });
    return this.channels.connect(a as TenantAuth, d);
  }

  @RequirePerm("settings.manage")
  @Delete(":channel")
  disconnect(@Auth() a: AuthContext, @Param("channel") c: string) {
    return this.channels.disconnect(a as TenantAuth, channelOf(c));
  }

  @RequirePerm("settings.manage")
  @Post("sms/test")
  @HttpCode(200)
  test(@Auth() a: AuthContext, @Body(new ZodPipe(channelTestSchema)) d: { to: string }) {
    return this.notify.testText(a as TenantAuth, d.to);
  }
}

/** Calls from Telegram and Viber. Public: they are let in by their secret or signature only. */
@Public()
@Controller("hooks")
export class ChannelHooksController {
  constructor(private readonly channels: ChannelsService) {}

  @Post("telegram/:tenantId")
  @HttpCode(200)
  telegram(@Param("tenantId") tenantId: string, @Headers("x-telegram-bot-api-secret-token") secret?: string) {
    return this.channels.telegramHook(tenantId, secret);
  }

  @Post("viber/:tenantId")
  @HttpCode(200)
  viber(@Param("tenantId") tenantId: string, @Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers("x-viber-content-signature") signature?: string) {
    return this.channels.viberHook(tenantId, req.rawBody, signature);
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
