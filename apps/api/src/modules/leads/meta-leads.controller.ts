import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, NotFoundException, Post, Query, Req, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { FAKE_META_LEADS_APP, type MetaLeadsConnect, metaLeadsConnectSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { createHmac } from "node:crypto";
import type { Redis } from "ioredis";
import { z } from "zod";
import { Auth, type AuthContext, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import { fakeMetaExpire, fakeMetaLead, fakeMetaSignup } from "./meta-leads.fake";
import { MetaLeadsService } from "./meta-leads.service";

/** Integrations → Facebook Lead Ads (PLAN.md §5.9 integrations provider meta_leads): owners and managers. */
@RequirePerm("integrations.manage")
@Controller("integrations/meta-leads")
export class MetaLeadsController {
  constructor(private readonly meta: MetaLeadsService) {}

  @Get()
  view(@Auth() a: AuthContext) {
    return this.meta.view(a as TenantAuth);
  }

  @NoImpersonation()
  @Post()
  @HttpCode(200)
  connect(@Auth() a: AuthContext, @Body(new ZodPipe(metaLeadsConnectSchema)) body: MetaLeadsConnect) {
    return this.meta.connect(a as TenantAuth, body);
  }

  @NoImpersonation()
  @Delete()
  disconnect(@Auth() a: AuthContext) {
    return this.meta.disconnect(a as TenantAuth);
  }
}

/** Meta's Page webhook for leadgen. Public: let in by the verify token (handshake) or the app secret's signature only. */
@Public()
@Controller("hooks/meta-leads")
export class MetaLeadsHooksController {
  constructor(private readonly meta: MetaLeadsService) {}

  /** Meta wants the challenge back as the whole body. */
  @Get()
  challenge(@Query() q: Record<string, unknown>, @Res({ passthrough: true }) reply: FastifyReply) {
    const c = this.meta.challenge(q); // throws 401 (as JSON) before the type is set
    reply.header("content-type", "text/plain; charset=utf-8");
    return c;
  }

  /** Acknowledged at once: the leads are read from the Graph API by the worker. */
  @Post()
  @HttpCode(200)
  async hook(@Body() body: unknown, @Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers("x-hub-signature-256") signature?: string) {
    const r = await this.meta.hook(req.rawBody, signature, body);
    return { ok: true, ...r };
  }
}

const devSignupSchema = z.object({ pageName: z.string().trim().min(1).max(80).optional() }).default({});
const devLeadSchema = z.object({
  pageId: z.string().regex(/^\d{1,32}$/),
  fields: z.record(z.string().min(1).max(60), z.string().max(500)).default({}),
  leadgenId: z.string().regex(/^\d{1,32}$/).optional(),
  /** The Graph API answers this many reads of the lead with a server error first (a retry is tried). */
  failTimes: z.number().int().min(0).max(10).optional(),
});
const devExpireSchema = z.object({ pageId: z.string().regex(/^\d{1,32}$/) });

/** The stand-in for Facebook Login and a Lead Ads form. Answers only with CHANNELS_MODE=fake outside production. */
@Public()
@Controller("dev/meta-leads")
export class DevMetaLeadsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private check() {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
  }

  /** What Facebook Login hands back: a code and the person's Pages. */
  @Post("signup")
  @HttpCode(200)
  signup(@Body(new ZodPipe(devSignupSchema)) d: { pageName?: string }) {
    this.check();
    return fakeMetaSignup(this.redis, d.pageName);
  }

  /** A form filled in on the Page: the lead (kept for the worker's stand-in) and the webhook Meta would send, signed. */
  @Post("lead")
  @HttpCode(200)
  async lead(@Body(new ZodPipe(devLeadSchema)) d: z.infer<typeof devLeadSchema>) {
    this.check();
    const r = await fakeMetaLead(this.redis, d);
    const raw = JSON.stringify(r.webhook);
    return { ...r, raw, signature: `sha256=${createHmac("sha256", FAKE_META_LEADS_APP.appSecret).update(raw).digest("hex")}` };
  }

  /** The Page's token stops working. */
  @Post("expire")
  @HttpCode(200)
  async expire(@Body(new ZodPipe(devExpireSchema)) d: { pageId: string }) {
    this.check();
    await fakeMetaExpire(this.redis, d.pageId);
    return { ok: true };
  }
}
