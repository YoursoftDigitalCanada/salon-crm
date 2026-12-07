import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, NotFoundException, Post, Query, Req, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { waSignupSchema, type WaSignupInput } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import type { Env } from "../../env";
import { ENV } from "../../infra/infra.module";
import { WhatsAppService } from "./whatsapp.service";

/** Settings → Channels → WhatsApp (PLAN.md §9 "WhatsApp"). Whoever manages settings. */
@Controller("whatsapp")
export class WhatsAppController {
  constructor(private readonly wa: WhatsAppService) {}

  @RequirePerm("settings.manage")
  @Get("account")
  view(@Auth() a: AuthContext) {
    return this.wa.view(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @Post("embedded-signup")
  @HttpCode(200)
  connect(@Auth() a: AuthContext, @Body(new ZodPipe(waSignupSchema)) d: WaSignupInput) {
    return this.wa.connect(a as TenantAuth, d);
  }

  @RequirePerm("settings.manage")
  @Delete("account")
  disconnect(@Auth() a: AuthContext) {
    return this.wa.disconnect(a as TenantAuth);
  }
}

/** Meta's calls. Public: let in by the verify token (handshake) or the app secret's signature only. */
@Public()
@Controller("hooks/whatsapp")
export class WhatsAppHooksController {
  constructor(private readonly wa: WhatsAppService) {}

  /** Meta wants the challenge back as the whole body. */
  @Get()
  challenge(@Query() q: Record<string, unknown>, @Res({ passthrough: true }) reply: FastifyReply) {
    const c = this.wa.challenge(q); // throws 401 (as JSON) before the type is set
    reply.header("content-type", "text/plain; charset=utf-8");
    return c;
  }

  @Post()
  @HttpCode(200)
  async hook(@Body() body: unknown, @Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers("x-hub-signature-256") signature?: string) {
    // Messages and statuses reach the salon's Inbox and message log with the next steps of Phase 11; for now they are
    // let in (or refused) and acknowledged, so Meta doesn't retry.
    const routed = await this.wa.hook(req.rawBody, signature, body);
    return { ok: true, routed: routed.length };
  }
}

const devSignupSchema = z.object({ displayNumber: z.string().max(40).optional(), verifiedName: z.string().max(80).optional() }).default({});

/** The stand-in for Meta's popup. Answers only with CHANNELS_MODE=fake outside production. */
@Public()
@Controller("dev/whatsapp")
export class DevWhatsAppController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly wa: WhatsAppService,
  ) {}

  @Post("signup")
  @HttpCode(200)
  signup(@Body(new ZodPipe(devSignupSchema)) d: { displayNumber?: string; verifiedName?: string }) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    return this.wa.devSignup(d.displayNumber, d.verifiedName);
  }
}
