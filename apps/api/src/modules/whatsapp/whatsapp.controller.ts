import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, NotFoundException, Param, Patch, Post, Put, Query, Req, Res } from "@nestjs/common";
import { Public, ZodPipe } from "@salon/server-kit";
import { MESSAGE_EVENT_KEYS, type MessageEvent } from "@salon/domain";
import { type WaAiSave, waAiSaveSchema, type WaOwnAppInput, waOwnAppSchema, waSignupSchema, type WaSignupInput, type WaTemplateKind, waTemplateKindSchema, type WaTemplateSave, waTemplateSaveSchema } from "@salon/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { z } from "zod";
import { Auth, type AuthContext, RequireModule, RequirePerm, type TenantAuth } from "../../common/auth-context";
import { NoImpersonation } from "../../common/impersonation";
import type { Env } from "../../env";
import { ENV, REDIS } from "../../infra/infra.module";
import { FAKE_AI_CALLS, FAKE_AI_SCRIPT, FAKE_AI_TRANSCRIPTS, type FakeAiAnswer } from "../ai/fake";
import { WaAiService } from "../ai/wa-ai.service";
import { FAKE_WA, FAKE_WA_MEDIA } from "../channels/fake";
import { WaFlowError } from "@salon/whatsapp";
import { WaFlowService } from "./wa-flow.service";
import { TeamBotService } from "./team-bot.service";
import { WaCatalogService } from "./wa-catalog.service";
import { WaCoexistService } from "./wa-coexist.service";
import { WaCostsService } from "./wa-costs.service";
import { WaInboundService } from "./wa-inbound.service";
import { WaTemplatesService } from "./wa-templates.service";
import { WhatsAppService } from "./whatsapp.service";

const costsQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });

/** Settings → Channels → WhatsApp (PLAN.md §9 "WhatsApp"). Whoever manages settings. */
@Controller("whatsapp")
export class WhatsAppController {
  constructor(
    private readonly wa: WhatsAppService,
    private readonly costs: WaCostsService,
  ) {}

  /** What the messages of the last days cost (review log #71): by category, charged or free, and Meta's charges. */
  @RequirePerm("settings.manage")
  @Get("costs")
  costView(@Auth() a: AuthContext, @Query(new ZodPipe(costsQuerySchema)) q: { days: number }) {
    return this.costs.view(a as TenantAuth, q.days);
  }

  @RequirePerm("settings.manage")
  @Get("account")
  view(@Auth() a: AuthContext) {
    return this.wa.view(a as TenantAuth);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Post("embedded-signup")
  @HttpCode(200)
  connect(@Auth() a: AuthContext, @Body(new ZodPipe(waSignupSchema)) d: WaSignupInput) {
    return this.wa.connect(a as TenantAuth, d);
  }

  /** Phase 18C: connect with the salon's own Meta app and System User token (works without the platform's app). */
  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Post("own-app")
  @HttpCode(200)
  connectOwnApp(@Auth() a: AuthContext, @Body(new ZodPipe(waOwnAppSchema)) d: WaOwnAppInput) {
    return this.wa.connectOwnApp(a as TenantAuth, d);
  }

  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Delete("account")
  disconnect(@Auth() a: AuthContext) {
    return this.wa.disconnect(a as TenantAuth);
  }

  /** The number's quality and messaging limit, read from Meta now (review log #70). */
  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Post("account/check")
  @HttpCode(200)
  check(@Auth() a: AuthContext) {
    return this.wa.check(a as TenantAuth);
  }

  /** A number shared with the WhatsApp Business app: ask Meta again to copy its contacts and chats (review log #73). */
  @RequirePerm("settings.manage")
  @NoImpersonation()
  @Post("account/app-sync")
  @HttpCode(200)
  async appSync(@Auth() a: AuthContext) {
    await this.wa.appSync((a as TenantAuth).tenantId);
    return this.wa.view(a as TenantAuth);
  }
}

const catalogSchema = z.object({ catalogId: z.string().trim().regex(/^\d{5,32}$/, "The catalog ID is the number shown in Commerce Manager") });

/** Settings → Channels → WhatsApp → Catalog (review log #72). Whoever manages settings. */
@RequirePerm("settings.manage")
@Controller("whatsapp/catalog")
export class WaCatalogController {
  constructor(private readonly catalog: WaCatalogService) {}

  @Get()
  view(@Auth() a: AuthContext) {
    return this.catalog.view(a as TenantAuth);
  }

  @NoImpersonation()
  @Put()
  connect(@Auth() a: AuthContext, @Body(new ZodPipe(catalogSchema)) d: { catalogId: string }) {
    return this.catalog.connect(a as TenantAuth, d.catalogId);
  }

  @NoImpersonation()
  @Delete()
  disconnect(@Auth() a: AuthContext) {
    return this.catalog.disconnect(a as TenantAuth);
  }

  @NoImpersonation()
  @Post("sync")
  @HttpCode(200)
  sync(@Auth() a: AuthContext) {
    return this.catalog.syncNow(a as TenantAuth);
  }
}

/** Settings → Channels → WhatsApp → AI replies (review log #62). Whoever manages settings. */
@RequirePerm("settings.manage")
@Controller("whatsapp/ai")
export class WaAiController {
  constructor(private readonly ai: WaAiService) {}

  @Get()
  view(@Auth() a: AuthContext) {
    return this.ai.view(a as TenantAuth);
  }

  @Put()
  set(@Auth() a: AuthContext, @Body(new ZodPipe(waAiSaveSchema)) d: WaAiSave) {
    return this.ai.set(a as TenantAuth, d.enabled);
  }
}

/**
 * The local stand-in for OpenAI (AI_MODE=fake, review log #62): a test scripts what the "model" answers for a salon,
 * in order, and reads back what it was asked. Answers only outside production with AI_MODE=fake.
 */
@Public()
@Controller("dev/ai")
export class DevAiController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private check() {
    if (this.env.NODE_ENV === "production" || this.env.AI_MODE !== "fake") throw new NotFoundException();
  }

  @Post("script")
  @HttpCode(200)
  async script(
    @Body(new ZodPipe(z.object({ tenantId: z.string().uuid(), answers: z.array(z.record(z.unknown())).max(20).default([]), transcripts: z.array(z.string().min(1).max(4000)).max(20).default([]), replace: z.boolean().optional() })))
    d: { tenantId: string; answers: FakeAiAnswer[]; transcripts: string[]; replace?: boolean },
  ) {
    this.check();
    const key = FAKE_AI_SCRIPT + d.tenantId;
    const voice = FAKE_AI_TRANSCRIPTS + d.tenantId;
    const m = this.redis.multi();
    if (d.replace) m.del(key, voice);
    if (d.answers.length) m.rpush(key, ...d.answers.map((a) => JSON.stringify(a))).expire(key, 3600);
    if (d.transcripts.length) m.rpush(voice, ...d.transcripts).expire(voice, 3600);
    await m.exec();
    return { queued: await this.redis.llen(key), transcripts: await this.redis.llen(voice) };
  }

  @Get("calls")
  async calls(@Query("tenantId") tenantId: string) {
    this.check();
    return { data: (await this.redis.lrange(FAKE_AI_CALLS + (tenantId ?? ""), 0, 99)).map((r) => JSON.parse(r) as unknown) };
  }
}

/** Settings → Channels → WhatsApp → booking in WhatsApp (review log #60). Whoever manages settings. */
@RequirePerm("settings.manage")
@Controller("whatsapp/flows")
export class WaFlowsController {
  constructor(private readonly flows: WaFlowService) {}

  @Get("booking")
  view(@Auth() a: AuthContext) {
    return this.flows.view(a as TenantAuth);
  }

  @Post("booking")
  @HttpCode(200)
  setup(@Auth() a: AuthContext) {
    return this.flows.setup(a as TenantAuth);
  }
}

/**
 * The booking Flow's endpoint, called by the WhatsApp app through Meta: signed with the app secret, encrypted with the
 * salon's key. The answer is the sealed text; errors are Meta's bare HTTP codes (421 key, 427 token, 432 signature).
 */
@Public()
@Controller("hooks/whatsapp/flow")
export class WaFlowHookController {
  constructor(private readonly flows: WaFlowService) {}

  @Post(":tenant")
  async endpoint(
    @Param("tenant") tenant: string,
    @Body() body: unknown,
    @Req() req: FastifyRequest & { rawBody?: Buffer },
    @Res() reply: FastifyReply,
    @Headers("x-hub-signature-256") signature?: string,
  ) {
    try {
      const sealed = await this.flows.endpoint(tenant, req.rawBody, signature, body);
      return reply.status(200).header("content-type", "text/plain; charset=utf-8").send(sealed);
    } catch (err) {
      if (err instanceof WaFlowError) return reply.status(err.status).send();
      throw err;
    }
  }
}

const eventOf = (e: string): MessageEvent => {
  if (!(MESSAGE_EVENT_KEYS as string[]).includes(e)) throw new NotFoundException({ code: "NOT_FOUND", message: "No such message" });
  return e as MessageEvent;
};

/** Automations → Templates → WhatsApp (PLAN.md review log #55): who manages automations, with the module on. */
@RequireModule("notifications")
@RequirePerm("workflows.manage")
@Controller("whatsapp/templates")
export class WaTemplatesController {
  constructor(private readonly templates: WaTemplatesService) {}

  @Get()
  list(@Auth() a: AuthContext, @Query(new ZodPipe(waTemplateKindSchema)) k: WaTemplateKind) {
    return this.templates.list(a as TenantAuth, k);
  }

  @Post("sync")
  @HttpCode(200)
  sync(@Auth() a: AuthContext, @Query(new ZodPipe(waTemplateKindSchema)) k: WaTemplateKind) {
    return this.templates.sync(a as TenantAuth, k);
  }

  @Put(":event")
  save(@Auth() a: AuthContext, @Param("event") e: string, @Body(new ZodPipe(waTemplateSaveSchema)) d: WaTemplateSave) {
    return this.templates.save(a as TenantAuth, eventOf(e), d);
  }

  @Post(":event/submit")
  @HttpCode(200)
  submit(@Auth() a: AuthContext, @Param("event") e: string, @Query(new ZodPipe(waTemplateKindSchema)) k: WaTemplateKind) {
    return this.templates.submit(a as TenantAuth, eventOf(e), k);
  }

  @Delete(":event")
  remove(@Auth() a: AuthContext, @Param("event") e: string, @Query(new ZodPipe(waTemplateKindSchema)) k: WaTemplateKind) {
    return this.templates.remove(a as TenantAuth, eventOf(e), k);
  }
}

/** Meta's calls. Public: let in by the verify token (handshake) or the app secret's signature only. */
@Public()
@Controller("hooks/whatsapp")
export class WhatsAppHooksController {
  constructor(
    private readonly wa: WhatsAppService,
    private readonly templates: WaTemplatesService,
    private readonly inbound: WaInboundService,
    private readonly coexist: WaCoexistService,
  ) {}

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
    return this.handle(await this.wa.hook(req.rawBody, signature, body));
  }

  /**
   * Phase 18C: a salon's own Meta app's webhook, /hooks/whatsapp/salon/:tenantId. The handshake needs that salon's
   * verify token; a post needs its app secret's signature, and only that salon's number and account are taken.
   */
  @Get("salon/:tenantId")
  async salonChallenge(@Param("tenantId") tenantId: string, @Query() q: Record<string, unknown>, @Res({ passthrough: true }) reply: FastifyReply) {
    const c = await this.wa.salonChallenge(tenantId, q);
    reply.header("content-type", "text/plain; charset=utf-8");
    return c;
  }

  @Post("salon/:tenantId")
  @HttpCode(200)
  async salonHook(@Param("tenantId") tenantId: string, @Body() body: unknown, @Req() req: FastifyRequest & { rawBody?: Buffer }, @Headers("x-hub-signature-256") signature?: string) {
    return this.handle(await this.wa.salonHook(tenantId, req.rawBody, signature, body));
  }

  private async handle({ routed, templates, quality, fromApp, accounts, preferences }: Awaited<ReturnType<WhatsAppService["hook"]>>) {
    // Let in (or refused), then handled: template reviews, delivery statuses and reminder buttons (review log #55-56).
    // Other messages reach the Inbox with its WhatsApp step. Acknowledged either way, so Meta doesn't retry.
    for (const e of templates) await this.templates.onStatus(e);
    for (const e of quality) await this.wa.onQuality(e);
    // The WhatsApp Business app on a coexistence number (review log #73): its messages, past chats and contacts, and
    // the salon disconnecting there.
    for (const e of accounts) await this.wa.onAccount(e);
    await this.coexist.handle(fromApp);
    await this.inbound.handle(routed);
    await this.inbound.preferences(preferences);
    return { ok: true, routed: routed.length };
  }
}

const devReviewSchema = z
  .object({
    wabaId: z.string().regex(/^\d{5,32}$/),
    // Meta's id, or the name and language (unique on the account).
    templateId: z.string().regex(/^\d{5,15}$/).optional(),
    name: z.string().regex(/^[a-z0-9_]{1,512}$/).optional(),
    language: z.string().max(10).optional(),
    event: z.enum(["APPROVED", "REJECTED", "PAUSED", "DISABLED", "REINSTATED", "DELETED"]),
    reason: z.string().max(200).optional(),
  })
  .refine((d) => d.templateId || (d.name && d.language), { message: "Give templateId, or name and language" });
const devFlowSchema = z.object({
  phoneNumberId: z.string().regex(/^\d{5,32}$/),
  action: z.enum(["ping", "INIT", "BACK", "data_exchange"]),
  screen: z.string().max(40).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  flowToken: z.string().max(200).optional(),
});
const devPricingSchema = z.object({
  wabaId: z.string().regex(/^\d{5,32}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  at: z.string().datetime().optional(),
  points: z
    .array(
      z.object({
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        country: z.string().length(2).optional(),
        category: z.string().min(1).max(64),
        type: z.string().min(1).max(64),
        volume: z.number().int().min(0),
        cost: z.number().min(0),
      }),
    )
    .max(500),
});
const devLimitSchema = z.object({
  wabaId: z.string().regex(/^\d{5,32}$/),
  phoneNumberId: z.string().regex(/^\d{5,32}$/),
  tier: z.enum(["TIER_50", "TIER_250", "TIER_2K", "TIER_10K", "TIER_100K", "TIER_UNLIMITED", "TIER_NOT_SET"]),
  quality: z.string().max(20).optional(),
  webhook: z.boolean().optional(),
});
const devOwnAppSchema = z.object({ displayNumber: z.string().max(40).optional(), verifiedName: z.string().max(80).optional(), scopes: z.array(z.string().max(64)).max(10).optional() }).default({});
const devSignupSchema = z.object({ displayNumber: z.string().max(40).optional(), verifiedName: z.string().max(80).optional(), coexistence: z.boolean().optional() }).default({});

/** The stand-in for Meta's popup. Answers only with CHANNELS_MODE=fake outside production. */
@Public()
@Controller("dev/whatsapp")
export class DevWhatsAppController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly wa: WhatsAppService,
    private readonly templates: WaTemplatesService,
    private readonly flows: WaFlowService,
    private readonly costs: WaCostsService,
  ) {}

  /**
   * Plays Meta's pricing_analytics for a WABA (review log #71): its currency and daily charges, then runs the hourly
   * sync at once (all salons, as the job does).
   */
  @Post("pricing")
  @HttpCode(200)
  async pricing(@Body(new ZodPipe(devPricingSchema)) d: z.infer<typeof devPricingSchema>) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const points = d.points.map((p) => ({ start: Math.floor(Date.parse(`${p.day}T00:00:00Z`) / 1000), country: p.country ?? "IN", pricing_category: p.category, pricing_type: p.type, volume: p.volume, cost: p.cost }));
    await this.redis.set(`${FAKE_WA}pricing:${d.wabaId}`, JSON.stringify({ currency: d.currency, points }), "EX", 86_400);
    return this.costs.syncAll(d.at ? Date.parse(d.at) : Date.now());
  }

  /**
   * Plays Meta's review of a template: changes it in the stand-in and sends Meta's message_template_status_update
   * webhook, signed as Meta signs it, through the real webhook path.
   */
  @Post("template-review")
  @HttpCode(200)
  async review(@Body(new ZodPipe(devReviewSchema)) d: z.infer<typeof devReviewSchema>) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const key = `${FAKE_WA}templates:${d.wabaId}`;
    const all = Object.entries(await this.redis.hgetall(key)).map(([id, raw]) => ({ ...(JSON.parse(raw) as { name: string; language: string }), id }));
    const t = all.find((x) => (d.templateId ? x.id === d.templateId : x.name === d.name && x.language === d.language));
    if (!t) throw new NotFoundException();
    const { id } = t;
    await this.redis.hset(key, id, JSON.stringify({ ...t, status: d.event }));
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: d.wabaId, time: Math.floor(Date.now() / 1000), changes: [{ field: "message_template_status_update", value: { event: d.event, message_template_id: Number(id), message_template_name: t.name, message_template_language: t.language, reason: d.reason ?? "NONE" } }] }],
    });
    // Signed by the app the account's salon connected through (its own app, Phase 18C), through that app's hook.
    const { templates } = await this.wa.devDeliver(d.wabaId, payload);
    let updated = 0;
    for (const e of templates) updated += await this.templates.onStatus(e);
    return { updated };
  }

  /**
   * Plays the WhatsApp app with a Flow message the salon sent: seals each request with the public key the salon uploaded
   * (kept by the stand-in), signs it as Meta does, calls the real endpoint and opens its answer.
   */
  @Post("flow")
  @HttpCode(200)
  async flow(@Body(new ZodPipe(devFlowSchema)) d: z.infer<typeof devFlowSchema>) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const key = await this.redis.get(`${FAKE_WA}flowkey:${d.phoneNumberId}`);
    const acct = await this.wa.tenantOfNumber(d.phoneNumberId);
    if (!key || !acct) throw new NotFoundException();
    return this.flows.devCall(acct, { version: "3.0", action: d.action, screen: d.screen, data: d.data, flow_token: d.flowToken }, key);
  }

  /**
   * Plays a change of the number's messaging limit or quality (review log #70): kept in the stand-in (what Graph answers
   * for the number), and, with `webhook`, Meta's phone_number_quality_update sent through the real webhook path.
   */
  @Post("limit")
  @HttpCode(200)
  async limit(@Body(new ZodPipe(devLimitSchema)) d: z.infer<typeof devLimitSchema>) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    await this.redis.set(`${FAKE_WA}health:${d.phoneNumberId}`, JSON.stringify({ limit: d.tier, quality: d.quality ?? "GREEN" }), "EX", 86_400);
    if (!d.webhook) return { ok: true, updated: 0 };
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: d.wabaId, time: Math.floor(Date.now() / 1000), changes: [{ field: "phone_number_quality_update", value: { display_phone_number: "15550000000", event: "THROUGHPUT_UPGRADE", current_limit: d.tier, max_daily_conversations_per_business: d.tier } }] }],
    });
    const { quality } = await this.wa.devDeliver(d.wabaId, payload);
    let updated = 0;
    for (const e of quality) updated += await this.wa.onQuality(e);
    return { ok: true, updated };
  }

  /** What the stand-in catalog holds (review log #72): item by retailer id. */
  @Get("catalog/:id")
  async catalogItems(@Param("id") id: string) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const all = await this.redis.hgetall(`${FAKE_WA}catalog:${id}`);
    return { data: Object.values(all).map((v) => JSON.parse(v) as Record<string, unknown>) };
  }

  /** Phase 18C: a salon's own Meta app, token and number as the stand-in knows them (test values made up here). */
  @Post("own-app")
  @HttpCode(200)
  ownApp(@Body(new ZodPipe(devOwnAppSchema)) d: z.infer<typeof devOwnAppSchema>) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    return this.wa.devOwnApp(d);
  }

  @Post("signup")
  @HttpCode(200)
  signup(@Body(new ZodPipe(devSignupSchema)) d: { displayNumber?: string; verifiedName?: string; coexistence?: boolean }) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    return this.wa.devSignup(d.displayNumber, d.verifiedName, d.coexistence);
  }

  /** A file a client "sends" (a voice note): the stand-in keeps it for an hour under a new media id, as Meta would. */
  @Post("media")
  @HttpCode(200)
  async media(@Body(new ZodPipe(z.object({ phoneNumberId: z.string().min(1), mimeType: z.string().min(3).max(100), base64: z.string().min(1).max(30_000_000) }))) d: { phoneNumberId: string; mimeType: string; base64: string }) {
    if (this.env.NODE_ENV === "production" || this.env.CHANNELS_MODE !== "fake") throw new NotFoundException();
    const id = String(Date.now()) + String(Math.floor(Math.random() * 1e6)).padStart(6, "0");
    await this.redis.set(FAKE_WA_MEDIA + id, JSON.stringify(d), "EX", 3600);
    return { id };
  }
}

const teamPrefsSchema = z.object({ dailySummary: z.boolean().optional(), newBookings: z.boolean().optional(), schedule: z.boolean().optional(), lowStock: z.boolean().optional() }).strict();

/** Settings → Notifications → WhatsApp alerts (review log #69): each team member links their own phone to the salon's
 * bot. Anyone in the salon, for themselves only. */
@Controller("me/whatsapp-alerts")
export class TeamWhatsAppController {
  constructor(private readonly bot: TeamBotService) {}

  @Get()
  view(@Auth() a: AuthContext) {
    return this.bot.view(a as TenantAuth);
  }

  @NoImpersonation()
  @Post("code")
  @HttpCode(200)
  code(@Auth() a: AuthContext) {
    return this.bot.code(a as TenantAuth);
  }

  @NoImpersonation()
  @Patch()
  prefs(@Auth() a: AuthContext, @Body(new ZodPipe(teamPrefsSchema)) d: z.infer<typeof teamPrefsSchema>) {
    return this.bot.prefs(a as TenantAuth, d);
  }

  @NoImpersonation()
  @Delete()
  unlink(@Auth() a: AuthContext) {
    return this.bot.unlink(a as TenantAuth);
  }
}

/** Runs the team bot's 15-minute tick at a chosen time (tests). Not in production. */
@Public()
@Controller("dev/team-bot")
export class DevTeamBotController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly bot: TeamBotService,
  ) {}

  @Post("tick")
  @HttpCode(200)
  tick(@Body(new ZodPipe(z.object({ at: z.string().datetime().optional() }))) d: { at?: string }) {
    if (this.env.NODE_ENV === "production") throw new NotFoundException();
    return this.bot.tick(d.at ? Date.parse(d.at) : Date.now());
  }
}
